'use strict';

/**
 * 「在线日志」测试按钮的后端探测（lib/sync/probe.js）。
 *
 * 探测必须走平台真实接口，测试里不能连外网，所以统一替换 http.request，
 * 只验证「平台原话 → code」这一步：认证被拒、网络失败、配置缺失不能混为一谈。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/* 不让测试读到部署机真实的 var/sync.json（上面可能有 LoTW 证书或平台 key）。 */
const SYNC_FILE = path.join(os.tmpdir(), `dxc-sync-probe-${process.pid}.json`);
try { fs.unlinkSync(SYNC_FILE); } catch (error) { /* 本来就不存在 */ }
process.env.DXC_SYNC_FILE = SYNC_FILE;

const http = require('../lib/sync/http.js');
const probe = require('../lib/sync/probe.js');
const catalog = require('../public/shared/sync/catalog.js');

function withHttp(handler, run) {
    const real = http.request;
    http.request = handler;
    try {
        return run();
    } finally {
        http.request = real;
    }
}

test('catalog: 总开关取消，平台字段按真实上传方式声明', () => {
    assert.equal(catalog.defaults().global.enabled, true);
    assert.equal(catalog.mergeGlobal({enabled: false}).enabled, true);
    // QRZ Logbook 只用 Logbook API key 上传，本台呼号走全局 STATION_CALLSIGN。
    assert.deepEqual(catalog.byId('qrz').fields.map(f => f.key), ['apikey']);
    assert.equal(catalog.byId('qrz').fields[0].required, true);
    // Wavelog/ADIF 接收端要有地址与 API key，默认发原始 ADIF；鉴权头固定 Authorization: Bearer。
    const wavelog = catalog.byId('wavelog').fields;
    assert.deepEqual(wavelog.map(f => f.key), ['url', 'token', 'format']);
    assert.equal(wavelog.find(f => f.key === 'token').required, true);
    assert.equal(wavelog.find(f => f.key === 'format').default, 'adif');
    // LoTW：呼号/DXCC 来自证书、网格继承台站设置，不再手填；只保留证书与 CQ/ITU 分区。
    const lotw = catalog.byId('lotw').fields;
    assert.deepEqual(lotw.map(f => f.key), ['cert', 'cqz', 'ituz']);
    assert.equal(lotw.find(f => f.key === 'cqz').required, true);
    assert.equal(lotw.find(f => f.key === 'ituz').required, true);
    assert.equal(lotw.find(f => f.key === 'cert').required, true);
    // eQSL 导入地址固定为平台默认端点，不再暴露可编辑字段。
    assert.deepEqual(catalog.byId('eqsl').fields.map(f => f.key),
        ['callsign', 'password', 'qthnick']);
    assert.equal(catalog.byId('eqsl').endpoint, undefined);
    // Club Log 的实时上传端点是 clublog.org/realtime.php。
    assert.equal(catalog.byId('clublog').endpoint, 'https://clublog.org/realtime.php');
});

test('catalog: 删除的四项不再从旧配置生效，被删字段也不会残留到 values', () => {
    const merged = catalog.mergeTarget('clublog', {
        batchMax: 7, from: '2026-01-01T00:00:00Z', phase: 'run', skipBusted: false,
        values: {callsign: 'bg7tvf', apikey: 'secret'}
    }, catalog.defaultTarget('clublog'));
    assert.equal(merged.batchMax, 0);
    assert.equal(merged.from, '');
    assert.equal(merged.phase, '');
    assert.equal(merged.skipBusted, true);
    assert.equal(merged.values.callsign, 'BG7TVF');

    const lotw = catalog.mergeTarget('lotw', {
        values: {callsign: 'BG7TVF', gridsquare: 'OK23', dxcc: '242', cqz: '24', ituz: '44',
            url: 'https://example.invalid/upload'}
    }, catalog.defaultTarget('lotw'));
    assert.equal(lotw.values.callsign, undefined);
    assert.equal(lotw.values.gridsquare, undefined);
    assert.equal(lotw.values.dxcc, undefined);
    assert.equal(lotw.values.url, undefined);
    assert.equal(lotw.values.cqz, '24');
    assert.equal(lotw.values.ituz, '44');

    const eqsl = catalog.mergeTarget('eqsl', {
        values: {url: 'https://example.invalid/eqsl', callsign: 'BG7TVF'}
    }, catalog.defaultTarget('eqsl'));
    assert.equal(eqsl.values.url, undefined);
    assert.equal(eqsl.values.callsign, 'BG7TVF');

    const wavelog = catalog.mergeTarget('wavelog', {
        values: {header: 'X-Key', scheme: 'raw', format: 'adif'}
    }, catalog.defaultTarget('wavelog'));
    assert.equal(wavelog.values.header, undefined);
    assert.equal(wavelog.values.scheme, undefined);
});

test('probe: 缺字段报配置不完整，只回字段 key 不裸露英文名', async () => {
    const got = await probe.run('qrz', {values: {}, secrets: {}});
    assert.equal(got.ok, false);
    assert.equal(got.code, 'config');
    assert.equal(got.field, 'apikey');
    assert.equal(got.detail, '');
    const lotw = await probe.run('lotw', {values: {}, secrets: {}});
    assert.equal(lotw.code, 'config');
    assert.equal(lotw.field, 'cqz');
    const noCert = await probe.run('lotw', {values: {cqz: '24', ituz: '44'}, secrets: {}});
    assert.equal(noCert.code, 'config');
    assert.equal(noCert.field, 'cert');
});

test('probe: QRZ 用 ACTION=STATUS 只查 key，不写日志', async () => {
    let seen = null;
    await withHttp(async o => {
        seen = o;
        return {status: 200, text: 'RESULT=OK&STATUS=valid', json: null, error: ''};
    }, async () => {
        const got = await probe.run('qrz', {values: {}, secrets: {apikey: 'ABCD-1234'}});
        assert.equal(got.ok, true);
        assert.equal(got.code, 'ok');
    });
    assert.equal(seen.form.ACTION, 'STATUS');
    assert.equal(seen.form.KEY, 'ABCD-1234');
});

test('probe: QRZ 的 API key 被拒识别为 auth，而不是网络错误', async () => {
    const got = await withHttp(async () => ({
        status: 200, text: 'RESULT=FAIL&REASON=API key not found', json: null, error: ''
    }), () => probe.run('qrz', {values: {}, secrets: {apikey: 'bad'}}));
    assert.equal(got.ok, false);
    assert.equal(got.code, 'auth');
    /* 原始 KEY=VALUE 串不展示，只让前端按 code 翻译。 */
    assert.equal(got.detail, '');
});

test('probe: QRZ 的 STATUS=AUTH 变体也归为凭据错误且不回传原始串', async () => {
    const got = await withHttp(async () => ({
        status: 200,
        text: 'STATUS=AUTH&RESULT=AUTH&REASON=API USER: BOOK: STATUS: AUTH REASON: invalid api key EXTENDED:&EXTENDED=',
        json: null, error: ''
    }), () => probe.run('qrz', {values: {}, secrets: {apikey: 'bad'}}));
    assert.equal(got.ok, false);
    assert.equal(got.code, 'auth');
    assert.equal(got.detail, '');
});

test('probe: QRZ 真实 401 参数串不进入 detail', async () => {
    const got = await withHttp(async () => ({
        status: 401,
        text: 'STATUS=AUTH&RESULT=AUTH&REASON=API USER:  BOOK:  STATUS: AUTH REASON: invalid api key EXTENDED: &EXTENDED=',
        json: null, error: ''
    }), () => probe.run('qrz', {values: {}, secrets: {apikey: 'bad'}}));
    assert.equal(got.ok, false);
    assert.equal(got.code, 'auth');
    assert.equal(got.detail, '');
});

test('probe: eQSL 用只读收件箱接口验证账号，错误口令识别为 auth', async () => {
    const bad = await withHttp(async () => ({
        status: 200,
        text: '<HTML><BODY>[ Login ] Error: No such Username/Password found</BODY></HTML>',
        json: null, error: ''
    }), () => probe.run('eqsl', {values: {callsign: 'BG7TVF'}, secrets: {password: 'wrong'}}));
    assert.equal(bad.code, 'auth');

    const ok = await withHttp(async () => ({
        status: 200,
        text: '<HTML><HEAD><title>Download InBox - eQSL.cc</title></HEAD><BODY></BODY></HTML>',
        json: null, error: ''
    }), () => probe.run('eqsl', {values: {callsign: 'BG7TVF'}, secrets: {password: 'right'}}));
    assert.equal(ok.ok, true);
    assert.equal(ok.code, 'ok');
});

test('probe: 401=凭据被拒、403=平台拒绝访问、连接失败=network', async () => {
    const denied = await withHttp(async () => ({status: 403, text: 'Forbidden', json: null, error: ''}),
        () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(denied.code, 'denied');
    const rejected = await withHttp(async () => ({status: 401, text: 'Unauthorized', json: null, error: ''}),
        () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(rejected.code, 'auth');
    const down = await withHttp(async () => ({status: 0, text: '', json: null, error: 'timeout'}),
        () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(down.code, 'network');
});

test('probe: 平台返回整页 HTML 时不把标签原样塞进 detail', async () => {
    const got = await withHttp(async () => ({
        status: 500,
        text: '<!DOCTYPE html><html><head><title>Maintenance</title></head><body><h1>Down</h1></body></html>',
        json: null, error: ''
    }), () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(got.ok, false);
    assert.ok(!/[<>]/.test(got.detail), 'detail still carries HTML tags');
    assert.ok(got.detail.length <= 300);
});

test('probe: LoTW 缺 CQ/ITU 分区时按字段报配置不完整', async () => {
    const cqz = await probe.run('lotw', {values: {cqz: '', ituz: '44'}, secrets: {cert: 'PEM'}});
    assert.equal(cqz.code, 'config');
    assert.equal(cqz.field, 'cqz');
    const ituz = await probe.run('lotw', {values: {cqz: '24', ituz: ''}, secrets: {cert: 'PEM'}});
    assert.equal(ituz.field, 'ituz');
});

test('probe: 未保存的测试值只用于本次探测，不写回配置缓存', () => {
    const config = require('../lib/sync/config.js');
    const before = config.read().targets.clublog.values.callsign;
    probe.overrideContext('clublog', {values: {callsign: 'ZZZZZZ'}});
    assert.equal(config.read().targets.clublog.values.callsign, before);
});

test('probe: Wavelog 空批次被拒（no-records）说明鉴权已通过', async () => {
    const got = await withHttp(async () => ({
        status: 400,
        text: JSON.stringify({ok: false, error: 'no-records'}),
        json: {ok: false, error: 'no-records'}, error: ''
    }), () => probe.run('wavelog', {
        values: {url: 'https://log.example/api/import'},
        secrets: {token: 'secret'}
    }));
    assert.equal(got.ok, true);
    assert.equal(got.code, 'ok');
});
