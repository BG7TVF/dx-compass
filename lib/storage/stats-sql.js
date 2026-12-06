'use strict';

// 复刻上游 Node-Red-Contesting-Dashboard 的 OP Competition / Band Stats / Radio Info
// 三个页面的聚合 SQL。唯一数据来源是 dx-compass 已有的 sqlite 表：
//   qsos（通联明细，含新列 is_run）、band_activity（5 分钟波段播报桶）。
// 与 qso-sql 复用同一条 REAL_ONLY 谓词，保证统计口径与明细一致，不重复造轮子。
const {REAL_ONLY} = require('./qso-sql.js');

// qsos.timestamp 是 ISO 文本（YYYY-MM-DDTHH:MM:SS.sssZ）。取前 19 位与
// strftime('%Y-%m-%dT%H:%M:%S',...) 生成的同格式串做字典序比较，避免 T/毫秒/Z
// 造成的边界误判。
const TS19 = 'substr(timestamp,1,19)';
const NOW_1H = "strftime('%Y-%m-%dT%H:%M:%S','now','-1 hour')";
const NOW_2H = "strftime('%Y-%m-%dT%H:%M:%S','now','-2 hours')";
const NOW_3H = "strftime('%Y-%m-%dT%H:%M:%S','now','-3 hours')";
const NOW_3H_MIN = "strftime('%Y-%m-%dT%H:%M','now','-3 hours')";

/** 5 分钟桶键：与 band_activity 建表触发器完全同构（前 14 位 + 分钟下取整到 5）。 */
const BUCKET5 = "substr(timestamp,1,14) || printf('%02d',(CAST(substr(timestamp,15,2) AS INTEGER)/5)*5)";

const SORT_COLS = {qsos: 'qsos', mults: 'mults', score: 'score'};

/**
 * OP Competition：按 operator 聚合。
 * - busted（重复）不落列，直接由 COUNT(*)-COUNT(DISTINCT call) 在应用层派生（见 complete）。
 * - runs / sandp 用新入库的 is_run 区分跑分 / 找分（上游 IsRunQSO）。
 * - score 复刻上游：有倍率则 mults*points，否则退化为 points。
 * sortBy 走白名单，杜绝把查询参数拼进 SQL。
 */
function opCompetitionQuery(rawSort) {
    const sort = SORT_COLS[rawSort] || 'qsos';
    return 'SELECT operator, ' +
        'COUNT(*) AS qsos, ' +
        'COALESCE(SUM(points),0) AS points, ' +
        'COALESCE(SUM(is_mult),0) AS mults, ' +
        'COUNT(DISTINCT call) AS distinct_calls, ' +
        'SUM(CASE WHEN is_run=1 THEN 1 ELSE 0 END) AS runs, ' +
        'SUM(CASE WHEN is_run=1 THEN 0 ELSE 1 END) AS sandp, ' +
        'SUM(CASE WHEN ' + TS19 + ' >= ' + NOW_1H + ' THEN 1 ELSE 0 END) AS rate1h, ' +
        'SUM(CASE WHEN ' + TS19 + ' >= ' + NOW_2H + ' THEN 1 ELSE 0 END) AS rate2h, ' +
        'CASE WHEN COALESCE(SUM(is_mult),0)=0 THEN COALESCE(SUM(points),0) ' +
        'ELSE COALESCE(SUM(is_mult),0)*COALESCE(SUM(points),0) END AS score ' +
        'FROM qsos ' +
        'WHERE ' + REAL_ONLY + ' AND operator IS NOT NULL AND operator <> \'\' ' +
        'GROUP BY operator ' +
        'ORDER BY ' + sort + ' DESC;';
}

/**
 * Band Stats：一条查询同时取回三类行，用 rowtype 区分，前端一次成型。
 * - summary：每波段全量汇总（点数 / 倍率 / 分数 / 1 小时速率）。
 * - qseries：近 3 小时每 5 分钟每波段的 QSO 计数（QSO Rate by Band 折线）。
 * - sseries：近 3 小时 band_activity 每 5 分钟每波段的播报数（Spot Rate by Band）。
 * 列数与顺序在三个分支严格对齐（rowtype,band,bucket,cnt,distinct,points,mults,rate,score）。
 */
function bandStatsQuery() {
    const summary =
        "SELECT 'summary' AS rowtype, band AS band, NULL AS bucket, " +
        'COUNT(*) AS cnt, COUNT(DISTINCT call) AS distinct_calls, ' +
        'COALESCE(SUM(points),0) AS points, COALESCE(SUM(is_mult),0) AS mults, ' +
        'SUM(CASE WHEN ' + TS19 + ' >= ' + NOW_1H + ' THEN 1 ELSE 0 END) AS rate1h, ' +
        'CASE WHEN COALESCE(SUM(is_mult),0)=0 THEN COALESCE(SUM(points),0) ' +
        'ELSE COALESCE(SUM(is_mult),0)*COALESCE(SUM(points),0) END AS score ' +
        'FROM qsos WHERE ' + REAL_ONLY + ' AND band IS NOT NULL AND band <> \'\' ' +
        'GROUP BY band';
    const qseries =
        "SELECT 'qseries' AS rowtype, band AS band, " + BUCKET5 + ' AS bucket, ' +
        'COUNT(*) AS cnt, 0 AS distinct_calls, 0 AS points, 0 AS mults, 0 AS rate1h, 0 AS score ' +
        'FROM qsos WHERE ' + REAL_ONLY + ' AND band <> \'\' AND ' + TS19 + ' >= ' + NOW_3H + ' ' +
        'GROUP BY bucket, band';
    const sseries =
        "SELECT 'sseries' AS rowtype, band AS band, bucket AS bucket, " +
        'SUM(spots) AS cnt, 0 AS distinct_calls, 0 AS points, 0 AS mults, 0 AS rate1h, 0 AS score ' +
        'FROM band_activity WHERE bucket >= ' + NOW_3H_MIN + ' ' +
        'GROUP BY bucket, band';
    return summary + ' UNION ALL ' + qseries + ' UNION ALL ' + sseries + ';';
}

/**
 * Radio Info 的每电台近 1 小时速率：按 radionr × band 分箱计数，
 * 电台卡本身（OpCall/Freq/Mode/Status/Macro）来自 global.radioStates（内存唯一真源），
 * 在 complete 里与这里的结果合并。
 */
function radioStatsQuery() {
    return 'SELECT COALESCE(radionr,\'\') AS radionr, band, COUNT(*) AS cnt ' +
        'FROM qsos WHERE ' + REAL_ONLY + ' AND band <> \'\' AND ' + TS19 + ' >= ' + NOW_1H + ' ' +
        'GROUP BY radionr, band;';
}

module.exports = {
    opCompetitionQuery,
    bandStatsQuery,
    radioStatsQuery
};
