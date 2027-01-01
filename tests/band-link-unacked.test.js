'use strict';

/**
 * 频率联动：设备没回执不是失败。
 *
 * 现场同屏出现两种说法：天线切换区写「已发送，设备未回执」，
 * 电台卡却写「切换命令下发失败」。命令其实已经 publish 成功，
 * 只是设备没回 ACK：这类结果必须记 unacked，只有真正的发布失败
 * 才记 route-failed。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const bandLink = require('../lib/devices/band-link.js');

const ANTENNAS = [{id: 'ant-1', name: 'ANT-20', bands: ['20m'], routed_by: []}];
const SEATS = [{seat: 'PC1', band: '20m', online: true, reachable: ['ant-1']}];

function fixture() {
    return {version: 1, seats: {PC1: {enabled: true, seen_band: '40m'}}};
}

test('静默设备：202 + ack:false 记 unacked，不记 route-failed', async () => {
    const result = await bandLink.tick({
        now: new Date('2026-03-01T12:00:00Z'),
        state: fixture(),
        seats: SEATS,
        antennas: ANTENNAS,
        route: async () => ({status: 202, payload: {ok: true, ack: false, warning: 'ack-timeout'}})
    });
    assert.equal(result.actions[0].reason, 'unacked');
    assert.equal(result.state.seats.PC1.last.reason, 'unacked');
});

test('ack-timeout 拒绝也是「已发送未回执」，不是失败', async () => {
    const result = await bandLink.tick({
        now: new Date('2026-03-01T12:00:01Z'),
        state: fixture(),
        seats: SEATS,
        antennas: ANTENNAS,
        route: async () => ({status: 504, payload: {ok: false, error: 'ack-timeout'}})
    });
    assert.equal(result.state.seats.PC1.last.reason, 'unacked');
});

test('真正的下发失败仍然记 route-failed', async () => {
    const result = await bandLink.tick({
        now: new Date('2026-03-01T12:00:02Z'),
        state: fixture(),
        seats: SEATS,
        antennas: ANTENNAS,
        route: async () => ({status: 502, payload: {ok: false, error: 'transport-connect'}})
    });
    assert.equal(result.state.seats.PC1.last.reason, 'route-failed');
});
