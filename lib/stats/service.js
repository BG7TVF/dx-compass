'use strict';

// OP Competition / Band Stats / Radio Info 的 prepare/complete 编排层。
// SQL 全在 lib/storage/stats-sql.js（架构约束），这里只做“发什么查询 + 怎么把行组装成前端要的
// 结构”，与 lib/activity/service.js 同构，供 flow 的 Prepare / Build function 节点调用。
const sql = require('../storage/stats-sql.js');

const num = v => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};
const str = v => (v === undefined || v === null ? '' : String(v));

/**
 * 波段排序：复刻上游把 160/80/40/20/15/10 放在前的展示顺序，其余按波长降序补在后面；
 * 未知名称（含历史残留的兆赫数值）排到末尾，绝不丢弃数据。
 */
const BAND_ORDER = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m', '4m', '2m', '70cm'];

function bandRank(band) {
    const i = BAND_ORDER.indexOf(band);
    if (i >= 0) return i;
    const m = BAND_ORDER.length + 1000 - (parseFloat(band) || 0);
    return m;
}

function byBand(a, b) {
    return bandRank(a.band) - bandRank(b.band);
}

// ── OP Competition ─────────────────────────────────────────────────────────
function prepareOpCompetition(query) {
    const q = query || {};
    return {
        kind: 'op-competition',
        sql: sql.opCompetitionQuery(q.sort),
        sort: ['qsos', 'mults', 'score'].includes(q.sort) ? q.sort : 'qsos'
    };
}

function completeOpCompetition(prepared, rows) {
    const list = Array.isArray(rows) ? rows : [];
    const operators = list.map((row, index) => {
        const qsos = num(row.qsos);
        const distinct = num(row.distinct_calls);
        const points = num(row.points);
        const mults = num(row.mults);
        return {
            rank: index + 1,
            operator: str(row.operator),
            qsos,
            points,
            mults,
            busted: Math.max(0, qsos - distinct),
            runs: num(row.runs),
            sandp: num(row.sandp),
            rate1h: num(row.rate1h),
            rate2h: num(row.rate2h),
            score: num(row.score)
        };
    });
    const totals = operators.reduce((acc, o) => {
        acc.qsos += o.qsos;
        acc.points += o.points;
        acc.mults += o.mults;
        acc.busted += o.busted;
        acc.runs += o.runs;
        acc.sandp += o.sandp;
        acc.rate1h += o.rate1h;
        return acc;
    }, {qsos: 0, points: 0, mults: 0, busted: 0, runs: 0, sandp: 0, rate1h: 0});
    return {
        generatedAt: new Date().toISOString(),
        sort: prepared && prepared.sort ? prepared.sort : 'qsos',
        operators,
        totals
    };
}

// ── Band Stats ──────────────────────────────────────────────────────────────
function prepareBandStats() {
    return {kind: 'band-stats', sql: sql.bandStatsQuery()};
}

function completeBandStats(prepared, rows) {
    const list = Array.isArray(rows) ? rows : [];
    const bands = [];
    const qMap = new Map();
    const sMap = new Map();
    for (const row of list) {
        const rowtype = str(row.rowtype);
        if (rowtype === 'summary') {
            const qsos = num(row.cnt);
            const distinct = num(row.distinct_calls);
            bands.push({
                band: str(row.band),
                qsos,
                busted: Math.max(0, qsos - distinct),
                points: num(row.points),
                mults: num(row.mults),
                rate1h: num(row.rate1h),
                score: num(row.score)
            });
        } else if (rowtype === 'qseries') {
            pushBucket(qMap, str(row.band), str(row.bucket), num(row.cnt));
        } else if (rowtype === 'sseries') {
            pushBucket(sMap, str(row.band), str(row.bucket), num(row.cnt));
        }
    }
    bands.sort(byBand);
    return {
        generatedAt: new Date().toISOString(),
        bands,
        qsoSeries: seriesArray(qMap),
        spotSeries: seriesArray(sMap)
    };
}

function pushBucket(map, band, bucket, value) {
    if (!band || !bucket) return;
    if (!map.has(band)) map.set(band, new Map());
    map.get(band).set(bucket, value);
}

// 把所有出现过的 5 分钟桶拍平成升序时间轴，每条 series 给一个与之对齐的 points（{t,count}）。
function seriesArray(map) {
    const buckets = new Set();
    for (const perBand of map.values()) {
        for (const bucket of perBand.keys()) buckets.add(bucket);
    }
    const axis = [...buckets].sort();
    const series = [];
    for (const [band, perBucket] of map) {
        series.push({
            band,
            points: axis.map(t => ({t, count: perBucket.has(t) ? perBucket.get(t) : 0}))
        });
    }
    series.sort((a, b) => byBand(a, b));
    return {axis, series};
}

// ── Radio Info ──────────────────────────────────────────────────────────────
function prepareRadioStats(global) {
    const states = (global && typeof global.get === 'function' ? global.get('radioStates') : null) || {};
    return {kind: 'radio-stats', sql: sql.radioStatsQuery(), radioStates: states};
}

/** 电台运行状态：N1MM RadioInfo 只有 IsRunning/IsTransmitting/IsSplit，按其组合给一个展示标签键。 */
function radioStatusKey(r) {
    if (!r.isRunning) return 'idle';
    if (r.isTransmitting) return 'tx';
    if (r.isSplit) return 'split';
    return 'run';
}

function completeRadioStats(prepared, rows) {
    const list = Array.isArray(rows) ? rows : [];
    // 按 radionr 聚合每波段计数，供每张电台卡取用。
    const byRadio = new Map();
    for (const row of list) {
        const key = str(row.radionr);
        if (!byRadio.has(key)) byRadio.set(key, {bands: {}, total: 0});
        const slot = byRadio.get(key);
        const band = str(row.band);
        const cnt = num(row.cnt);
        if (band) slot.bands[band] = (slot.bands[band] || 0) + cnt;
        slot.total += cnt;
    }
    const states = (prepared && prepared.radioStates) || {};
    const radios = Object.keys(states).sort().map(seat => {
        const r = states[seat] || {};
        const agg = byRadio.get(str(r.radioNr)) || {bands: {}, total: 0};
        return {
            seat,
            radioNr: str(r.radioNr),
            instance: str(r.instance),
            stationName: str(r.stationName),
            radioName: str(r.radioName),
            opCall: str(r.opCall),
            freqKhz: r.freqKhz === undefined || r.freqKhz === null ? null : num(r.freqKhz),
            txFreqKhz: r.txFreqKhz === undefined || r.txFreqKhz === null ? null : num(r.txFreqKhz),
            mode: str(r.mode),
            isRunning: !!r.isRunning,
            isTransmitting: !!r.isTransmitting,
            isSplit: !!r.isSplit,
            statusKey: radioStatusKey(r),
            functionKeyCaption: str(r.functionKeyCaption),
            ts: str(r.ts),
            rate1h: agg.total,
            bands: agg.bands
        };
    });
    return {generatedAt: new Date().toISOString(), radios};
}

module.exports = {
    prepareOpCompetition,
    completeOpCompetition,
    prepareBandStats,
    completeBandStats,
    prepareRadioStats,
    completeRadioStats
};
