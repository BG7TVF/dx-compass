'use strict';

/**
 * 「在线日志」测试按钮的后端探测（lib/sync/probe.js）。
 *
 * 探测必须走平台真实接口，测试里不能连外网，所以统一替换 http.request，
 * 只验证「平台原话 → code」这一步：认证被拒、网络失败、配置缺失不能混为一谈。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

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
    // Wavelog/ADIF 接收端要有地址与 API key，默认发原始 ADIF。
    const wavelog = catalog.byId('wavelog').fields;
    assert.equal(wavelog.find(f => f.key === 'url').required, true);
    assert.equal(wavelog.find(f => f.key === 'token').required, true);
    assert.equal(wavelog.find(f => f.key === 'token').label, 'API key');
    assert.equal(wavelog.find(f => f.key === 'format').default, 'adif');
    // Club Log 的实时上传端点是 clublog.org/realtime.php。
    assert.equal(catalog.byId('clublog').endpoint, 'https://clublog.org/realtime.php');
});

test('probe: 缺字段报配置不完整，不冒充认证失败', async () => {
    const got = await probe.run('qrz', {values: {}, secrets: {}});
    assert.equal(got.ok, false);
    assert.equal(got.code, 'config');
    assert.match(got.detail, /API key/);
    const lotw = await probe.run('lotw', {values: {}, secrets: {}});
    assert.equal(lotw.code, 'config');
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
    assert.match(got.detail, /API key not found/);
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

test('probe: HTTP 401/403 与连接失败分别归到 auth / network', async () => {
    const denied = await withHttp(async () => ({status: 403, text: 'Forbidden', json: null, error: ''}),
        () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(denied.code, 'auth');
    const down = await withHttp(async () => ({status: 0, text: '', json: null, error: 'timeout'}),
        () => probe.run('clublog', {values: {callsign: 'BG7TVF'}, secrets: {apikey: 'k'}}));
    assert.equal(down.code, 'network');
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
