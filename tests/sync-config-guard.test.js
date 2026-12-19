'use strict';

/**
 * 回归：/api/sync/config 的必填校验必须先完成、再落库。
 * 400 时 config.snapshot() 与磁盘文件都必须与请求前完全一致。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FILE = path.join(os.tmpdir(), 'dxc-sync-guard-' + process.pid + '.json');
process.env.DXC_SYNC_FILE = FILE;

const sync = require('../lib/sync/index.js');
const config = sync.config;

function seed(secrets) {
    config.write(config.normalizeDoc({
        targets: {
            clublog: {enabled: false, mode: 'batch', values: {callsign: 'BG7TVF'}},
            qrz: {enabled: false, mode: 'batch', values: {}},
            eqsl: {enabled: false, mode: 'batch', values: {callsign: 'BG7TVF'}},
            hrdlog: {enabled: false, mode: 'batch', values: {callsign: 'BG7TVF'}},
            lotw: {enabled: false, mode: 'batch', values: {cqz: '24', ituz: '44'}},
            wavelog: {enabled: false, mode: 'batch', values: {url: 'https://example.test/adif'}}
        },
        secrets: secrets || {}
    }));
}

test('400 后配置与请求前一致（Club Log / eQSL）', () => {
    seed();
    const cases = [
        ['clublog', {enabled: true, mode: 'batch', values: {callsign: '', apikey: ''}}],
        ['eqsl', {enabled: true, mode: 'batch', values: {callsign: '', password: ''}}]
    ];
    for (const [id, body] of cases) {
        const before = JSON.parse(JSON.stringify(config.snapshot()));
        const fileBefore = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        const res = sync.api.saveConfig(null, {targets: {[id]: body}});
        assert.equal(res.statusCode, 400, id + ' 应被拒绝');
        assert.equal(res.payload.error, 'required-missing');
        assert.deepEqual(config.snapshot(), before, id + ' 的 400 不应改动内存配置');
        assert.deepEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')), fileBefore,
            id + ' 的 400 不应写入磁盘');
    }
});

test('enabled=true 时密钥为空同样 400，且 enabled 不落库', () => {
    seed();
    const cases = [
        ['clublog', 'apikey', {callsign: 'BG7TVF'}],
        ['qrz', 'apikey', {}],
        ['eqsl', 'password', {callsign: 'BG7TVF'}],
        ['hrdlog', 'code', {callsign: 'BG7TVF'}],
        ['lotw', 'cert', {cqz: '24', ituz: '44'}],
        ['wavelog', 'token', {url: 'https://example.test/adif'}]
    ];
    for (const [id, key, values] of cases) {
        const before = JSON.parse(JSON.stringify(config.snapshot()));
        const res = sync.api.saveConfig(null, {targets: {[id]: {enabled: true, mode: 'batch', values}}});
        assert.equal(res.statusCode, 400, id + ' 缺密钥应被拒绝');
        assert.equal(res.payload.error, 'required-missing');
        assert.ok(res.payload.fields.includes(key), id + ' 应指向 ' + key);
        assert.deepEqual(config.snapshot(), before, id + ' 的 400 不应改动配置');
        assert.equal(config.snapshot().targets[id].enabled, false, id + ' 不应被启用');
    }
});

test('密钥已配置时允许启用', () => {
    seed({wavelog: {token: 'secret-token'}});
    const res = sync.api.saveConfig(null, {
        targets: {wavelog: {enabled: true, mode: 'batch', values: {url: 'https://example.test/adif'}}}
    });
    assert.equal(res.statusCode, undefined);
    assert.equal(config.snapshot().targets.wavelog.enabled, true);
});

test('校验通过后正常落库', () => {
    seed({clublog: {apikey: 'secret-key'}});
    const res = sync.api.saveConfig(null, {
        targets: {clublog: {enabled: true, mode: 'batch', values: {callsign: 'BG7TVF'}}}
    });
    assert.equal(res.statusCode, undefined);
    const saved = config.snapshot().targets.clublog;
    assert.equal(saved.enabled, true);
    assert.equal(saved.values.callsign, 'BG7TVF');
});

test.after(() => {
    try { fs.rmSync(FILE, {force: true}); } catch (e) { /* ignore */ }
});
