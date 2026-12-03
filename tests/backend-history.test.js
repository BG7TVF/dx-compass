'use strict';

/**
 * 黑匣子留痕层的读路径单测：
 *   1. 建表语句幂等（重复启动不报错）；
 *   2. 原始 payload 按内容哈希去重 + 锚点补写；
 *   3. propData 快照写入与「取最近一条」查询能对上；
 *   4. /api/prop 在 propData 来自回灌时带 stale 标记。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const history = require('../lib/storage/history-sql.js');
const service = require('../lib/propagation/service.js');

const MIN = 60 * 1000;
const HOUR = 3600 * 1000;
const nowMs = Date.UTC(2026, 11, 3, 12, 0, 0);
const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();

function ctx(map) {
    return {
        get: async key => map[key],
        set: async (key, value) => { map[key] = value; }
    };
}

/* ------------------------------------------------------------- 建表幂等 */

test('history.create() 全部使用 CREATE IF NOT EXISTS，可重复执行', () => {
    const statements = history.create();
    assert.ok(statements.length >= 15, '至少 15 张表 + 索引');
    for (const sql of statements) {
        assert.match(sql, /CREATE .*IF NOT EXISTS/);
        assert.ok(!sql.includes('\n;'), '每条语句自结束');
    }
    // 15 张表都在滚动白名单里（contest_rules 也建表，但不参与清理）
    for (const table of history.ROLLING_TABLES) {
        assert.ok(statements.some(sql => sql.includes('TABLE IF NOT EXISTS ' + table + ' ')),
            '缺少表 ' + table);
    }
});

/* -------------------------------------------------- payload 哈希去重入库 */

test('payloadStatements 只在内容变化时落库', () => {
    const first = history.payloadStatements(null, [
        {source: 'kp', url: 'u/kp', text: 'AAA', bytes: 3, ts: iso(0)}
    ]);
    assert.equal(first.stmts.length, 1);
    assert.match(first.stmts[0], /INSERT INTO raw_payloads/);
    assert.match(first.stmts[0], /'kp'/);
    assert.match(first.stmts[0], /'u\/kp'/);

    // 同哈希、未过锚点 → 不写
    const same = history.payloadStatements(first.prev, [
        {source: 'kp', url: 'u/kp', text: 'AAA', bytes: 3, ts: iso(10 * 60 * 1000)}
    ]);
    assert.equal(same.stmts.length, 0);
    assert.deepEqual(same.prev, first.prev);

    // 内容变了 → 写
    const changed = history.payloadStatements(first.prev, [
        {source: 'kp', url: 'u/kp', text: 'BBB', bytes: 3, ts: iso(10 * 60 * 1000)}
    ]);
    assert.equal(changed.stmts.length, 1);
    assert.notEqual(changed.prev.kp.hash, first.prev.kp.hash);
});

test('payloadStatements 内容不变也会按锚点间隔补一根基准行', () => {
    const prev = history.payloadStatements(null, [
        {source: 'drap', url: 'u/drap', text: 'X', bytes: 1, ts: iso(0)}
    ]).prev;
    assert.equal(history.payloadStatements(prev, [
        {source: 'drap', url: 'u/drap', text: 'X', bytes: 1, ts: iso(20 * 60 * 1000)}
    ]).stmts.length, 0);
    const aged = history.payloadStatements(prev, [
        {source: 'drap', url: 'u/drap', text: 'X', bytes: 1, ts: iso(31 * 60 * 1000)}
    ]);
    assert.equal(aged.stmts.length, 1);
    assert.equal(new Date(aged.prev.drap.ts).getTime() - nowMs, 31 * 60 * 1000);
});

test('payloadStatements 忽略缺来源的条目并原样透传状态码', () => {
    const result = history.payloadStatements(null, [
        null, {text: 'no source'},
        {source: 'ham', text: '<solarmin/>', status: 503, bytes: 10, ts: iso(0)}
    ]);
    assert.equal(result.stmts.length, 1);
    assert.match(result.stmts[0], /'503'|503/);
});

/* ------------------------------------------------------- propData 快照 */

test('snapshotInsert 与 latestSnapshotQuery 配套，供重启回灌', () => {
    const sql = history.snapshotInsert('propData', {ts: iso(0), kp: {list: []}});
    assert.match(sql, /source = 'propData'|, 'propData',/);
    assert.match(sql, /'snapshot'/);
    assert.match(sql, /"kp":/);

    const query = history.latestSnapshotQuery('propData', 'snapshot');
    assert.match(query, /FROM raw_payloads/);
    assert.match(query, /ORDER BY id DESC LIMIT 1/);
    assert.match(query, /'propData'/);
    assert.equal(history.snapshotInsert('propData', null), null);
});

test('snapshotInsert 对单引号做转义，不破坏语句', () => {
    const sql = history.snapshotInsert('propData', {note: "it's fine"});
    assert.equal((sql.match(/'/g) || []).length % 2, 0);
    assert.match(sql, /it''s fine/);
});

/* ---------------------------------------- 黑匣子视图与只读接口是否同步 */

test('records 页的黑匣子表名全部在 /api/history 白名单内', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(
        path.join(__dirname, '..', 'public', 'js', 'pages', 'records-page.mjs'), 'utf8');
    const block = src.match(/const BB_TABLES = \[([\s\S]*?)\];/);
    assert.ok(block, 'records 页缺少 BB_TABLES 清单');
    const tables = [...block[1].matchAll(/'([a-z0-9_]+)'/g)].map(match => match[1]);
    assert.ok(tables.length >= 15, '黑匣子应覆盖全部历史表');
    for (const table of tables) {
        assert.ok(history.QUERYABLE.includes(table), '表 ' + table + ' 未被 /api/history 放行');
    }
    for (const table of history.QUERYABLE) {
        assert.ok(tables.includes(table), '黑匣子视图漏了表 ' + table);
    }
});

/* ------------------------------------------------- /api/prop 的 stale 标记 */

test('getSnapshot 透传回灌写进 propData 的 stale 标记', async () => {
    const stamp = iso(-45 * 60 * 1000);
    const snapshot = ctx({propData: {ts: stamp, stale: stamp, fetched: {}, errors: []}});
    const out = await service.getSnapshot(snapshot, {now: nowMs});
    assert.equal(out.stale, stamp);
    assert.ok(out.forecast, '回灌数据同样要能算出 forecast');
});

test('getSnapshot 正常采集时不带 stale', async () => {
    const snapshot = ctx({propData: {ts: iso(0), fetched: {}, errors: []}});
    const out = await service.getSnapshot(snapshot, {now: nowMs});
    assert.equal(out.stale, null);
});

test('propData 本身过期（隔夜上下文）也标 stale，不必等回灌链', async () => {
    const old = iso(-90 * MIN);
    const out = await service.getSnapshot(ctx({propData: {ts: old, fetched: {}, errors: []}}), {now: nowMs});
    assert.equal(out.stale, old);
});

test('propData 在一个采集周期内不标 stale', async () => {
    const fresh = iso(-30 * MIN);
    const out = await service.getSnapshot(ctx({propData: {ts: fresh, fetched: {}, errors: []}}), {now: nowMs});
    assert.equal(out.stale, null);
});

test('propData 完全缺失时仍是 collecting（回灌链负责补）', async () => {
    const out = await service.getSnapshot(ctx({}), {now: nowMs});
    assert.deepEqual(out, {error: 'collecting'});
});
