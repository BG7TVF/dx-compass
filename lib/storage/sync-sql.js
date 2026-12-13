'use strict';

/**
 * 日志平台同步的 SQL（本项目的约定：所有 SQL 文本只能出现在 lib/storage/*）。
 *
 * qso_sync 是「状态即队列」：一条 QSO 对每个平台一行，status 直接决定它是否
 * 还需要上传，所以不需要额外的 job 表或调度器。
 *   pending  等待上传（新 QSO、被改过的 QSO、等待重试）
 *   ok       平台已接受
 *   failed   暂时失败，按 next_retry_at 退避后重试
 *   blocked  认证被拒/配额熔断，整平台停用直到人工恢复（不再占重试队列）
 *   skipped  平台明确拒绝且永远不会接受（例如无效呼号），永久跳过
 *
 * sig 是行的指纹（呼号|时间|波段|模式|报告|交换）；上传成功后指纹变了就说明这条
 * 被编辑过，enqueue 阶段把它退回 pending 重推一次。用指纹而不是 qsos.updated_at，
 * 是因为 N1MM 会反复 upsert 同一行，时间戳无法区分「真改动」。
 */

const {esc} = require('./sql.js');

const SIG_EXPR = "IFNULL(q.call,'')||'|'||IFNULL(q.timestamp,'')||'|'||IFNULL(q.band,'')" +
    "||'|'||IFNULL(q.mode,'')||'|'||IFNULL(q.rst_snt,'')||'|'||IFNULL(q.rst_rcv,'')" +
    "||'|'||IFNULL(q.exchange,'')";

const CREATE = 'CREATE TABLE IF NOT EXISTS qso_sync(' +
    'qso_id INTEGER NOT NULL,' +
    'provider TEXT NOT NULL,' +
    "status TEXT NOT NULL DEFAULT 'pending'," +
    'attempts INTEGER NOT NULL DEFAULT 0,' +
    "error TEXT NOT NULL DEFAULT ''," +
    "next_retry_at TEXT NOT NULL DEFAULT ''," +
    "synced_at TEXT NOT NULL DEFAULT ''," +
    "sig TEXT NOT NULL DEFAULT ''," +
    "updated_at TEXT NOT NULL DEFAULT ''," +
    'PRIMARY KEY(qso_id, provider))';

const CREATE_INDEX = 'CREATE INDEX IF NOT EXISTS idx_qso_sync_due ' +
    'ON qso_sync(provider, status, next_retry_at)';

/** 与统计/明细查询一致：占位行没有通联明细，永远不能上传。 */
const REAL_QSO = "q.n1mm_id IS NULL OR q.n1mm_id NOT LIKE '__PLACEHOLDER__|%'";

const QSO_COLUMNS = 'q.id AS id, q.n1mm_id AS n1mm_id, q.timestamp AS timestamp, q.call AS call, ' +
    'q.mycall AS mycall, q.operator AS operator, q.band AS band, q.freq_khz AS freq_khz, q.mode AS mode, ' +
    'q.rst_snt AS rst_snt, q.rst_rcv AS rst_rcv, q.exchange AS exchange, q.gridsquare AS gridsquare, ' +
    'q.countryprefix AS countryprefix, q.continent AS continent, q.zone AS zone, q.points AS points, ' +
    'q.is_mult AS is_mult, q.is_run AS is_run, q.is_busted AS is_busted, q.contestname AS contestname, ' +
    'q.radionr AS radionr, q.stationname AS stationname, q.lat AS lat, q.lon AS lon';

const STATUSES = ['pending', 'ok', 'failed', 'blocked', 'skipped'];

function ident(provider) {
    return /^[a-z][a-z0-9_-]{1,24}$/.test(String(provider || '')) ? String(provider) : '';
}

/** 单条 QSO 的入队条件（占位行、缺呼号、时间下限、busted/阶段过滤）。 */
function filterClause(target) {
    const parts = [REAL_QSO, "q.call IS NOT NULL AND q.call <> ''"];
    if (!target || target.skipBusted !== false) parts.push('IFNULL(q.is_busted,0)=0');
    if (target && target.phase === 'run') parts.push('IFNULL(q.is_run,1)=1');
    if (target && target.phase === 'mult') parts.push('IFNULL(q.is_run,0)=0');
    if (target && target.from) parts.push("IFNULL(q.timestamp,'') >= " + esc(target.from));
    return parts.join(' AND ');
}

/**
 * 只建表（幂等）。同步整体关掉时 tick 不会入队，但设置页照样要读 qso_sync 的统计；
 * 表不存在会让 sqlite 节点报错、HTTP 请求挂住，所以这一步得能单独跑。
 */
function ensureSql() {
    return [CREATE, CREATE_INDEX].join(';\n') + ';';
}

/**
 * 一次 tick 的准备批次：建表 + 清理孤儿 + 为每个平台补待推行 + 退回被改过的行。
 * @param {Array<{provider:string,target:object}>} targets
 */
function enqueueSql(targets, nowIso) {
    const out = [CREATE, CREATE_INDEX];
    const now = esc(nowIso);
    out.push('DELETE FROM qso_sync WHERE qso_id NOT IN (SELECT id FROM qsos)');
    for (const item of targets || []) {
        const p = ident(item && item.provider);
        if (!p) continue;
        out.push('INSERT OR IGNORE INTO qso_sync' +
            '(qso_id, provider, status, attempts, error, next_retry_at, synced_at, sig, updated_at) ' +
            'SELECT q.id, ' + esc(p) + ", 'pending', 0, '', '', '', " + SIG_EXPR + ', ' + now + ' ' +
            'FROM qsos q WHERE ' + filterClause(item.target) +
            ' AND NOT EXISTS (SELECT 1 FROM qso_sync s WHERE s.qso_id = q.id AND s.provider = ' + esc(p) + ')');
        /* 指纹变了 = 这条被编辑过（或交换/报告被 N1MM 修正）→ 退回 pending。 */
        out.push('UPDATE qso_sync SET status = \'pending\', attempts = 0, error = \'\', ' +
            "next_retry_at = '', updated_at = " + now + ', ' +
            'sig = (SELECT ' + SIG_EXPR + ' FROM qsos q WHERE q.id = qso_sync.qso_id) ' +
            'WHERE provider = ' + esc(p) + " AND status IN ('ok','skipped') AND NOT EXISTS (" +
            'SELECT 1 FROM qsos q WHERE q.id = qso_sync.qso_id AND ' + SIG_EXPR + ' = qso_sync.sig)');
    }
    return out.join(';\n') + ';';
}

/** 取某平台本轮要推的 QSO（pending + 已到重试时间的 failed）。 */
function pendingSql(provider, target, limit, nowIso) {
    const p = ident(provider);
    if (!p) return '';
    const n = Math.max(1, Math.min(5000, parseInt(limit, 10) || 100));
    const busted = !target || target.skipBusted !== false ? ' AND IFNULL(q.is_busted,0)=0' : '';
    return 'SELECT ' + QSO_COLUMNS + ', s.attempts AS attempts, s.synced_at AS synced_at ' +
        'FROM qsos q JOIN qso_sync s ON s.qso_id = q.id ' +
        'WHERE s.provider = ' + esc(p) + " AND s.status IN ('pending','failed')" + busted +
        ' AND (s.status = \'pending\' OR IFNULL(s.next_retry_at,\'\') = \'\' OR s.next_retry_at <= ' +
        esc(nowIso) + ') ' +
        'ORDER BY q.timestamp ASC, q.id ASC LIMIT ' + n;
}

/**
 * 回写上传结果（一条多值语句，避免逐条往返）。
 * @param {Array<object>} rows lib/sync 的 dispatch 结果
 */
function commitSql(rows, nowIso) {
    const tuples = [];
    for (const r of rows || []) {
        const p = ident(r && r.provider);
        const id = Number(r && r.id);
        if (!p || !Number.isFinite(id)) continue;
        const status = STATUSES.includes(r.status) ? r.status : 'failed';
        const attempts = Math.max(0, Math.min(9999, parseInt(r.attempts, 10) || 0));
        tuples.push('(' + Math.round(id) + ', ' + esc(p) + ', ' + esc(status) + ', ' + attempts + ', ' +
            esc(String(r.error || '').slice(0, 300)) + ', ' + esc(r.nextRetryAt || '') + ', ' +
            esc(r.syncedAt || '') + ', ' + esc(String(r.sig || '').slice(0, 400)) + ', ' + esc(nowIso) + ')');
    }
    if (!tuples.length) return '';
    return 'INSERT OR REPLACE INTO qso_sync' +
        '(qso_id, provider, status, attempts, error, next_retry_at, synced_at, sig, updated_at) VALUES ' +
        tuples.join(', ');
}

/** 平台计数与最近错误（GET /api/sync/status 用）。 */
function summarySql() {
    return 'SELECT provider, ' +
        "SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending, " +
        "SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) AS ok, " +
        "SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed, " +
        "SUM(CASE WHEN status='blocked' THEN 1 ELSE 0 END) AS blocked, " +
        "SUM(CASE WHEN status='skipped' THEN 1 ELSE 0 END) AS skipped, " +
        "MAX(CASE WHEN status='ok' THEN synced_at ELSE '' END) AS last_ok, " +
        "MAX(CASE WHEN status IN ('failed','blocked') THEN updated_at ELSE '' END) AS last_fail_at, " +
        "MAX(CASE WHEN status IN ('failed','blocked') THEN error ELSE '' END) AS last_error " +
        'FROM qso_sync GROUP BY provider';
}

/** 手动重推：把 failed/blocked 退回 pending 并清零退避。 */
function retrySql(provider, nowIso, includeSkipped) {
    const p = ident(provider);
    if (!p) return '';
    const statuses = includeSkipped ? "('failed','blocked','skipped')" : "('failed','blocked')";
    return 'UPDATE qso_sync SET status = \'pending\', attempts = 0, error = \'\', ' +
        "next_retry_at = '', updated_at = " + esc(nowIso) + ' ' +
        'WHERE provider = ' + esc(p) + ' AND status IN ' + statuses;
}

/** 单条重推（日志页/详情用）。 */
function retryOneSql(provider, qsoId, nowIso) {
    const p = ident(provider);
    const id = Number(qsoId);
    if (!p || !Number.isFinite(id)) return '';
    return 'UPDATE qso_sync SET status = \'pending\', attempts = 0, error = \'\', ' +
        "next_retry_at = '', updated_at = " + esc(nowIso) + ' ' +
        'WHERE provider = ' + esc(p) + ' AND qso_id = ' + Math.round(id);
}

/**
 * 「标记已上传」：手工把某平台的待推行结算为 ok（LoTW 这类只导出的平台用）。
 * 必须同时刷新 sig，否则下一轮 enqueue 会因为指纹对不上而把这些行退回 pending。
 */
function markUploadedSql(provider, nowIso, includeSkipped) {
    const p = ident(provider);
    if (!p) return '';
    const statuses = includeSkipped
        ? "('pending','failed','blocked','skipped')"
        : "('pending','failed','blocked')";
    const now = esc(nowIso);
    return 'UPDATE qso_sync SET status = \'ok\', attempts = 0, error = \'\', next_retry_at = \'\', ' +
        'synced_at = ' + now + ', updated_at = ' + now + ', ' +
        'sig = (SELECT ' + SIG_EXPR + ' FROM qsos q WHERE q.id = qso_sync.qso_id) ' +
        'WHERE provider = ' + esc(p) + ' AND status IN ' + statuses;
}

/** 清空某平台的状态（重新全量上传前的准备）。 */
function resetProviderSql(provider) {
    const p = ident(provider);
    if (!p) return '';
    return 'DELETE FROM qso_sync WHERE provider = ' + esc(p);
}

/** ADIF 导出：与 pendingSql 共用列清单，序列化器只需认一种行结构。 */
function exportSql(extraWhere, limit) {
    const n = Math.max(1, Math.min(50000, parseInt(limit, 10) || 5000));
    const where = [REAL_QSO, "q.call IS NOT NULL AND q.call <> ''"];
    if (extraWhere) where.push('(' + extraWhere + ')');
    return 'SELECT ' + QSO_COLUMNS + ", '' AS synced_at " +
        'FROM qsos q WHERE ' + where.join(' AND ') + ' ORDER BY q.timestamp ASC, q.id ASC LIMIT ' + n;
}

/** 导出对话框的时间下限 / busted 过滤。 */
function exportFilter(target) {
    const parts = [];
    if (!target || target.skipBusted !== false) parts.push('IFNULL(q.is_busted,0)=0');
    if (target && target.from) parts.push("IFNULL(q.timestamp,'') >= " + esc(target.from));
    return parts.join(' AND ');
}

/** 「该平台还没上传成功」的相关子查询，供导出 pending 用。 */
function pendingClause(provider) {
    const p = ident(provider);
    if (!p) return '';
    return 'EXISTS (SELECT 1 FROM qso_sync s WHERE s.qso_id = q.id AND s.provider = ' + esc(p) +
        " AND s.status IN ('pending','failed','blocked'))";
}

module.exports = {
    SIG_EXPR,
    CREATE,
    CREATE_INDEX,
    STATUSES,
    ident,
    ensureSql,
    filterClause,
    pendingClause,
    enqueueSql,
    pendingSql,
    commitSql,
    summarySql,
    retrySql,
    retryOneSql,
    markUploadedSql,
    resetProviderSql,
    exportSql,
    exportFilter
};
