'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(ROOT, 'public/js/pages/devices-page.mjs'), 'utf8');
const i18n = fs.readFileSync(path.join(ROOT, 'public/js/i18n.js'), 'utf8');

/** ERROR_KEYS 字面量：'code': 'dev.error.xxx'。 */
function errorKeys(text) {
    const block = /const ERROR_KEYS = \{([\s\S]*?)\n\};/.exec(text);
    assert.ok(block, 'devices-page.mjs 必须有 ERROR_KEYS 表');
    const map = {};
    const pattern = /'([a-z0-9-]+)':\s*'(dev\.error\.[a-z0-9-]+)'/g;
    let hit;
    while ((hit = pattern.exec(block[1])) !== null) {
        assert.equal(map[hit[1]], undefined, 'ERROR_KEYS 不得重复定义 ' + hit[1]);
        map[hit[1]] = hit[2];
    }
    return map;
}

test('设备页错误文案：席位/天线约束的错误码都要有专属文案', () => {
    const map = errorKeys(page);
    const codes = [
        'seat-full',
        'seat-offline',
        'antenna-occupied',
        'band-mismatch',
        'antenna-unreachable',
        'no-spare-antenna',
        'radio-unbound',
        'rf-graph-missing',
        'spare-route-failed',
        'access-not-custom',
        'invalid-action',
        'invalid-arg',
        'invalid-command-param',
        // 单段主题前缀：与字段 ID 无关，必须有专属文案，不能再落到「字段 ID 无效或重复」。
        'access-topic-prefix-too-short'
    ];
    for (const code of codes) {
        assert.ok(map[code], code + ' 必须映射到 dev.error.' + code);
        assert.ok(i18n.includes("'" + map[code] + "':"), code + ' 的文案键 ' + map[code] + ' 必须存在于 i18n');
    }
    // 不能只映射到通用文案：那等于没修。
    assert.notEqual(map['seat-full'], 'dev.error.generic');
});

test('设备页错误码优先读 HttpError.body.error，保留 message 兼容', async () => {
    const {deviceErrorCode} = await import('../public/js/pages/devices-page.mjs');
    // 传输层抛 HttpError：服务端 {error} 在 body 里，message 只是 HTTP 状态。
    assert.equal(deviceErrorCode({message: 'HTTP 409', body: {error: 'seat-full'}}), 'seat-full');
    assert.equal(deviceErrorCode({message: 'HTTP 409', body: {error: 'antenna-occupied'}}), 'antenna-occupied');
    // body 优先于 message：两者都有时以服务端业务码为准。
    assert.equal(deviceErrorCode({message: 'antenna-occupied', body: {error: 'seat-full'}}), 'seat-full');
    // 旧抛法：错误码直接塞在 message 里。
    assert.equal(deviceErrorCode({message: 'seat-offline'}), 'seat-offline');
    // 认不出来的错误返回空串，由调用方退回通用文案。
    assert.equal(deviceErrorCode(new Error('HTTP 500')), '');
    assert.equal(deviceErrorCode(null), '');
});

test('设备页表单内联错误与批量保存都走 deviceErrorCode()', () => {
    // 表单内联错误与草稿批量保存不再直接查 error.message。
    assert.match(page, /errorBox\.textContent = errorText\(deviceErrorCode\(error\) \|\| 'generic'\);/);
    assert.match(page, /showToast\(errorText\(deviceErrorCode\(error\) \|\| 'generic'\)\);/);
    assert.doesNotMatch(page, /ERROR_KEYS\[error\.message\]/);
});
