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

const BAND_STEP_MIN = 5;     // Band Stats 折线 / 迷你线用 5 分钟桶（与 SQL BUCKET5 同构）
const TREND_STEP_MIN = 15;   // OP / Radio 速率趋势用 15 分钟桶（与 SQL BUCKET15 同构）
const TREND_WINDOW_MIN = 360; // 趋势窗口 6 小时，与 stats-sql 的 NOW_6H 对齐

/**
 * 连续桶轴：从 windowMin 分钟前一路对齐到当前桶、逐 step 生成到 now，UTC 分钟串
 * YYYY-MM-DDTHH:MM。SQL 只返回真实存在的稀疏桶，这里给出完整时间轴让上层零填充，
 * 根治「开局 / 间歇时窗口里没数据 → 折线画不出来（空白）」。epoch 边界对齐即 UTC
 * 整点分桶，与 SQL 的 printf(min/step*step) 完全一致。
 */
function axisBuckets(windowMin, stepMin, now = Date.now()) {
    const stepMs = stepMin * 60000;
    const end = Math.floor(now / stepMs) * stepMs;
    const count = Math.max(2, Math.round(windowMin / stepMin));
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        out[i] = new Date(end - (count - 1 - i) * stepMs).toISOString().slice(0, 16);
    }
    return out;
}

/** 把稀疏 {bucket→count} Map 折成连续轴上的 points（缺桶补 0）。 */
function foldPoints(map, axis) {
    return axis.map(t => ({t, count: map && map.has(t) ? map.get(t) : 0}));
}

/** 把稀疏总量 Map 折成连续轴上的纯数字数组（迷你线直接吃）。 */
function foldCounts(map, axis) {
    return axis.map(t => (map && map.get(t)) || 0);
}

// 允许调用方注入基准时刻（测试用固定时钟），默认取服务器当前时间。
function clockOf(prepared) {
    return prepared && Number.isFinite(prepared.now) ? prepared.now : Date.now();
}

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
    const operators = [];
    const trendMap = new Map();   // operator -> Map(bucket -> count)
    for (const row of list) {
        if (str(row.rowtype) === 'trend') {
            const op = str(row.operator);
            const bucket = str(row.bucket);
            if (!op || !bucket) continue;
            if (!trendMap.has(op)) trendMap.set(op, new Map());
            trendMap.get(op).set(bucket, num(row.qsos));
            continue;
        }
        const qsos = num(row.qsos);
        const distinct = num(row.distinct_calls);
        const points = num(row.points);
        const mults = num(row.mults);
        operators.push({
            rank: operators.length + 1,   // 排行行已由 SQL 按所选列降序聚在前面，索引即名次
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
        });
    }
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
    // 趋势序列按操作员总 QSO 降序，前端只画前几条即可覆盖领跑者。
    const axis = axisBuckets(TREND_WINDOW_MIN, TREND_STEP_MIN, clockOf(prepared));
    const series = [...trendMap.entries()]
        .map(([operator, perBucket]) => ({operator, points: foldPoints(perBucket, axis)}))
        .sort((a, b) => sumPoints(b.points) - sumPoints(a.points));
    return {
        generatedAt: new Date().toISOString(),
        sort: prepared && prepared.sort ? prepared.sort : 'qsos',
        operators,
        totals,
        trend: {axis, series}
    };
}

function sumPoints(points) {
    let s = 0;
    for (const p of points) s += p.count;
    return s;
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
    // 连续 6 小时轴（5 分钟桶），所有序列沿轴零填充——稀疏窗口不再留白。
    const axis = axisBuckets(TREND_WINDOW_MIN, BAND_STEP_MIN, clockOf(prepared));
    // 总速率序列：把各波段同一桶的计数相加（服务端组装，前端不重算）。
    const totalByBucket = new Map();
    for (const perBucket of qMap.values()) {
        for (const [bucket, count] of perBucket) {
            totalByBucket.set(bucket, (totalByBucket.get(bucket) || 0) + count);
        }
    }
    return {
        generatedAt: new Date().toISOString(),
        bands,
        totalSeries: {axis, points: foldPoints(totalByBucket, axis)},
        qsoSeries: seriesArray(qMap, axis),
        spotSeries: seriesArray(sMap, axis)
    };
}

function pushBucket(map, band, bucket, value) {
    if (!band || !bucket) return;
    if (!map.has(band)) map.set(band, new Map());
    map.get(band).set(bucket, value);
}

// 按给定连续轴把每波段的稀疏桶折成 series.points（{t,count}），轴上缺桶补 0。
function seriesArray(map, axis) {
    const series = [];
    for (const [band, perBucket] of map) {
        series.push({band, points: foldPoints(perBucket, axis)});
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
    // 按 radionr 聚合：'band' 行给每波段计数，'trend' 行给速率迷你线。
    const byRadio = new Map();
    const trendMap = new Map();   // radionr -> Map(bucket -> count)
    for (const row of list) {
        const key = str(row.radionr);
        if (str(row.rowtype) === 'trend') {
            const bucket = str(row.bucket);
            if (!bucket) continue;
            if (!trendMap.has(key)) trendMap.set(key, new Map());
            const perBucket = trendMap.get(key);
            perBucket.set(bucket, (perBucket.get(bucket) || 0) + num(row.cnt));
            continue;
        }
        if (!byRadio.has(key)) byRadio.set(key, {bands: {}, total: 0});
        const slot = byRadio.get(key);
        const band = str(row.band);
        const cnt = num(row.cnt);
        if (band) slot.bands[band] = (slot.bands[band] || 0) + cnt;
        slot.total += cnt;
    }
    const axis = axisBuckets(TREND_WINDOW_MIN, TREND_STEP_MIN, clockOf(prepared));
    const states = (prepared && prepared.radioStates) || {};
    const radios = Object.keys(states).sort().map(seat => {
        const r = states[seat] || {};
        const agg = byRadio.get(str(r.radioNr)) || {bands: {}, total: 0};
        const trend = trendMap.get(str(r.radioNr));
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
            bands: agg.bands,
            trend: trend ? foldCounts(trend, axis) : []
        };
    });
    return {generatedAt: new Date().toISOString(), trendAxis: axis, radios};
}

module.exports = {
    prepareOpCompetition,
    completeOpCompetition,
    prepareBandStats,
    completeBandStats,
    prepareRadioStats,
    completeRadioStats,
    axisBuckets
};
