'use strict';

/**
 * 黑匣子留痕层：把所有“每一次变化”落成可回溯的历史表。
 *
 * 设计原则（对齐思维导图改造要求）：
 *   1. 细颗粒度——像天线旋转器方位角一样，凡是页面会显示、规则会消费、
 *      事后分析会问“当时是什么”的值，都在变化瞬间记一行，而不是只留快照；
 *   2. 滚动保留——除 contest_rules（系统自动更新、重置不清）外，
 *      全部表按 retentionHistoryDays（默认 14 天）滚动清理；
 *   3. 只做加法——不动既有表，旧快照表继续服务现有页面与接口，
 *      本模块的表是纯增量，回滚代码即回滚数据面；
 *   4. 幂等——建表 CREATE IF NOT EXISTS，基线补写用 WHERE NOT EXISTS，
 *      重复启动不会产生重复历史行。
 *
 * 写入方一律通过本模块拼 SQL，交给 Node-RED sqlite 节点执行（batch 模式）。
 */

const {esc, num} = require('./sql.js');

/* ------------------------------------------------------------------ 建表 */

/** N1MM 原始报文：RadioInfo / Contact / Score 每条 UDP 或 HTTP 报文原文。 */
const CREATE_N1MM_PACKETS = `CREATE TABLE IF NOT EXISTS n1mm_packets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT,
    source_ip TEXT,
    raw TEXT,
    parsed TEXT
);`;

/** 电台状态历史：任一受跟踪字段变化才写一行，changes 记录本批变了哪些。 */
const CREATE_RADIO_HISTORY = `CREATE TABLE IF NOT EXISTS radio_state_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    seat TEXT NOT NULL,
    radio_nr TEXT,
    instance TEXT,
    freq_khz REAL,
    tx_freq_khz REAL,
    mode TEXT,
    is_running INTEGER NOT NULL DEFAULT 0,
    is_transmitting INTEGER NOT NULL DEFAULT 0,
    is_split INTEGER NOT NULL DEFAULT 0,
    op_call TEXT,
    radio_name TEXT,
    station_name TEXT,
    changes TEXT
);`;

/** OP 事件：online / offline / change，含上线离线时刻（思维导图 6.10）。 */
const CREATE_OPERATOR_EVENTS = `CREATE TABLE IF NOT EXISTS operator_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    seat TEXT NOT NULL,
    event TEXT NOT NULL,
    operator TEXT,
    prev_operator TEXT,
    detail TEXT
);`;

/** 分数历史：qsos/mults/points/score 任一变化写一行。 */
const CREATE_SCORE_HISTORY = `CREATE TABLE IF NOT EXISTS score_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    contest TEXT,
    qsos INTEGER NOT NULL DEFAULT 0,
    mults INTEGER,
    points INTEGER,
    score REAL
);`;

/** 空间天气指标历史：哪个指标在什么时间从多少变到多少（思维导图第 2 条）。 */
const CREATE_PROP_METRIC_HISTORY = `CREATE TABLE IF NOT EXISTS prop_metric_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    source TEXT NOT NULL,
    region TEXT NOT NULL DEFAULT '',
    metric TEXT NOT NULL,
    value REAL,
    value_text TEXT,
    prev_value REAL,
    prev_value_text TEXT,
    unit TEXT
);`;

/** 外部数据源完整 payload 原文（NOAA/HamQSL/USGS/规则源等），解析结果另表存。 */
const CREATE_RAW_PAYLOADS = `CREATE TABLE IF NOT EXISTS raw_payloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    source TEXT NOT NULL,
    url TEXT,
    kind TEXT,
    status INTEGER,
    bytes INTEGER,
    hash TEXT,
    payload TEXT
);`;

/** 按区域的 MUF / 校正系数派生结果历史。 */
const CREATE_REGION_CORRECTIONS = `CREATE TABLE IF NOT EXISTS region_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    region TEXT NOT NULL,
    band TEXT NOT NULL,
    muf REAL,
    correction REAL,
    source TEXT,
    detail TEXT
);`;

/** Super Check Partial 批次：每次刷新（或哈希变化）一批。 */
const CREATE_SCP_BATCHES = `CREATE TABLE IF NOT EXISTS scp_batches (
    batch_ts TEXT PRIMARY KEY,
    ts TEXT NOT NULL,
    source TEXT,
    release TEXT,
    entries INTEGER NOT NULL DEFAULT 0,
    hash TEXT,
    bytes INTEGER
);`;

const CREATE_SCP_ENTRIES = `CREATE TABLE IF NOT EXISTS scp_entries (
    batch_ts TEXT NOT NULL,
    call TEXT NOT NULL,
    band TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (batch_ts, call, band)
);`;

/** 呼号位置历史：QRZ/自报网格变化才写，支撑“当时它在哪”的分析。 */
const CREATE_CALLSIGN_POSITIONS = `CREATE TABLE IF NOT EXISTS callsign_positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    call TEXT NOT NULL,
    lat REAL,
    lon REAL,
    grid TEXT,
    source TEXT
);`;

/** 竞赛规则：系统自动更新，恢复出厂不清除（思维导图 6.8）。 */
const CREATE_CONTEST_RULES = `CREATE TABLE IF NOT EXISTS contest_rules (
    contest TEXT PRIMARY KEY,
    updated_ts TEXT NOT NULL,
    source TEXT,
    rules_json TEXT NOT NULL
);`;

/** 设备遥测：旋转器方位/仰角、功放状态等逐指标行——变化即写。 */
const CREATE_DEVICE_TELEMETRY = `CREATE TABLE IF NOT EXISTS device_telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_type TEXT,
    metric TEXT NOT NULL,
    value REAL,
    value_text TEXT,
    unit TEXT,
    source TEXT
);`;

/** 告警命中历史：每一次命中（含被节流前的候选）都落库（思维导图 6.7）。 */
const CREATE_ALERT_HITS = `CREATE TABLE IF NOT EXISTS alert_hits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    rule_id TEXT,
    rule_name TEXT,
    kind TEXT,
    spot_id INTEGER,
    spot_call TEXT,
    de TEXT,
    band TEXT,
    mode TEXT,
    freq REAL,
    source TEXT,
    notified INTEGER NOT NULL DEFAULT 0,
    detail TEXT
);`;

/** 建议引擎输出历史：每次给出的建议与理由（思维导图 6.7）。 */
const CREATE_ADVICE_EVENTS = `CREATE TABLE IF NOT EXISTS advice_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    seat TEXT,
    kind TEXT,
    action TEXT,
    reason TEXT,
    payload TEXT
);`;

/** 系统事件黑匣子：思维导图没列出但值得留痕的一切（错误呼号、过滤拒绝、
 *  席位识别变更、TX 源变化、录制启停、设置变更、错误/磁盘告警、重置执行本身…）。 */
const CREATE_SYSTEM_EVENTS = `CREATE TABLE IF NOT EXISTS system_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    source TEXT,
    subject TEXT,
    detail TEXT
);`;

/** 滚动保留的表（contest_rules 不在其中：保留且不清）。 */
const ROLLING_TABLES = [
    'n1mm_packets', 'radio_state_history', 'operator_events', 'score_history',
    'prop_metric_history', 'raw_payloads', 'region_corrections',
    'scp_batches', 'scp_entries', 'callsign_positions', 'device_telemetry',
    'alert_hits', 'advice_events', 'system_events'
];

const CREATE_TABLES = [
    CREATE_N1MM_PACKETS, CREATE_RADIO_HISTORY, CREATE_OPERATOR_EVENTS,
    CREATE_SCORE_HISTORY, CREATE_PROP_METRIC_HISTORY, CREATE_RAW_PAYLOADS,
    CREATE_REGION_CORRECTIONS, CREATE_SCP_BATCHES, CREATE_SCP_ENTRIES,
    CREATE_CALLSIGN_POSITIONS, CREATE_CONTEST_RULES, CREATE_DEVICE_TELEMETRY,
    CREATE_ALERT_HITS, CREATE_ADVICE_EVENTS, CREATE_SYSTEM_EVENTS
];

const CREATE_INDEXES = [
    'CREATE INDEX IF NOT EXISTS idx_n1mm_packets_ts ON n1mm_packets(ts);',
    'CREATE INDEX IF NOT EXISTS idx_n1mm_packets_kind ON n1mm_packets(kind, ts);',
    'CREATE INDEX IF NOT EXISTS idx_radio_hist_seat_ts ON radio_state_history(seat, ts);',
    'CREATE INDEX IF NOT EXISTS idx_radio_hist_ts ON radio_state_history(ts);',
    'CREATE INDEX IF NOT EXISTS idx_operator_events_ts ON operator_events(ts);',
    'CREATE INDEX IF NOT EXISTS idx_operator_events_op ON operator_events(operator, ts);',
    'CREATE INDEX IF NOT EXISTS idx_score_hist_ts ON score_history(ts);',
    'CREATE INDEX IF NOT EXISTS idx_prop_hist_key ON prop_metric_history(source, region, metric, ts);',
    'CREATE INDEX IF NOT EXISTS idx_raw_payloads_key ON raw_payloads(source, ts);',
    'CREATE INDEX IF NOT EXISTS idx_region_corr_key ON region_corrections(region, band, ts);',
    'CREATE INDEX IF NOT EXISTS idx_scp_batches_ts ON scp_batches(ts);',
    'CREATE INDEX IF NOT EXISTS idx_positions_call_ts ON callsign_positions(call, ts);',
    'CREATE INDEX IF NOT EXISTS idx_telemetry_key ON device_telemetry(device_id, metric, ts);',
    'CREATE INDEX IF NOT EXISTS idx_alert_hits_ts ON alert_hits(ts);',
    'CREATE INDEX IF NOT EXISTS idx_advice_ts ON advice_events(ts);',
    'CREATE INDEX IF NOT EXISTS idx_system_events_key ON system_events(kind, ts);'
];

function create() {
    return CREATE_TABLES.slice().concat(CREATE_INDEXES);
}

/* ------------------------------------------------------------------ 小工具 */

function nowIso() {
    return new Date().toISOString();
}

function stamp(ts) {
    return esc(ts || nowIso());
}

function boolInt(v) {
    return v ? 1 : 0;
}

function jsonText(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch (e) {
        return String(value);
    }
}

/** 数值归一：NaN/Infinity 视为缺失，其余转数字。 */
function toNum(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** 变化比较用的规范化值：数字按数值、其余按去空白字符串、布尔按 0/1。 */
function comparable(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const s = String(value).trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) && /^-?\d+(\.\d+)?$/.test(s) ? n : s;
}

/* ---------------------------------------------------------- N1MM 原始报文 */

/**
 * 每条 N1MM 报文原文入库。parsed 传解析后的对象摘要，
 * 便于不重放 XML 就能做“哪个时段谁在发射”这类分析。
 */
function packetInsert(row) {
    const r = row || {};
    if (!r.raw && !r.kind) return null;
    return 'INSERT INTO n1mm_packets (ts, kind, channel, source_ip, raw, parsed) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.kind || 'unknown') + ', ' + esc(r.channel) + ', ' +
        esc(r.ip || r.sourceIp) + ', ' + esc(r.raw) + ', ' + esc(jsonText(r.parsed)) + ');';
}

/* ------------------------------------------------------------ 电台状态历史 */

/** RadioInfo 里要跟踪变化的字段：库列名 → saveRadio 对象属性名。 */
const RADIO_FIELDS = [
    ['freq_khz', 'freqKhz'], ['tx_freq_khz', 'txFreqKhz'], ['mode', 'mode'],
    ['is_running', 'isRunning'], ['is_transmitting', 'isTransmitting'],
    ['is_split', 'isSplit'], ['op_call', 'opCall'], ['radio_name', 'radioName'],
    ['station_name', 'stationName'], ['instance', 'instance']
];

/**
 * 纯函数：比较前值与本次 RadioInfo，返回变化的库列名数组；
 * prev 为空（首见席位）返回 ['initial']；完全没变返回 []。
 */
function radioChanges(prev, next) {
    if (!prev || !next) return prev ? [] : ['initial'];
    const changed = [];
    for (const [column, key] of RADIO_FIELDS) {
        const a = comparable(key === 'is_running' || key === 'is_transmitting' || key === 'is_split'
            ? boolInt(prev[key]) : prev[key]);
        const b = comparable(key === 'is_running' || key === 'is_transmitting' || key === 'is_split'
            ? boolInt(next[key]) : next[key]);
        if (a !== b) changed.push(column);
    }
    return changed;
}

/** 写一行电台历史；changes 为 radioChanges() 的结果（数组或 JSON 串）。 */
function radioHistoryInsert(radio, changes) {
    const r = radio || {};
    if (!r.seat) return null;
    const list = Array.isArray(changes) ? changes : (changes ? [String(changes)] : []);
    return 'INSERT INTO radio_state_history (ts, seat, radio_nr, instance, freq_khz, tx_freq_khz, ' +
        'mode, is_running, is_transmitting, is_split, op_call, radio_name, station_name, changes) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.seat) + ', ' + esc(r.radioNr) + ', ' + esc(r.instance) + ', ' +
        num(toNum(r.freqKhz)) + ', ' + num(toNum(r.txFreqKhz)) + ', ' + esc(r.mode) + ', ' +
        boolInt(r.isRunning) + ', ' + boolInt(r.isTransmitting) + ', ' + boolInt(r.isSplit) + ', ' +
        esc(r.opCall) + ', ' + esc(r.radioName) + ', ' + esc(r.stationName) + ', ' +
        esc(JSON.stringify(list)) + ');';
}

/* --------------------------------------------------------------- OP 事件 */

function operatorEventInsert(row) {
    const r = row || {};
    if (!r.seat || !r.event) return null;
    return 'INSERT INTO operator_events (ts, seat, event, operator, prev_operator, detail) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.seat) + ', ' + esc(r.event) + ', ' + esc(r.operator) + ', ' +
        esc(r.prevOperator || r.prev_operator) + ', ' + esc(jsonText(r.detail)) + ');';
}

/* --------------------------------------------------------------- 分数历史 */

const SCORE_FIELDS = ['qsos', 'mults', 'points', 'score'];

function scoreChanges(prev, next) {
    if (!prev || !next) return prev ? [] : ['initial'];
    return SCORE_FIELDS.filter(field => comparable(prev[field]) !== comparable(next[field]));
}

function scoreHistoryInsert(score) {
    const s = score || {};
    return 'INSERT INTO score_history (ts, contest, qsos, mults, points, score) VALUES (' +
        stamp(s.ts) + ', ' + esc(s.contest) + ', ' + (parseInt(s.qsos, 10) || 0) + ', ' +
        num(toNum(s.mults)) + ', ' + num(toNum(s.points)) + ', ' + num(toNum(s.score)) + ');';
}

/* ------------------------------------------------------- 空间天气指标历史 */

/**
 * 把一次传播快照摊平成 key → 值 的 map：
 * key 为 `source|region|metric`。递归下降（≤4 层）：对象继续展开；
 * 数组只取最后一个元素（序列的“当前值”），过长的数组直接跳过防刷屏；
 * 叶子记录 {value, valueText, unit}，{value/text/unit} 形态的对象按叶子处理。
 */
const PROP_SKIP_KEYS = ['geo', 'rawAudit', 'fetched', 'errors', 'forecast'];

function isLeafObject(cell) {
    return !!(cell && typeof cell === 'object' && !Array.isArray(cell) &&
        (cell.value !== undefined || cell.text !== undefined || cell.v !== undefined));
}

function propFlatten(source, snapshot) {
    const flat = {};
    const walk = (node, path) => {
        if (node === null || node === undefined) return;
        if (Array.isArray(node)) {
            if (node.length > 200 || !node.length) return;
            walk(node[node.length - 1], path);
            return;
        }
        if (typeof node === 'object') {
            if (isLeafObject(node)) {
                const key = [source].concat(path).join('|');
                flat[key] = {
                    value: toNum(node.value !== undefined ? node.value : node.v),
                    valueText: node.text !== undefined && node.text !== null ? String(node.text) : null,
                    unit: node.unit || null
                };
                return;
            }
            if (path.length >= 4) return;
            for (const [key, child] of Object.entries(node)) {
                if (PROP_SKIP_KEYS.includes(key)) continue;
                walk(child, path.concat(key));
            }
            return;
        }
        if (typeof node === 'number' || typeof node === 'string' || typeof node === 'boolean') {
            const key = [source].concat(path.slice(0, -1).concat(path[path.length - 1])).join('|');
            flat[key] = {value: toNum(node), valueText: String(node), unit: null};
        }
    };
    walk(snapshot, []);
    return flat;
}

/**
 * 纯函数：对比上一次的扁平 map，返回变动指标行（新增或值变化）。
 * 值没变的指标不写行，满足“能看出哪个指标在什么时间从多少变到多少”。
 */
function propDiff(prevFlat, nextFlat, ts) {
    const stampValue = ts || (nextFlat && nextFlat.__ts) || nowIso();
    const rows = [];
    for (const [key, cell] of Object.entries(nextFlat)) {
        if (key === '__ts') continue;
        const prev = prevFlat ? prevFlat[key] : undefined;
        if (prev && comparable(prev.value) === comparable(cell.value) &&
            (prev.valueText || null) === (cell.valueText || null)) continue;
        const parts = key.split('|');
        rows.push({
            ts: stampValue, source: parts[0], region: parts[1] || '',
            metric: parts.slice(2).join('.'),
            value: cell.value, valueText: cell.valueText, unit: cell.unit,
            prevValue: prev ? prev.value : null, prevValueText: prev ? prev.valueText : null
        });
    }
    return rows;
}

function propMetricInsert(row) {
    const r = row || {};
    return 'INSERT INTO prop_metric_history (ts, source, region, metric, value, value_text, ' +
        'prev_value, prev_value_text, unit) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.source) + ', ' + esc(r.region || '') + ', ' + esc(r.metric) + ', ' +
        num(toNum(r.value)) + ', ' + esc(r.valueText) + ', ' + num(toNum(r.prevValue)) + ', ' +
        esc(r.prevValueText) + ', ' + esc(r.unit) + ');';
}

/* ------------------------------------------------------ 原始 payload 入库 */

function rawPayloadInsert(row) {
    const r = row || {};
    if (!r.source) return null;
    return 'INSERT INTO raw_payloads (ts, source, url, kind, status, bytes, hash, payload) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.source) + ', ' + esc(r.url) + ', ' + esc(r.kind) + ', ' +
        num(toNum(r.status)) + ', ' + num(toNum(r.bytes)) + ', ' + esc(r.hash) + ', ' +
        esc(r.payload) + ');';
}

/* ------------------------------------------------------ 区域校正派生结果 */

function regionCorrectionInsert(row) {
    const r = row || {};
    return 'INSERT INTO region_corrections (ts, region, band, muf, correction, source, detail) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.region) + ', ' + esc(r.band) + ', ' + num(toNum(r.muf)) + ', ' +
        num(toNum(r.correction)) + ', ' + esc(r.source) + ', ' + esc(jsonText(r.detail)) + ');';
}

/* ------------------------------------------------------- SCP 批次与明细 */

/** scp_entries 多行 INSERT 的分块大小：一条语句 ~500 行，避免超长 SQL。 */
const SCP_CHUNK = 500;

/**
 * 一次 SCP 刷新的批次行 + 明细分块多行 INSERT。
 * entries: [{call, band, count}]。batch.hash 相同（内容未变）时调用方应跳过。
 */
function scpInserts(batch, entries) {
    const b = batch || {};
    const ts = b.ts || b.batch_ts || nowIso();
    const out = ['INSERT OR REPLACE INTO scp_batches (batch_ts, ts, source, release, entries, hash, bytes) VALUES (' +
        esc(ts) + ', ' + esc(ts) + ', ' + esc(b.source) + ', ' + esc(b.release) + ', ' +
        (parseInt(b.entries, 10) || (Array.isArray(entries) ? entries.length : 0)) + ', ' +
        esc(b.hash) + ', ' + num(toNum(b.bytes)) + ');'];
    const list = Array.isArray(entries) ? entries : [];
    for (let i = 0; i < list.length; i += SCP_CHUNK) {
        const rows = list.slice(i, i + SCP_CHUNK)
            .map(e => '(' + esc(ts) + ', ' + esc(String(e.call || '').toUpperCase()) +
                ', ' + esc(e.band || '') + ', ' + (parseInt(e.count, 10) || 0) + ')')
            .join(', ');
        if (rows) out.push('INSERT OR IGNORE INTO scp_entries (batch_ts, call, band, count) VALUES ' + rows + ';');
    }
    return out;
}

/* --------------------------------------------------------- 呼号位置历史 */

function positionInsert(row) {
    const r = row || {};
    if (!r.call) return null;
    return 'INSERT INTO callsign_positions (ts, call, lat, lon, grid, source) VALUES (' +
        stamp(r.ts) + ', ' + esc(String(r.call).toUpperCase()) + ', ' + num(toNum(r.lat)) + ', ' +
        num(toNum(r.lon)) + ', ' + esc(r.grid) + ', ' + esc(r.source) + ');';
}

/* ------------------------------------------------------------- 竞赛规则 */

/** upsert：同一个竞赛只留最新规则集，updated_ts 供页面显示“规则何时更新”。 */
function rulesUpsert(row) {
    const r = row || {};
    if (!r.contest || !r.rules) return null;
    const ts = stamp(r.ts);
    return 'INSERT OR REPLACE INTO contest_rules (contest, updated_ts, source, rules_json) VALUES (' +
        esc(r.contest) + ', ' + ts + ', ' + esc(r.source) + ', ' + esc(jsonText(r.rules)) + ');';
}

/** 启动回填：把已存规则读回内存。 */
function rulesQuery() {
    return 'SELECT contest, updated_ts, source, rules_json FROM contest_rules;';
}

/* ------------------------------------------------------------- 设备遥测 */

/**
 * 纯函数：对比某设备上一轮遥测值，返回变动的指标行。
 * prev/next 都是 metric → {value, valueText, unit} 或直接值。
 * includeUnchanged 用于心跳兜底（60 秒强制写一行全量）。
 */
function telemetryDiff(deviceId, deviceType, prev, next, ts, source, includeUnchanged) {
    const rows = [];
    const stampValue = ts || nowIso();
    for (const [metric, raw] of Object.entries(next || {})) {
        const cell = raw && typeof raw === 'object' && !Array.isArray(raw)
            ? raw : {value: raw};
        const prevCell = prev ? prev[metric] : undefined;
        const prevVal = prevCell && typeof prevCell === 'object' ? prevCell.value : prevCell;
        if (!includeUnchanged && comparable(prevVal) === comparable(cell.value)) continue;
        rows.push({
            ts: stampValue, deviceId, deviceType, metric,
            value: toNum(cell.value), valueText: cell.text !== undefined ? String(cell.text)
                : (cell.valueText !== undefined ? String(cell.valueText) : null),
            unit: cell.unit || null, source: source || 'report'
        });
    }
    return rows;
}

function telemetryInsert(row) {
    const r = row || {};
    if (!r.deviceId || !r.metric) return null;
    return 'INSERT INTO device_telemetry (ts, device_id, device_type, metric, value, value_text, unit, source) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.deviceId) + ', ' + esc(r.deviceType) + ', ' + esc(r.metric) + ', ' +
        num(toNum(r.value)) + ', ' + esc(r.valueText) + ', ' + esc(r.unit) + ', ' + esc(r.source) + ');';
}

/* ------------------------------------------------------------- 告警命中 */

function alertHitInsert(row) {
    const r = row || {};
    return 'INSERT INTO alert_hits (ts, rule_id, rule_name, kind, spot_id, spot_call, de, band, ' +
        'mode, freq, source, notified, detail) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.ruleId) + ', ' + esc(r.ruleName) + ', ' + esc(r.kind) + ', ' +
        num(toNum(r.spotId)) + ', ' + esc(r.call || r.spotCall) + ', ' + esc(r.de) + ', ' +
        esc(r.band) + ', ' + esc(r.mode) + ', ' + num(toNum(r.freq)) + ', ' + esc(r.source) + ', ' +
        boolInt(r.notified) + ', ' + esc(jsonText(r.detail)) + ');';
}

/* ----------------------------------------------------------- 建议引擎输出 */

function adviceEventInsert(row) {
    const r = row || {};
    return 'INSERT INTO advice_events (ts, seat, kind, action, reason, payload) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.seat) + ', ' + esc(r.kind) + ', ' + esc(r.action) + ', ' +
        esc(r.reason) + ', ' + esc(jsonText(r.payload)) + ');';
}

/* ------------------------------------------------------- 系统事件黑匣子 */

/**
 * kind 约定（持续扩充，都走这一张表）：
 *   callsign-suspect  疑似错误呼号（SCP 不匹配 / 格式异常）
 *   spot-rejected     spot 被过滤、去重或规则拒绝
 *   seat-change       席位识别变更（seatHistory）
 *   tx-source         TX 源出现 / 超时消失
 *   recording         录制启停
 *   settings-change   设置项变更
 *   error             运行错误（catch 链汇总）
 *   disk              磁盘/容量告警
 *   reset             恢复出厂执行本身
 *   schema            迁移与自检
 *   sync-upload     QSO 推送到外部日志平台的结果（一批一行：谁传了、成没成、错在哪）
 *   sync-action     手动操作同步队列（重推 / 标记已上传 / 重置 / 解除熔断）
 */
function systemEventInsert(row) {
    const r = row || {};
    if (!r.kind) return null;
    return 'INSERT INTO system_events (ts, kind, severity, source, subject, detail) VALUES (' +
        stamp(r.ts) + ', ' + esc(r.kind) + ', ' + esc(r.severity || 'info') + ', ' +
        esc(r.source) + ', ' + esc(r.subject) + ', ' + esc(jsonText(r.detail)) + ');';
}

/* --------------------------------------------------------- 滚动与重置 */

function cutoffIso(days, nowIsoValue) {
    const n = parseInt(days, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    const base = nowIsoValue ? Date.parse(nowIsoValue) : Date.now();
    return new Date((Number.isFinite(base) ? base : Date.now()) - n * 86400000).toISOString();
}

/** 保留 N 天；0/非法 → 不清理。contest_rules 永不清理。 */
function purge(days, nowIsoValue) {
    const cutoff = cutoffIso(days, nowIsoValue);
    if (!cutoff) return [];
    const cut = esc(cutoff);
    return ROLLING_TABLES.filter(table => table !== 'scp_entries')
        .map(table => 'DELETE FROM ' + table + ' WHERE ts < ' + cut + ';')
        .concat(['DELETE FROM scp_entries WHERE batch_ts < ' + cut + ';']);
}

/**
 * 恢复出厂：清空全部滚动历史（contest_rules 保留——竞赛规则由系统自动更新）。
 * 幂等：DELETE 可重复执行。
 */
function clearAll() {
    return ROLLING_TABLES.filter(table => table !== 'scp_entries')
        .map(table => 'DELETE FROM ' + table + ';')
        .concat(['DELETE FROM scp_entries;']);
}

/* ------------------------------------------- 原始 payload 去重与快照兜底 */

/** 同一来源两次落库的最小间隔：内容一直在变的实时源（1 分钟级 JSON）
 *  靠它兜住体积；而 anchorMs 保证“再没变化也留一根锚点行”，
 *  事后分析不会因为连续相同内容而出现长时间空洞。 */
const PAYLOAD_ANCHOR_MS = 30 * 60 * 1000;

/**
 * 纯函数：把本轮抓取的原文条目按“内容哈希变化”过滤后再拼 INSERT。
 *
 * prev 是上一次的登记表 {source: {hash, ts}}；返回
 *   {stmts: string[], prev: {...}} —— 调用方把 prev 存回 global/flow 上下文，
 * 下一轮继续用。哈希没变且未到锚点间隔的来源直接跳过。
 */
function payloadStatements(prev, entries, options) {
    const opts = options || {};
    const anchorMs = Number.isFinite(opts.anchorMs) ? opts.anchorMs : PAYLOAD_ANCHOR_MS;
    const table = opts.table || 'raw_payloads';
    const prevMap = prev && typeof prev === 'object' ? prev : {};
    const nextMap = Object.assign({}, prevMap);
    const stmts = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || !entry.source) continue;
        const ts = entry.ts || nowIso();
        const hash = entry.hash || sha1Text(entry.text);
        const last = prevMap[entry.source];
        const changed = !last || last.hash !== hash;
        const aged = !last ||
            (new Date(ts).getTime() - new Date(last.ts).getTime()) >= anchorMs;
        if (!changed && !aged) continue;
        nextMap[entry.source] = {hash: hash, ts: ts};
        if (table === 'raw_payloads') {
            const one = rawPayloadInsert({ts: ts, source: entry.source, url: entry.url,
                kind: entry.kind || 'fetch', status: entry.status, bytes: entry.bytes,
                hash: hash, payload: entry.text});
            if (one) stmts.push(one);
        }
    }
    return {stmts: stmts, prev: nextMap};
}

/** 快照入库：把页面依赖的内存对象整体存成一行，供重启后回灌。 */
function snapshotInsert(source, value, options) {
    const opts = options || {};
    const payload = typeof value === 'string' ? value : jsonText(value);
    if (payload === null || payload === undefined) return null;
    return rawPayloadInsert({ts: opts.ts, source: source, url: opts.url,
        kind: opts.kind || 'snapshot', bytes: Buffer.byteLength ? Buffer.byteLength(payload) : payload.length,
        hash: sha1Text(payload), payload: payload});
}

/** 取某来源最近一条快照原文（回灌用）。 */
function latestSnapshotQuery(source, kind) {
    return 'SELECT ts, payload FROM raw_payloads WHERE source = ' + esc(source) +
        ' AND kind = ' + esc(kind || 'snapshot') + ' ORDER BY id DESC LIMIT 1;';
}

/** 内容哈希：collector 与 flow 都用它判断“原文是否真的变了”。 */
function sha1Text(text) {
    if (text === null || text === undefined) return null;
    try {
        return require('crypto').createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
    } catch (e) {
        return null;
    }
}

/* ------------------------------------------------------ 存量基线迁移 */

/**
 * 只做一次、幂等的基线补写：把旧快照表的“当前值”作为历史的第一行，
 * 让新查询接口从上线时刻就有数据可看。重复执行靠 NOT EXISTS 防重。
 */
function baselineStatements() {
    return [
        // 电台快照 → 电台历史基线
        "INSERT INTO radio_state_history (ts, seat, radio_nr, instance, freq_khz, tx_freq_khz, mode, " +
        "is_running, is_transmitting, is_split, op_call, radio_name, station_name, changes) " +
        "SELECT r.ts, r.seat, r.radio_nr, r.instance, r.freq_khz, r.tx_freq_khz, r.mode, " +
        "r.is_running, r.is_transmitting, r.is_split, r.op_call, r.radio_name, r.station_name, " +
        "'[\"baseline\"]' FROM radio_state r " +
        "WHERE NOT EXISTS (SELECT 1 FROM radio_state_history h WHERE h.seat = r.seat);",
        // 分数快照 → 分数历史基线
        "INSERT INTO score_history (ts, contest, qsos, mults, points, score) " +
        "SELECT s.ts, s.contest, s.qsos, s.mults, s.points, s.score FROM score_state s " +
        "WHERE NOT EXISTS (SELECT 1 FROM score_history);",
        // 操作员轮换 → OP 事件基线（每个历史 session 记一次上线）
        "INSERT INTO operator_events (ts, seat, event, operator, prev_operator, detail) " +
        "SELECT o.start_ts, o.seat, 'online', o.operator, NULL, '{\"baseline\":true}' " +
        "FROM operator_sessions o WHERE NOT EXISTS (SELECT 1 FROM operator_events e " +
        "WHERE e.seat = o.seat AND e.operator = o.operator AND e.ts = o.start_ts);"
    ];
}

/* ------------------------------------------------------------ 只读查询 */

/** 页面显示兜底：prop_metric_history 里每个键的最新值。 */
function propLatestQuery() {
    return "SELECT source, region, metric, value, value_text, unit, ts FROM prop_metric_history " +
        "WHERE id IN (SELECT MAX(id) FROM prop_metric_history GROUP BY source, region, metric);";
}

/** 规则/建议等通用：某表最近 N 行（表名只允许白名单，防注入）。 */
const QUERYABLE = ROLLING_TABLES.concat(['contest_rules']);

/* 少数表没有自增 id，排序列要单独指定。 */
const ORDER_COL = {
    scp_batches: 'batch_ts',
    scp_entries: 'batch_ts',
    contest_rules: 'updated_ts'
};

function recentQuery(table, limit, filterColumn, filterValue) {
    if (!QUERYABLE.includes(table)) return 'SELECT 1;';
    const n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 5000);
    const order = ORDER_COL[table] || 'id';
    let sql = 'SELECT * FROM ' + table;
    if (filterColumn && /^[\w]+$/.test(filterColumn)) {
        sql += ' WHERE ' + filterColumn + ' = ' + esc(filterValue);
    }
    return sql + ' ORDER BY ' + order + ' DESC LIMIT ' + n + ';';
}

function latestRadioHistoryQuery(seat) {
    if (!seat) {
        return "SELECT h.* FROM radio_state_history h " +
            "JOIN (SELECT seat, MAX(id) AS mid FROM radio_state_history GROUP BY seat) x " +
            "ON x.mid = h.id;";
    }
    return 'SELECT * FROM radio_state_history WHERE seat = ' + esc(seat) + ' ORDER BY id DESC LIMIT 1;';
}

module.exports = {
    ROLLING_TABLES,
    CREATE_TABLES,
    CREATE_INDEXES,
    RADIO_FIELDS,
    SCORE_FIELDS,
    SCP_CHUNK,
    create,
    packetInsert,
    radioChanges,
    radioHistoryInsert,
    operatorEventInsert,
    scoreChanges,
    scoreHistoryInsert,
    propFlatten,
    propDiff,
    propMetricInsert,
    rawPayloadInsert,
    payloadStatements,
    snapshotInsert,
    latestSnapshotQuery,
    sha1Text,
    PAYLOAD_ANCHOR_MS,
    regionCorrectionInsert,
    scpInserts,
    positionInsert,
    rulesUpsert,
    rulesQuery,
    telemetryDiff,
    telemetryInsert,
    alertHitInsert,
    adviceEventInsert,
    systemEventInsert,
    purge,
    clearAll,
    baselineStatements,
    propLatestQuery,
    recentQuery,
    QUERYABLE,
    latestRadioHistoryQuery
};
