'use strict';

/**
 * 波段标识口径（候选复审第 3 项）：界面早已把 70cm 列进可选波段，
 * 服务端只认米波会把它判成「波段格式无效」，2m/6m 却正常。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const model = require('../lib/devices/model.js');
const rf = require('../lib/devices/rf.js');

test('天线波段接受 70cm 这类厘米波标识', () => {
    const saved = model.normalizeDevice(
        {type: 'antenna', name: '70cm vertical', bands: '70cm, 2m;6M'},
        {devices: []}
    );
    assert.equal(saved.ok, true, saved.error);
    assert.deepEqual(saved.device.bands, ['70cm', '2m', '6m']);

    const parsed = model.parseBands('70cm 23cm 20m');
    assert.deepEqual(parsed.bands, ['70cm', '23cm', '20m']);
    assert.deepEqual(parsed.invalid, []);
});

test('非法写法仍然被拒，不会因为放宽厘米波而放过垃圾值', () => {
    assert.equal(model.normalizeDevice(
        {type: 'antenna', name: 'Bad', bands: '70 centimeters'},
        {devices: []}
    ).error, 'invalid-band');
    assert.equal(model.normalizeDevice(
        {type: 'antenna', name: 'Bad', bands: '70c'},
        {devices: []}
    ).error, 'invalid-band');
});

test('射频连线校验与设备模型用同一套波段标识', () => {
    assert.equal(rf.BAND_PATTERN.test('70cm'), true);
    assert.equal(model.BAND_PATTERN.test('70cm'), true);
    assert.equal(rf.BAND_PATTERN.test('70m'), true);
    assert.equal(rf.BAND_PATTERN.test('70'), false);
});
