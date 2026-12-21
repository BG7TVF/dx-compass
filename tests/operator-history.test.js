'use strict';

/**
 * 站态接口的操作员历史容错。
 *
 * 旧版持久化上下文里 operatorHistory 可能是一个对象（`{}`）。stationState
 * 直接 `.slice()` 会抛 TypeError，导致 /api/station/state 永远不返回：
 * QSO/OP 首屏拿不到实时电台与席位，只剩设备快照里的席位名。这里锁住
 * 读取时的归一化，保证接口不会再因此挂死。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const service = require('../lib/qsos/service.js');

class Context {
    constructor(values = {}) { this.values = {...values}; }
    get(key) { return this.values[key]; }
    set(key, value) { this.values[key] = value; }
}

test('非数组 operatorHistory 不再让站态接口抛错', () => {
    const ctx = new Context({
        radioStates: {},
        operatorSessions: {},
        operatorHistory: {}
    });
    const state = service.stationState(ctx);
    assert.deepEqual(state.operator_history, []);
    assert.ok(Array.isArray(ctx.get('operatorHistory')), '读取后要就地修复成数组');
});

test('旧对象形态能展开的条目仍然保留', () => {
    const rows = [
        {seat: 'S1', operator: 'BG7TVF', start_ts: '2026-12-20T00:00:00Z'},
        {seat: 'S2', operator: 'BG7TVX', start_ts: '2026-12-20T01:00:00Z'}
    ];
    const ctx = new Context({
        radioStates: {},
        operatorSessions: {},
        operatorHistory: {S1: [rows[0]], S2: [rows[1]]}
    });
    const state = service.stationState(ctx);
    assert.deepEqual(state.operator_history.map(row => row.seat).sort(), ['S1', 'S2']);
});

test('新电台换人时操作员历史按数组追加', () => {
    const ctx = new Context({
        radioStates: {},
        operatorSessions: {},
        operatorHistory: {}
    });
    service.saveRadioState(ctx, {
        seat: 'S1',
        radioNr: '1',
        opCall: 'BG7TVF',
        ts: '2026-12-20T02:00:00Z'
    });
    const history = ctx.get('operatorHistory');
    assert.ok(Array.isArray(history));
    assert.equal(history.length, 1);
    assert.equal(history[0].seat, 'S1');
    assert.equal(history[0].operator, 'BG7TVF');
});

test('站态接口仍然返回席位与实时电台', () => {
    const ctx = new Context({
        radioStates: {
            'ZZFX1:1': {
                seat: 'ZZFX1:1', radioNr: '1', radioName: 'FXRIG1',
                freqKhz: 14020, mode: 'CW', ts: '2026-12-20T02:00:00Z'
            }
        },
        operatorSessions: {},
        operatorHistory: []
    });
    const state = service.stationState(ctx);
    assert.equal(state.seats.length, 1);
    assert.equal(state.seats[0].radioName, 'FXRIG1');
    assert.equal(state.radios['ZZFX1:1'].freqKhz, 14020);
});
