'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const stats = require('../lib/stats/service.js');
const {completeBandStats, completeOpCompetition, completeRadioStats, axisBuckets} = stats;

// 与 SQL BUCKET5 / BUCKET15 同构的桶键：UTC 分钟串，分钟下取整到 step。
function bucketKey(ms, stepMin) {
    const d = new Date(ms);
    const m = Math.floor(d.getUTCMinutes() / stepMin) * stepMin;
    const p = n => String(n).padStart(2, '0');
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
        'T' + p(d.getUTCHours()) + ':' + p(m);
}

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0); // 2026-12-06T12:00:00Z，整 5/15 分钟

test('连续桶轴：数量、升序、按 step 对齐、末桶落在基准时刻', () => {
    const axis = axisBuckets(360, 5, NOW);
    assert.equal(axis.length, 72);
    assert.equal(axis[axis.length - 1], '2026-12-06T12:00');
    assert.equal(axis[0], '2026-12-06T06:05');
    for (let i = 1; i < axis.length; i++) {
        assert.ok(axis[i] > axis[i - 1], '轴必须严格升序');
        assert.equal(Number(axis[i].slice(14, 16)) % 5, 0, '桶须对齐到 5 分钟');
    }
});

test('Band Stats：稀疏桶沿连续轴零填充 + 总速率序列求和', () => {
    const rows = [
        {rowtype: 'summary', band: '20', cnt: 8, busted: 1, points: 12, mults: 3, rate1h: 4, score: 36},
        {rowtype: 'summary', band: '40', cnt: 3, busted: 0, points: 3, mults: 1, rate1h: 1, score: 3},
        // 20M：两个不连续桶（中间应有 0）
        {rowtype: 'qseries', band: '20', bucket: bucketKey(NOW - 25 * 60000, 5), cnt: 2},
        {rowtype: 'qseries', band: '20', bucket: bucketKey(NOW, 5), cnt: 3},
        // 40M：同一最新桶再叠一笔，验证总序列跨波段相加
        {rowtype: 'qseries', band: '40', bucket: bucketKey(NOW, 5), cnt: 1}
    ];
    const d = completeBandStats({now: NOW}, rows);

    assert.equal(d.qsoSeries.axis.length, 72);
    assert.equal(d.totalSeries.axis.length, 72);

    // 最新桶：20M=3, 40M=1 → total=4
    const lastIdx = d.totalSeries.points.length - 1;
    assert.equal(d.totalSeries.points[lastIdx].count, 4);
    // NOW-25min 桶：20M=2，total=2
    const b25 = bucketKey(NOW - 25 * 60000, 5);
    const idx25 = d.totalSeries.axis.indexOf(b25);
    assert.ok(idx25 >= 0);
    assert.equal(d.totalSeries.points[idx25].count, 2);
    // 轴上一个完全没数据的桶必须为 0（零填充）
    const emptyIdx = 0;
    assert.equal(d.totalSeries.points[emptyIdx].count, 0);

    // 每条波段 series 的 points 与轴等长，且逐点存在
    for (const s of d.qsoSeries.series) {
        assert.equal(s.points.length, 72);
    }
    const m20 = d.qsoSeries.series.find(s => s.band === '20');
    assert.equal(m20.points[idx25].count, 2);
    assert.equal(m20.points[lastIdx].count, 3);

    // summary 仍按波段数产出
    assert.equal(d.bands.length, 2);
    assert.equal(d.bands.find(x => x.band === '20').busted, 1, '重复数直接取 N1MM is_busted 汇总');
    assert.equal(d.bands.find(x => x.band === '40').busted, 0);
});

test('OP Competition：排行序号来自 op 行，趋势按总 QSO 降序并零填充', () => {
    const rows = [
        {rowtype: 'op', operator: 'AAA', qsos: 5, points: 5, busted: 1, mults: 2, runs: 3, sandp: 2, rate1h: 2, rate2h: 4, score: 10},
        {rowtype: 'op', operator: 'BBB', qsos: 9, points: 9, busted: 3, mults: 3, runs: 5, sandp: 4, rate1h: 3, rate2h: 6, score: 27},
        // 趋势：AAA 在两个桶各 1，BBB 在一个桶 4 → BBB 总量更大排在前
        {rowtype: 'trend', operator: 'AAA', bucket: bucketKey(NOW, 15), qsos: 1},
        {rowtype: 'trend', operator: 'AAA', bucket: bucketKey(NOW - 15 * 60000, 15), qsos: 1},
        {rowtype: 'trend', operator: 'BBB', bucket: bucketKey(NOW, 15), qsos: 4}
    ];
    const d = completeOpCompetition({sort: 'qsos', now: NOW}, rows);

    assert.equal(d.operators.length, 2);
    assert.equal(d.operators[0].rank, 1);
    assert.equal(d.totals.qsos, 14);
    assert.equal(d.totals.busted, 4, '重复数取 is_busted 之和，而不是 qsos-去重呼号');
    assert.equal(d.operators.find(x => x.operator === 'BBB').busted, 3);

    assert.equal(d.trend.axis.length, 24);
    assert.equal(d.trend.series.length, 2);
    assert.equal(d.trend.series[0].operator, 'BBB', '趋势应按操作员总 QSO 降序');
    const bbb = d.trend.series[0];
    assert.equal(bbb.points.length, 24);
    assert.equal(bbb.points[bbb.points.length - 1].count, 4);
    assert.equal(bbb.points[0].count, 0);
});

test('Radio Info：band 行算波段计数，trend 行算迷你线，互不污染', () => {
    const prepared = {
        now: NOW,
        radioStates: {'2': {radioNr: '2', opCall: 'OP2', freqKhz: 14000, mode: 'CW'}}
    };
    const rows = [
        {rowtype: 'band', radionr: '2', band: '20', bucket: '', cnt: 4},
        {rowtype: 'band', radionr: '2', band: '40', bucket: '', cnt: 2},
        {rowtype: 'trend', radionr: '2', band: '', bucket: bucketKey(NOW, 15), cnt: 6},
        {rowtype: 'trend', radionr: '2', band: '', bucket: bucketKey(NOW - 15 * 60000, 15), cnt: 3}
    ];
    const d = completeRadioStats(prepared, rows);

    assert.equal(d.radios.length, 1);
    const r = d.radios[0];
    assert.equal(r.rate1h, 6);            // 只累加 band 行 4+2
    assert.equal(r.bands['20'], 4);
    assert.equal(r.bands['40'], 2);
    assert.equal(r.trend.length, 24);
    assert.equal(r.trend[r.trend.length - 1], 6);
    assert.equal(r.trend[r.trend.length - 2], 3);
    assert.equal(r.trend[0], 0);
    assert.equal(d.trendAxis.length, 24);
});

test('空数据：三页仍给出连续轴与零序列（全零窗口前端画破折号）', () => {
    const band = completeBandStats({now: NOW}, []);
    assert.equal(band.totalSeries.points.length, 72);
    assert.ok(band.totalSeries.points.every(p => p.count === 0));
    assert.deepEqual(band.qsoSeries.series, []);

    const op = completeOpCompetition({now: NOW}, []);
    assert.deepEqual(op.operators, []);
    assert.deepEqual(op.trend.series, []);
    assert.equal(op.trend.axis.length, 24);

    const radio = completeRadioStats({now: NOW, radioStates: {}}, []);
    assert.deepEqual(radio.radios, []);
});
