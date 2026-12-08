'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const monitoring = require('../lib/monitoring');
const recording = require('../lib/monitoring/recording.js');

class Context {
    constructor(values = {}) { this.values = {...values}; }
    get(key) { return this.values[key]; }
    set(key, value) { this.values[key] = value; }
}

test('monitoring is always on and ignores client switches', () => {
    const ctx = new Context();
    const now = Date.parse('2026-11-08T12:00:00Z');
    assert.equal(monitoring.setClient(ctx, {on: false, client: 'a'}, now).monitoring, true);
    assert.equal(monitoring.setClient(ctx, {on: false}, now + 1000).monitoring, true);
    assert.deepEqual(monitoring.getState(ctx), {monitoring: true});
});

test('recording rejects malformed schedule input without changing state', () => {
    const ctx = new Context();
    const result = recording.control(ctx, {action: 'schedule', start: '2026-11-08', end: 'bad'});
    assert.equal(result.statusCode, 400);
    assert.equal(result.payload.success, false);
    assert.equal(ctx.get('recording'), undefined);
    assert.equal(recording.control(ctx, {action: 'unknown'}).payload.error, 'unknown action');
});

test('UTC scheduler starts in a window, recovers after restart and stops at end', () => {
    const ctx = new Context();
    recording.control(ctx, {action: 'schedule', start: '11-08 12:00', end: '11-08 13:00'},
        new Date('2026-11-08T10:00:00Z'));
    recording.tick(ctx, new Date('2026-11-08T12:30:00Z'));
    assert.equal(ctx.get('recording').active, true);
    assert.equal(ctx.get('recording').startedAt, '2026-11-08T12:30:00.000Z');
    const stopped = recording.tick(ctx, new Date('2026-11-08T13:01:00Z'));
    assert.deepEqual(stopped.warnings, ['Recording stopped (scheduled end)']);
    assert.equal(ctx.get('recording').active, false);
    assert.equal(ctx.get('recording').schedule, null);
});

test('UTC schedule rolls over year end and manual sessions are not auto-stopped', () => {
    const ctx = new Context();
    recording.control(ctx, {action: 'schedule', start: '12-31 23:50', end: '01-01 00:10'},
        new Date('2026-12-01T00:00:00Z'));
    recording.tick(ctx, new Date('2026-12-31T23:55:00Z'));
    assert.equal(ctx.get('recording').active, true);
    const manual = new Context({recording: {active: true, manual: true,
        schedule: {start: '11-08 10:00', end: '11-08 11:00'}}});
    recording.tick(manual, new Date('2026-11-08T12:00:00Z'));
    assert.equal(manual.get('recording').active, true);
});

test('recording state snapshots restore after restart', () => {
    const ctx = new Context();
    const row = {active: 1, manual: 0, started_at: '2026-11-08T12:30:00.000Z',
        schedule: JSON.stringify({start: '11-09 12:00', end: '11-09 13:00', repeat: 'daily'})};
    assert.equal(recording.restore(ctx, [row]), true);
    assert.deepEqual(ctx.get('recording'), {
        active: true, manual: false, startedAt: '2026-11-08T12:30:00.000Z',
        schedule: {start: '11-09 12:00', end: '11-09 13:00', repeat: 'daily'}
    });
    // 已有实时状态时不覆盖，避免 UDP/HTTP 已经先到时把新状态打回去。
    assert.equal(recording.restore(ctx, [{active: 0, manual: 0, schedule: null}]), false);
    // 坏 JSON 退化为无计划，active/manual 仍照常恢复。
    const broken = new Context();
    assert.equal(recording.restore(broken, [{active: 1, manual: 1, schedule: '{bad'}]), true);
    assert.equal(broken.get('recording').active, true);
    assert.equal(broken.get('recording').manual, true);
    assert.equal(broken.get('recording').schedule, null);
    // 首次启动没有快照行。
    assert.equal(recording.restore(new Context(), []), false);
});

test('tick reports whether the persisted snapshot actually changed', () => {
    const ctx = new Context({recording: {active: false, manual: false, startedAt: null, schedule: null}});
    assert.equal(recording.tick(ctx, new Date('2026-11-08T12:00:00Z')).changed, false);
    recording.control(ctx, {action: 'schedule', start: '11-08 12:00', end: '11-08 13:00'});
    assert.equal(recording.tick(ctx, new Date('2026-11-08T12:30:00Z')).changed, true);
    assert.equal(recording.tick(ctx, new Date('2026-11-08T12:31:00Z')).changed, false);
    // control 成功时必须把可落库的快照一并返回给 flow。
    const started = recording.control(ctx, {action: 'start'});
    assert.equal(started.recording.active, true);
    assert.equal(started.recording.manual, true);
});

test('recording rows use UTC date/time and retain CW and DIGI detail', () => {
    const base = {timestamp: '2026-11-08T23:01:02.000Z', monitored_call: 'K1', de: 'DE1',
        band: '20m', freq: 14074, mode: 'CW', comment: 'CW 27 WPM', snr: 10,
        signal: null, distance_km: 100};
    const cw = recording.prepareSpot(base, {active: true});
    assert.equal(cw.date, '2026-11-08');
    assert.equal(cw.time, '23:01:02');
    assert.equal(cw.detail, '27 WPM');
    const digi = recording.prepareSpot({...base, mode: 'DIGI', comment: 'PSKR FT8 -10 dB'}, {active: true});
    assert.equal(digi.detail, 'FT8');
    assert.equal(recording.prepareSpot(base, {active: false}), null);
});

test('schedule repeat comes from the request or the recordingRepeat setting', () => {
    const req = new Context();
    recording.control(req, {action: 'schedule', start: '11-08 12:00', end: '11-08 13:00',
        repeat: 'weekly'});
    assert.equal(req.get('recording').schedule.repeat, 'weekly');
    recording.tick(req, new Date('2026-11-08T13:01:00Z'));
    assert.equal(req.get('recording').schedule.start, '11-15 12:00');
    assert.equal(req.get('recording').schedule.end, '11-15 13:00');

    const daily = new Context({uiSettings: {recordingRepeat: 'daily'}});
    recording.control(daily, {action: 'schedule', start: '11-08 12:00', end: '11-08 13:00'});
    recording.tick(daily, new Date('2026-11-08T13:01:00Z'));
    assert.equal(daily.get('recording').schedule.start, '11-09 12:00');
    recording.tick(daily, new Date('2026-11-09T12:30:00Z'));
    assert.equal(daily.get('recording').active, true);
});
