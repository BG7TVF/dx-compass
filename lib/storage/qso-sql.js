'use strict';

const {esc, num} = require('./sql.js');

/**
 * 占位行：Score 报文已经报出 QSO 数量、但 ContactInfo 明细还没到时，
 * 用 n1mm_id = __PLACEHOLDER__|<序号> 在 qsos 表里补齐数量，让库内总数
 * 与 Score 一致。占位行没有任何通联明细，所有倍率、DXCC、速率、对手分析
 * 等统计查询都必须用 REAL_ONLY 排除它们；只有「总数」把它们算进去。
 */
const PLACEHOLDER_PREFIX = '__PLACEHOLDER__|';
const PLACEHOLDER_LIKE = "'__PLACEHOLDER__|%'";
const PLACEHOLDER_MATCH = 'n1mm_id LIKE ' + PLACEHOLDER_LIKE;
const REAL_ONLY = 'n1mm_id NOT LIKE ' + PLACEHOLDER_LIKE;
const PLACEHOLDER_COUNT = '(SELECT COUNT(*) FROM qsos WHERE ' + PLACEHOLDER_MATCH + ')';
const REAL_COUNT = '(SELECT COUNT(*) FROM qsos WHERE ' + REAL_ONLY + ')';

function isPlaceholderId(id) {
    return typeof id === 'string' && id.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * QSO 写入。n1mm_id 上有 UNIQUE 约束，因此用 ON CONFLICT DO UPDATE 而不是
 * INSERT OR REPLACE：后者会先删行再插入，把降级链异步补好的 lat/lon 和来源
 * 一并抹掉（N1MM 在同一条 ContactInfo 上会重发多次）。这里对坐标类字段用
 * COALESCE，报文自带的值优先，只有报文没有坐标时才保留库里已有的补值。
 */
function upsert(qso) {
    return 'INSERT INTO qsos (n1mm_id, timestamp, mycall, operator, call, band, freq_khz, mode, rst_snt, rst_rcv, exchange, gridsquare, countryprefix, continent, zone, points, is_mult, is_run, is_busted, contestname, radionr, stationname, lat, lon, coord_source, coord_accuracy, source) VALUES (' +
        esc(qso.n1mmId) + ', ' + esc(qso.ts) + ', ' + esc(qso.mycall) + ', ' + esc(qso.operator) + ', ' +
        esc(qso.call) + ', ' + esc(qso.band) + ', ' + num(qso.freqKhz) + ', ' + esc(qso.mode) + ', ' +
        esc(qso.rstSnt) + ', ' + esc(qso.rstRcv) + ', ' + esc(qso.exchange) + ', ' + esc(qso.grid) + ', ' +
        esc(qso.country) + ', ' + esc(qso.continent) + ', ' + esc(qso.zone) + ', ' + num(qso.points) + ', ' +
        (qso.isMult ? 1 : 0) + ', ' + (qso.isRun ? 1 : 0) + ', ' + (qso.isBusted ? 1 : 0) + ', ' +
        esc(qso.contest) + ', ' + esc(qso.radioNr) + ', ' +
        esc(qso.stationName) + ', ' + num(qso.lat) + ', ' + num(qso.lon) + ', ' +
        esc(qso.coordSource) + ', ' + esc(qso.coordAccuracy) + ', ' + esc(qso.source) + ')' +
        ' ON CONFLICT(n1mm_id) DO UPDATE SET ' +
        ' timestamp=excluded.timestamp, mycall=excluded.mycall, operator=excluded.operator,' +
        ' call=excluded.call, band=excluded.band, freq_khz=excluded.freq_khz, mode=excluded.mode,' +
        ' rst_snt=excluded.rst_snt, rst_rcv=excluded.rst_rcv, exchange=excluded.exchange,' +
        ' gridsquare=excluded.gridsquare, countryprefix=excluded.countryprefix,' +
        ' continent=excluded.continent, zone=excluded.zone, points=excluded.points,' +
        ' is_mult=excluded.is_mult, is_run=excluded.is_run, is_busted=excluded.is_busted,' +
        ' contestname=excluded.contestname, radionr=excluded.radionr, stationname=excluded.stationname,' +
        ' source=excluded.source,' +
        ' lat=COALESCE(excluded.lat, qsos.lat), lon=COALESCE(excluded.lon, qsos.lon),' +
        /* 经纬度是补上的，来源/精度就得跟着保留；报文这次自带网格时才覆盖。 */
        ' coord_source=COALESCE(excluded.coord_source, qsos.coord_source),' +
        ' coord_accuracy=COALESCE(excluded.coord_accuracy, qsos.coord_accuracy);';
}

function remove(id, call, timestamp) {
    if (id) return "DELETE FROM qsos WHERE n1mm_id = '" + String(id).replace(/'/g, "''") + "';";
    return "DELETE FROM qsos WHERE call = '" + String(call).toUpperCase().replace(/'/g, "''") +
        "' AND timestamp = '" + timestamp + "';";
}

/** 明细查询：真实行优先，占位行排在后面并带 placeholder=1 标记。 */
function query(rawLimit) {
    const limit = parseInt(rawLimit, 10) || 200;
    return 'SELECT *, CASE WHEN ' + PLACEHOLDER_MATCH + ' THEN 1 ELSE 0 END AS placeholder ' +
        'FROM qsos ORDER BY (' + PLACEHOLDER_MATCH + '), id DESC LIMIT ' + limit + ';';
}

/** 总数查询：total 含占位行，placeholders 用来把真实 QSO 数拆出来。 */
function countQuery() {
    return 'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN ' + PLACEHOLDER_MATCH +
        ' THEN 1 ELSE 0 END), 0) AS placeholders FROM qsos;';
}

/**
 * 把占位行同步到 Score 数量。调用方把返回的多条 SQL 当一批执行：
 *   1. 从当前占位数的下一个序号开始，只生成缺少的差额，不会重复插入；
 *   2. 占位目标 = max(0, Score - 真实 QSO 数)，多余的从尾部删除。
 * 「真实报文少于 Score」会补占位，「真实报文补全到超过占位」会把占位全部回收，
 * 两种情况都由同一条 DELETE 的区间判断处理。
 */
function syncPlaceholders(rawScore, contest, ts) {
    const score = Math.max(0, parseInt(rawScore, 10) || 0);
    const at = ts ? String(ts) : new Date().toISOString();
    const statements = [];
    if (score > 0) {
        /* 用 start 先算出下一个缺失序号，只生成差额部分；否则每次 Score/QSO
         * 都要把 1..score 全部重扫一遍，长比赛下代价会越来越大。 */
        statements.push(
            'WITH RECURSIVE start(n) AS (SELECT ' + PLACEHOLDER_COUNT + ' + 1), ' +
            'seq(n) AS (SELECT n FROM start UNION ALL SELECT n + 1 FROM seq WHERE n < ' + score + ') ' +
            'INSERT OR IGNORE INTO qsos (n1mm_id, timestamp, contestname, call, points, is_mult) ' +
            "SELECT '" + PLACEHOLDER_PREFIX + "' || n, " + esc(at) + ', ' + esc(contest) + ", '', 0, 0 " +
            'FROM seq WHERE n <= ' + score + ';'
        );
    }
    statements.push(
        'DELETE FROM qsos WHERE ' + PLACEHOLDER_MATCH +
        ' AND CAST(substr(n1mm_id, ' + (PLACEHOLDER_PREFIX.length + 1) + ') AS INTEGER) > ' +
        'MAX(0, ' + score + ' - ' + REAL_COUNT + ');'
    );
    return statements.join('\n');
}

/** 坐标来源（降级链顺位）与精度：只有这两组值允许入库。 */
const COORD_SOURCES = ['qrz', 'spot', 'log', 'callbook', 'dxcc-center', 'grid'];
const COORD_ACCURACIES = ['exact', 'approximate'];

/**
 * 坐标回写。来源与精度可选：缺省时只更新经纬度，保持老调用方的语义不变；
 * 带上时前端就能区分「精确点」和「推出来的近似点」。
 */
function updateCoords(qso) {
    const id = String(qso.n1mmId).replace(/'/g, "''");
    let sql = 'UPDATE qsos SET lat=' + num(qso.lat) + ', lon=' + num(qso.lon);
    const source = COORD_SOURCES.includes(qso.coordSource) ? qso.coordSource : null;
    const accuracy = COORD_ACCURACIES.includes(qso.coordAccuracy) ? qso.coordAccuracy : null;
    if (source) sql += ', coord_source=' + esc(source);
    if (accuracy) sql += ', coord_accuracy=' + esc(accuracy);
    return sql + " WHERE n1mm_id='" + id + "';";
}

/**
 * 降级链 S3：本台已经确定的历史坐标。同一个呼号本次没坐标，但上一波段
 * 已经通过 QRZ/SPOT 定过位，就直接复用，不必再打外部接口。
 * 顺带把当时记录的来源与精度取回来：近似点复用后仍然是近似点。
 */
function historyCoords(call, excludeId) {
    const target = String(call || '').trim().toUpperCase();
    if (!target) return null;
    let sql = 'SELECT lat, lon, coord_source, coord_accuracy, timestamp FROM qsos' +
        " WHERE UPPER(call) = '" + target.replace(/'/g, "''") + "' AND " + REAL_ONLY +
        ' AND lat IS NOT NULL AND lon IS NOT NULL';
    if (excludeId !== null && excludeId !== undefined && String(excludeId) !== '') {
        sql += " AND n1mm_id <> '" + String(excludeId).replace(/'/g, "''") + "'";
    }
    return sql + ' ORDER BY id DESC LIMIT 1;';
}

/**
 * ADIF 导入去重：只取真实行的呼号/时间/波段签名。
 * 占位行没有明细，不参与去重，否则会把真实明细误判成重复。
 */
function signatureQuery() {
    return 'SELECT UPPER(call) AS call, timestamp, band FROM qsos WHERE ' + REAL_ONLY + ';';
}

/** 倍率矩阵读取：只取矩阵需要的列，按时间升序，窗口与分组在服务层判定。 */
function matrixQuery(rawLimit) {
    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 20000, 1), 50000);
    return 'SELECT timestamp, call, band, mode, contestname, countryprefix ' +
        'FROM qsos WHERE ' + REAL_ONLY + ' ORDER BY timestamp ASC LIMIT ' + limit + ';';
}

/** Count other QSOs already using this call, excluding the row being reviewed. */
function checkCall(call, excludeId) {
    const target = String(call || '').trim().toUpperCase().replace(/'/g, "''");
    if (!target) return null;
    let sql = "SELECT COUNT(*) AS n FROM qsos WHERE UPPER(call) = '" + target + "' AND " + REAL_ONLY;
    if (excludeId !== null && excludeId !== undefined && String(excludeId) !== '') {
        sql += " AND n1mm_id <> '" + String(excludeId).replace(/'/g, "''") + "'";
    }
    return sql + ';';
}

/**
 * 历史坐标一次性回填：把 qsos 里 lat 为空的行，用 spots 中该呼号最近一条
 * 有坐标的播报补上。QRZ 优先（已有坐标不参与），EXISTS 保证只更新确实能
 * 取到坐标的行，绝不把 lat 写成 NULL。SQLite 默认没启用 UPDATE ... LIMIT，
 * 批量上限只能走 id IN (SELECT ... LIMIT n)。
 */
function backfillCoords(rawLimit) {
    const limit = Math.min(Math.max(parseInt(rawLimit, 10) || 5000, 1), 50000);
    /* 经纬度必须成对，所以三处子查询用的是同一个「两列都非空」的条件。 */
    const usable = ' AND s.dx_lat IS NOT NULL AND s.dx_lon IS NOT NULL';
    return 'UPDATE qsos SET lat = (SELECT s.dx_lat FROM spots s WHERE s.spot_call = qsos.call' +
        usable + ' ORDER BY s.id DESC LIMIT 1),' +
        ' lon = (SELECT s.dx_lon FROM spots s WHERE s.spot_call = qsos.call' +
        usable + ' ORDER BY s.id DESC LIMIT 1),' +
        " coord_source = 'spot'," +
        /* 播报里的网格是 6 位就按精确点记，只有 4 位（约 100km 见方）算近似。 */
        " coord_accuracy = (SELECT CASE WHEN LENGTH(s.sender_grid) >= 6 THEN 'exact'" +
        " ELSE 'approximate' END FROM spots s WHERE s.spot_call = qsos.call" +
        usable + ' ORDER BY s.id DESC LIMIT 1)' +
        ' WHERE id IN (SELECT q.id FROM qsos q WHERE q.lat IS NULL AND q.' + REAL_ONLY +
        ' AND EXISTS (SELECT 1 FROM spots s WHERE s.spot_call = q.call' + usable + ')' +
        ' ORDER BY q.id DESC LIMIT ' + limit + ');';
}

function clear() {
    return 'DELETE FROM qsos;';
}

function purge(rawDays) {
    const days = parseInt(rawDays, 10);
    if (!Number.isFinite(days) || days <= 0) return null;
    return "DELETE FROM qsos WHERE datetime(timestamp) < datetime('now', '-" +
        Math.min(days, 3650) + " days');";
}

module.exports = {
    PLACEHOLDER_PREFIX,
    REAL_ONLY,
    COORD_SOURCES,
    COORD_ACCURACIES,
    isPlaceholderId,
    upsert,
    remove,
    query,
    countQuery,
    signatureQuery,
    syncPlaceholders,
    matrixQuery,
    updateCoords,
    historyCoords,
    backfillCoords,
    checkCall,
    clear,
    purge
};
