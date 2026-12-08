'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const maintenance = require('../lib/maintenance');
const schema = require('../public/shared/settings/schema.js');

class Context {
    constructor(values = {}) { this.values = {...values}; }
    get(key) { return this.values[key]; }
    set(key, value) { this.values[key] = value; }
}

test('retention purge follows settings and skips disabled scopes', () => {
    const ctx = new Context({uiSettings: {
        autoPurge: true, retentionSpotsDays: 7, retentionQsoDays: 3,
        retentionRecordingMonths: 6, retentionHistoryDays: 0
    }});
    const {statements} = maintenance.purge(ctx);
    const scopes = statements.map(s => s.scope);
    assert.deepEqual(scopes, ['spots', 'qsos', 'recordings', 'neighbors', 'activity', 'activity']);
    assert.match(statements[0].topic, /-7 days/);
    assert.match(statements[1].topic, /-3 days/);
    assert.match(statements[2].topic, /-6 months/);
    assert.match(statements[3].topic, /DELETE FROM neighbors/);
    assert.match(statements[3].topic, /-60 minutes/);

    const off = new Context({uiSettings: {autoPurge: false}});
    assert.deepEqual(maintenance.purge(off), {statements: []});

    /* invalid values are rejected by the schema and fall back to "keep all" */
    const bad = new Context({uiSettings: {
        autoPurge: true, retentionSpotsDays: 'many', retentionQsoDays: -5, retentionHistoryDays: 0
    }});
    const fallback = maintenance.purge(bad);
    assert.deepEqual(fallback.statements.map(s => s.scope),
        ['recordings', 'neighbors', 'activity', 'activity']);
});

test('retention purge rolls the black-box history tables by retentionHistoryDays', () => {
    const ctx = new Context({uiSettings: {
        autoPurge: true, retentionSpotsDays: 0, retentionQsoDays: 0, retentionActivityDays: 0,
        retentionHistoryDays: 14
    }});
    const {statements} = maintenance.purge(ctx);
    const history = statements.filter(s => s.scope === 'history');
    // 14 张滚动表各一条 DELETE（contest_rules 不在其中，系统自动更新不清）。
    assert.equal(history.length, 14);
    // 实现用绝对 ISO 截止时间（ts < '2026-11-...'），断言截止点约 14 天前。
    const cutoffMs = Date.now() - 14 * 86400000;
    assert.ok(history.every(s => {
        const m = s.topic.match(/< '([^']+)'/);
        return m && Math.abs(Date.parse(m[1]) - cutoffMs) < 120000;
    }), 'all history deletes use the 14-day cutoff');
    assert.ok(!history.some(s => /FROM contest_rules/.test(s.topic)), 'contest_rules must be exempt');
    assert.ok(history.some(s => /FROM n1mm_packets/.test(s.topic)));
    assert.ok(history.some(s => /FROM device_telemetry/.test(s.topic)));
    assert.ok(history.some(s => /FROM scp_entries WHERE batch_ts/.test(s.topic)),
        'scp_entries is purged by its batch_ts column');

    // 0 = 永久：不产生任何 history 语句。
    const keep = maintenance.purge(new Context({uiSettings: {
        autoPurge: true, retentionHistoryDays: 0
    }}));
    assert.equal(keep.statements.filter(s => s.scope === 'history').length, 0);
});

test('disk check honours the alert switch and its own check interval', () => {
    const ctx = new Context({uiSettings: {diskAlert: false}});
    assert.deepEqual(maintenance.diskCheck(ctx), {enabled: false});

    const live = new Context({uiSettings: {diskAlert: true, diskCheckSec: 300}});
    const first = maintenance.diskCheck(live, {now: 1000000, path: process.cwd()});
    assert.equal(first.enabled, true);
    assert.equal(typeof first.usedPct, 'number');
    assert.equal(first.threshold, 90);
    const again = maintenance.diskCheck(live, {now: 1000000 + 1000, path: process.cwd()});
    assert.deepEqual(again, {skipped: true});
});

test('settings-driven runtime keys are marked wired', () => {
    /* 抓取节奏（pollDxwatchSec / pollRbnSec / pollPskrSyncSec / collectSec）与网络项
     * （httpProxy / fetchTimeoutMs / upstreamBase）在 cfgV6 起不再是设置项：
     * 常量写死在 lib/spots/service.js 与 lib/propagation/collector.js 里。 */
    const keys = ['sourceDxwatch',
        'sourceRbn', 'sourcePskr', 'freshSec', 'retentionSpotsDays',
        'retentionRecordingMonths', 'retentionQsoDays', 'retentionHistoryDays', 'autoPurge', 'maxCallsigns',
        'recordingRepeat',
        'diskWarnPct', 'diskCheckSec', 'diskAlert',
        'condClosed', 'condGood', 'condFair'];
    for (const key of keys) {
        const field = schema.FIELD_MAP[key];
        assert.ok(field, key + ' missing from schema');
        assert.equal(field.wired, true, key + ' should be wired');
        assert.ok(['server', 'both'].includes(field.scope), key + ' should reach the server');
    }
});
