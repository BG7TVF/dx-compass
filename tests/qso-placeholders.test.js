'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const storage = require('../lib/storage');
const ingest = require('../lib/qsos/ingest.js');

const TS = '2026-12-04T12:00:00.000Z';

function realQso(n) {
    return {
        n1mmId: 'DXI|REMOTE|{' + n + '}', ts: TS, mycall: 'N0CALL', operator: 'OP',
        call: 'K' + n + 'ABC', band: '20m', freqKhz: 14074, mode: 'CW', rstSnt: '599',
        rstRcv: '599', exchange: '', grid: '', country: 'K', continent: 'NA', zone: '05',
        points: 1, isMult: false, contest: 'CQWW', radioNr: '1', stationName: 'Remote',
        lat: null, lon: null
    };
}

function openDb() {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(':memory:', error => error ? reject(error) : resolve(db));
    });
}

function exec(db, sql) {
    return new Promise((resolve, reject) => db.exec(sql, error => error ? reject(error) : resolve()));
}

function all(db, sql) {
    return new Promise((resolve, reject) => db.all(sql, (error, rows) => error ? reject(error) : resolve(rows)));
}

function close(db) {
    return new Promise(resolve => db.close(() => resolve()));
}

async function stats(db) {
    const [row] = await all(db, storage.qso.countQuery());
    const total = Number(row.total) || 0;
    const placeholders = Number(row.placeholders) || 0;
    return {total, placeholders, real: total - placeholders};
}

test('占位同步在 Score 增长、真实明细补全和真实超额三种情况下都收敛', async () => {
    const db = await openDb();
    try {
        await exec(db, storage.schema.CREATE_QSOS);

        // ContactInfo 全空、Score=4：补 4 条占位行。
        await exec(db, storage.qso.syncPlaceholders(4, 'CQWW', TS));
        assert.deepEqual(await stats(db), {total: 4, placeholders: 4, real: 0});

        // 真实明细到 2 条：回收 2 条占位，总数仍是 4。
        await exec(db, storage.qso.upsert(realQso(1)));
        await exec(db, storage.qso.upsert(realQso(2)));
        await exec(db, storage.qso.syncPlaceholders(4, 'CQWW', TS));
        assert.deepEqual(await stats(db), {total: 4, placeholders: 2, real: 2});

        // Score 涨到 6：只补差额，不重复累加。
        await exec(db, storage.qso.syncPlaceholders(6, 'CQWW', TS));
        assert.deepEqual(await stats(db), {total: 6, placeholders: 4, real: 2});

        // 真实明细补全到 6：占位全部回收。
        for (const n of [3, 4, 5, 6]) await exec(db, storage.qso.upsert(realQso(n)));
        await exec(db, storage.qso.syncPlaceholders(6, 'CQWW', TS));
        assert.deepEqual(await stats(db), {total: 6, placeholders: 0, real: 6});

        // 真实明细超过 Score：保留真实行，不再造占位。
        await exec(db, storage.qso.syncPlaceholders(2, 'CQWW', TS));
        assert.deepEqual(await stats(db), {total: 6, placeholders: 0, real: 6});
    } finally {
        await close(db);
    }
});

test('Score 报文整批 SQL 在 ContactInfo 为空时补出等量占位行', async () => {
    const db = await openDb();
    try {
        await exec(db, storage.schema.CREATE_QSOS);
        await exec(db, storage.n1mm.CREATE_SCORE_STATE);
        const ctx = {
            values: {},
            get(key) { return this.values[key]; },
            set(key, value) { this.values[key] = value; }
        };
        const result = ingest.ingest(ctx, {dynamicresults: {contest: ['CQWW'], score: ['1234'],
            breakdown: [{$: {band: 'total'},
                qso: [{$: {band: 'total', mode: 'ALL'}, _: '10'}],
                mult: [{$: {band: 'total', mode: 'ALL'}, _: '4'}]}]}}, new Date(TS));
        assert.equal(result.kind, 'score');
        await exec(db, result.sql);
        assert.deepEqual(await stats(db), {total: 10, placeholders: 10, real: 0});
    } finally {
        await close(db);
    }
});

test('/api/qsos 查询把真实行排在前并带 placeholder 标记', async () => {
    const db = await openDb();
    try {
        await exec(db, storage.schema.CREATE_QSOS);
        await exec(db, storage.qso.upsert(realQso(1)));
        await exec(db, storage.qso.syncPlaceholders(3, 'CQWW', TS));
        const rows = await all(db, storage.qso.query('10'));
        assert.equal(rows.length, 3);
        assert.equal(rows[0].placeholder, 0);
        assert.equal(rows[0].call, 'K1ABC');
        assert.equal(rows[rows.length - 1].placeholder, 1);
        assert.match(String(rows[rows.length - 1].n1mm_id), /^__PLACEHOLDER__\|/);
    } finally {
        await close(db);
    }
});

test('倍率、告警、建议等统计 SQL 都排除占位行', () => {
    assert.match(storage.qso.matrixQuery(10), /n1mm_id NOT LIKE '__PLACEHOLDER__\|%'/);
    assert.match(storage.qso.checkCall('K1ABC'), /n1mm_id NOT LIKE '__PLACEHOLDER__\|%'/);
    assert.match(storage.qso.backfillCoords(10), /q\.n1mm_id NOT LIKE '__PLACEHOLDER__\|%'/);
    assert.match(storage.alerts.qsoSnapshot(10), /n1mm_id NOT LIKE '__PLACEHOLDER__\|%'/);
    const advice = storage.advice.adviceQuery({
        settings: {}, now: new Date(TS), minutes: 10, multMode: 'wpx',
        recent3h: TS, activitySince: TS
    });
    assert.match(advice.sql, /n1mm_id NOT LIKE '__PLACEHOLDER__\|%'/);
});
