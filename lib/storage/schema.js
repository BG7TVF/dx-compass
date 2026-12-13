'use strict';

const CREATE_SPOTS = `CREATE TABLE IF NOT EXISTS spots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    spot_id INTEGER UNIQUE,
    timestamp TEXT NOT NULL,
    monitored_call TEXT NOT NULL,
    de TEXT NOT NULL,
    freq REAL,
    spot_call TEXT NOT NULL,
    comment TEXT,
    spot_time TEXT,
    mode TEXT,
    signal TEXT,
    snr REAL,
    lat REAL,
    lon REAL,
    distance_km REAL,
    distance_miles REAL,
    band TEXT,
    dx_lat REAL,
    dx_lon REAL,
    sender_grid TEXT,
    receiver_grid TEXT,
    dxcc_sender INTEGER,
    dxcc_receiver INTEGER,
    source TEXT
);`;

const CREATE_RECORDING = `CREATE TABLE IF NOT EXISTS recording_spots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT,
    time TEXT,
    call TEXT,
    de TEXT,
    band TEXT,
    freq REAL,
    mode TEXT,
    detail TEXT,
    snr INTEGER,
    signal TEXT,
    distance_km INTEGER,
    comment TEXT
);`;

const CREATE_RECORDING_STATE = `CREATE TABLE IF NOT EXISTS recording_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    active INTEGER NOT NULL DEFAULT 0,
    manual INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    schedule TEXT,
    updated_at TEXT NOT NULL
);`;

const CREATE_QSOS = "CREATE TABLE IF NOT EXISTS qsos(\n" +
    "  id INTEGER PRIMARY KEY AUTOINCREMENT,\n" +
    "  n1mm_id TEXT UNIQUE,\n" +
    "  timestamp TEXT,\n" +
    "  mycall TEXT,\n" +
    "  operator TEXT,\n" +
    "  call TEXT,\n" +
    "  band TEXT,\n" +
    "  freq_khz REAL,\n" +
    "  mode TEXT,\n" +
    "  rst_snt TEXT,\n" +
    "  rst_rcv TEXT,\n" +
    "  exchange TEXT,\n" +
    "  gridsquare TEXT,\n" +
    "  countryprefix TEXT,\n" +
    "  continent TEXT,\n" +
    "  zone TEXT,\n" +
    "  points INTEGER,\n" +
    "  is_mult INTEGER,\n" +
    "  is_run INTEGER,\n" +
    "  is_busted INTEGER,\n" +
    "  contestname TEXT,\n" +
    "  radionr TEXT,\n" +
    "  stationname TEXT,\n" +
    "  lat REAL,\n" +
    "  lon REAL,\n" +
    "  coord_source TEXT,\n" +
    "  coord_accuracy TEXT,\n" +
    // 报文来源软件：N1MM / TR4W / DXLog v4.0.0 …，便于事后区分一条 QSO 出自哪家日志。
    "  source TEXT\n" +
    ");";

const CREATE_NEIGHBORS = `CREATE TABLE IF NOT EXISTS neighbors (
    call TEXT PRIMARY KEY,
    grid4 TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    reports INTEGER NOT NULL DEFAULT 0
);`;

/**
 * 邻台登记由 spots 的 AFTER INSERT 触发器维护：
 * 发送方/接收方的网格只要落在某个 4 位大网格内，就把该呼号登记为那个大网格的邻台。
 * 表里存的是“全局邻台”，查询时再按本台大网格与时效筛选。
 */
const CREATE_NEIGHBOR_TRIGGER_TX = `CREATE TRIGGER IF NOT EXISTS trg_spots_neighbor_tx
AFTER INSERT ON spots
WHEN upper(NEW.sender_grid) GLOB '[A-R][A-R][0-9][0-9]*' AND NEW.spot_call <> ''
BEGIN
    UPDATE neighbors
    SET last_seen = CASE WHEN NEW.timestamp > last_seen THEN NEW.timestamp ELSE last_seen END,
        grid4 = upper(substr(NEW.sender_grid, 1, 4)),
        reports = reports + 1
    WHERE call = NEW.spot_call;
    INSERT OR IGNORE INTO neighbors (call, grid4, first_seen, last_seen, reports)
    VALUES (NEW.spot_call, upper(substr(NEW.sender_grid, 1, 4)), NEW.timestamp, NEW.timestamp, 1);
END;`;

const CREATE_NEIGHBOR_TRIGGER_RX = `CREATE TRIGGER IF NOT EXISTS trg_spots_neighbor_rx
AFTER INSERT ON spots
WHEN upper(NEW.receiver_grid) GLOB '[A-R][A-R][0-9][0-9]*' AND NEW.de <> ''
BEGIN
    UPDATE neighbors
    SET last_seen = CASE WHEN NEW.timestamp > last_seen THEN NEW.timestamp ELSE last_seen END,
        grid4 = upper(substr(NEW.receiver_grid, 1, 4)),
        reports = reports + 1
    WHERE call = NEW.de;
    INSERT OR IGNORE INTO neighbors (call, grid4, first_seen, last_seen, reports)
    VALUES (NEW.de, upper(substr(NEW.receiver_grid, 1, 4)), NEW.timestamp, NEW.timestamp, 1);
END;`;

/**
 * 邻台建表 + 两条触发器。sqlite 节点一次只能执行一条语句，
 * 这里返回数组，由 function 节点拆成多条消息依次执行。
 * 触发器先 DROP 再建，保证重复启动时也能把旧定义替换掉。
 */
function createNeighbors() {
    return [
        CREATE_NEIGHBORS,
        'DROP TRIGGER IF EXISTS trg_spots_neighbor_tx;',
        CREATE_NEIGHBOR_TRIGGER_TX,
        'DROP TRIGGER IF EXISTS trg_spots_neighbor_rx;',
        CREATE_NEIGHBOR_TRIGGER_RX
    ];
}

/**
 * 波段活跃度聚合：5 分钟桶 × 波段。
 * 只统计已经通过现有过滤、真正写入 spots 的行——不放开 monitoredCalls，
 * 也不额外落盘原始 spot。独立呼号数由 band_activity_call 去重后回填。
 */
const CREATE_BAND_ACTIVITY = `CREATE TABLE IF NOT EXISTS band_activity (
    bucket TEXT NOT NULL,
    band TEXT NOT NULL,
    spots INTEGER NOT NULL DEFAULT 0,
    calls INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bucket, band)
);`;

const CREATE_BAND_ACTIVITY_CALL = `CREATE TABLE IF NOT EXISTS band_activity_call (
    bucket TEXT NOT NULL,
    band TEXT NOT NULL,
    call TEXT NOT NULL,
    PRIMARY KEY (bucket, band, call)
);`;

const CREATE_BAND_ACTIVITY_TRIGGER = `CREATE TRIGGER IF NOT EXISTS trg_spots_band_activity
AFTER INSERT ON spots
WHEN NEW.band IS NOT NULL AND NEW.band <> '' AND NEW.spot_call IS NOT NULL AND NEW.spot_call <> ''
BEGIN
    INSERT OR IGNORE INTO band_activity_call (bucket, band, call)
    VALUES (substr(NEW.timestamp, 1, 14) || printf('%02d', (CAST(substr(NEW.timestamp, 15, 2) AS INTEGER) / 5) * 5),
            NEW.band, upper(NEW.spot_call));
    INSERT OR IGNORE INTO band_activity (bucket, band, spots, calls, updated_at)
    VALUES (substr(NEW.timestamp, 1, 14) || printf('%02d', (CAST(substr(NEW.timestamp, 15, 2) AS INTEGER) / 5) * 5),
            NEW.band, 0, 0, NEW.timestamp);
    UPDATE band_activity
    SET spots = spots + 1,
        calls = (SELECT COUNT(*) FROM band_activity_call
                 WHERE bucket = band_activity.bucket AND band = band_activity.band),
        updated_at = NEW.timestamp
    WHERE bucket = substr(NEW.timestamp, 1, 14) || printf('%02d', (CAST(substr(NEW.timestamp, 15, 2) AS INTEGER) / 5) * 5)
      AND band = NEW.band;
END;`;

function createActivity() {
    return [
        CREATE_BAND_ACTIVITY,
        CREATE_BAND_ACTIVITY_CALL,
        'DROP TRIGGER IF EXISTS trg_spots_band_activity;',
        CREATE_BAND_ACTIVITY_TRIGGER
    ];
}

/** 保留 N 天；0 表示永久保留。返回空数组表示不清理。 */
function purgeActivity(days, nowIso) {
    const n = parseInt(days, 10);
    if (!Number.isFinite(n) || n <= 0) return [];
    const cutoff = new Date(Date.parse(nowIso || new Date().toISOString()) - n * 86400000)
        .toISOString().slice(0, 16);
    return [
        "DELETE FROM band_activity_call WHERE bucket < '" + cutoff + "'",
        "DELETE FROM band_activity WHERE bucket < '" + cutoff + "'"
    ];
}

/**
 * 存量 QSO 的 band 迁移：旧版本直接把 N1MM 的兆赫数值（14/21/7…）入库，
 * 而 spot、倍率矩阵和告警都按米波名（20m/15m/40m…）统计。启动时按 QSO
 * 自己的 freq_khz 反推唯一正确的米波名，幂等执行；freq 缺失的行由读侧
 * normalizeBand() 兜底，绝不把未知值写死。
 */
const MIGRATE_QSO_BANDS = `UPDATE qsos SET band = CASE
    WHEN freq_khz >= 1800 AND freq_khz <= 2000 THEN '160m'
    WHEN freq_khz >= 3500 AND freq_khz <= 4000 THEN '80m'
    WHEN freq_khz >= 5300 AND freq_khz <= 5450 THEN '60m'
    WHEN freq_khz >= 6900 AND freq_khz <= 7300 THEN '40m'
    WHEN freq_khz >= 10000 AND freq_khz <= 10200 THEN '30m'
    WHEN freq_khz >= 13950 AND freq_khz <= 14350 THEN '20m'
    WHEN freq_khz >= 18068 AND freq_khz <= 18200 THEN '17m'
    WHEN freq_khz >= 20950 AND freq_khz <= 21450 THEN '15m'
    WHEN freq_khz >= 24800 AND freq_khz <= 25000 THEN '12m'
    WHEN freq_khz >= 27900 AND freq_khz <= 29700 THEN '10m'
    WHEN freq_khz >= 49000 AND freq_khz <= 54000 THEN '6m'
    WHEN freq_khz >= 70000 AND freq_khz <= 71000 THEN '4m'
    WHEN freq_khz >= 143000 AND freq_khz <= 148000 THEN '2m'
    WHEN freq_khz >= 420000 AND freq_khz <= 450000 THEN '70cm'
    ELSE band END
WHERE band GLOB '[0-9]*' AND band NOT LIKE '%m' AND freq_khz IS NOT NULL;`;

function migrateLegacyDb(rows) {
    const has = Array.isArray(rows) && rows.length > 0 && Number(rows[0].c) > 0;
    return has ? 'SELECT 1' : 'ALTER TABLE spots ADD COLUMN spot_id INTEGER';
}

/** 统一小写去重，避免大小写或空白导致误判“缺列”。 */
function normalizeColumns(names) {
    const out = [];
    for (const name of names) {
        const value = String(name == null ? '' : name).trim().toLowerCase();
        if (value && !out.includes(value)) out.push(value);
    }
    return out;
}

/** 按列名取值（忽略大小写），只接受字符串。 */
function readString(row, key) {
    if (!row || typeof row !== 'object') return null;
    const actual = Object.keys(row).find(name => name.toLowerCase() === key);
    if (actual === undefined) return null;
    return typeof row[actual] === 'string' ? row[actual] : null;
}

/**
 * 兼容 sqlite 节点可能返回的 PRAGMA 形态：
 * - GROUP_CONCAT 单行 [{cols: 'a,b,c'}]
 * - 多行对象 [{name: 'a'}, {name: 'b'}]
 * - 值数组 [[0, 'a', 'TEXT', ...], ...]
 * - 纯字符串数组 ['a', 'b'] 或直接字符串 'a,b'
 * 识别不出来时返回空数组，调用方据此放弃 ALTER，绝不盲改。
 */
function columnNames(rows) {
    if (typeof rows === 'string') return normalizeColumns(rows.split(','));
    const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
    if (!list.length) return [];
    const first = list[0];
    if (Array.isArray(first)) {
        return normalizeColumns(list.map(row => (Array.isArray(row) ? row[1] : null)));
    }
    if (first && typeof first === 'object') {
        const keys = Object.keys(first).map(name => name.toLowerCase());
        if (keys.includes('cols')) {
            const cols = readString(first, 'cols');
            return cols === null ? [] : normalizeColumns(cols.split(','));
        }
        if (keys.includes('name')) {
            return normalizeColumns(list.map(row => readString(row, 'name')));
        }
        return normalizeColumns(Object.keys(first));
    }
    if (typeof first === 'string') return normalizeColumns(list);
    return [];
}

/**
 * 幂等列迁移：按 PRAGMA table_info 的结果补齐缺失列。
 * 已存在的列不会重复 ALTER，多次启动不会报错。
 * 读不到任何列名时返回空数组，宁可跳过并告警，也不盲改。
 */
function addMissingColumns(rows) {
    const cols = columnNames(rows);
    if (!cols.length) return [];
    const wanted = [
        ['band', 'TEXT'], ['dx_lat', 'REAL'], ['dx_lon', 'REAL'],
        ['sender_grid', 'TEXT'], ['receiver_grid', 'TEXT'],
        ['dxcc_sender', 'INTEGER'], ['dxcc_receiver', 'INTEGER'],
        ['source', 'TEXT']
    ];
    return wanted.filter(([name]) => !cols.includes(name))
        .map(([name, type]) => 'ALTER TABLE spots ADD COLUMN ' + name + ' ' + type);
}

/**
 * 复刻上游 OP Competition / Radio Info 需要的统计列，与 spots 迁移独立：
 * - qsos.is_run：区分跑分/找分（上游 IsRunQSO）。
 * - radio_state.function_key_caption：F 键宏标题。
 * CREATE TABLE IF NOT EXISTS 不给既有表补列，旧库必须靠幂等 ALTER，
 * 否则 radioUpsert 引用 function_key_caption 会在每次 RadioInfo 时报“无此列”。
 */
function checkStatsColumns() {
    return "SELECT 'qsos' AS t, name AS col FROM pragma_table_info('qsos')" +
        " UNION ALL SELECT 'radio_state', name FROM pragma_table_info('radio_state')" +
        " UNION ALL SELECT 'score_state', name FROM pragma_table_info('score_state')" +
        " UNION ALL SELECT 'qrz_calls', name FROM pragma_table_info('qrz_calls');";
}

/** 表名 → 列名集合（小写去重）；识别不了返回空 Map，调用方据此放弃 ALTER。 */
function statsColumnMap(rows) {
    const list = Array.isArray(rows) ? rows : (rows && typeof rows === 'object' ? [rows] : []);
    const map = new Map();
    for (const row of list) {
        const t = readString(row, 't');
        const col = readString(row, 'col');
        if (!t || !col) continue;
        const key = t.toLowerCase();
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(col.toLowerCase());
    }
    return map;
}

/** 缺列则补，全部存在返回空数组（调用方据此不发 ALTER 消息）。 */
function migrateStatsColumns(rows) {
    const map = statsColumnMap(rows);
    if (!map.size) return [];
    const wanted = [
        ['qsos', 'is_run', 'INTEGER'],
        ['qsos', 'is_busted', 'INTEGER'],
        ['radio_state', 'function_key_caption', 'TEXT'],
        /* 位置降级链：坐标来源与精度。旧库的既有行留 NULL，由下一次补链时写入。 */
        ['qsos', 'coord_source', 'TEXT'],
        ['qsos', 'coord_accuracy', 'TEXT'],
        /* 报文来源软件（N1MM/TR4W/DXLog…）：旧库既有行留 NULL，由下一次 upsert 写入。 */
        ['qsos', 'source', 'TEXT'],
        ['radio_state', 'source', 'TEXT'],
        ['score_state', 'source', 'TEXT'],
        ['qrz_calls', 'source', 'TEXT']
    ];
    const out = [];
    for (const [table, name, type] of wanted) {
        const cols = map.get(table);
        if (!cols) continue;
        if (!cols.includes(name)) out.push('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
    }
    return out;
}

/**
 * 多进程/重复执行时 ALTER 可能撞上已存在的列。
 * 这类错误视为“已经是目标状态”，只记 info，不算迁移失败。
 */
function isDuplicateColumnError(error) {
    return /duplicate column name/i.test(String((error && error.message) || error || ''));
}

module.exports = {
    CREATE_SPOTS,
    CREATE_RECORDING,
    CREATE_RECORDING_STATE,
    CREATE_QSOS,
    CREATE_NEIGHBORS,
    createSpotsTable: () => CREATE_SPOTS,
    createRecordingTable: () => CREATE_RECORDING,
    createRecordingStateTable: () => CREATE_RECORDING_STATE,
    createQsosTable: () => CREATE_QSOS + '\n' + MIGRATE_QSO_BANDS,
    MIGRATE_QSO_BANDS,
    createNeighbors,
    CREATE_BAND_ACTIVITY,
    CREATE_BAND_ACTIVITY_CALL,
    CREATE_BAND_ACTIVITY_TRIGGER,
    createActivity,
    purgeActivity,
    createN1mm: require('./n1mm-sql.js').createN1mm,
    checkSpotIdColumn: () => "SELECT COUNT(*) AS c FROM pragma_table_info('spots') WHERE name='spot_id'",
    migrateLegacyDb,
    uniqueSpotIndex: () => 'CREATE UNIQUE INDEX IF NOT EXISTS idx_spots_spotid ON spots(spot_id);',
    checkExtraColumns: () => "SELECT GROUP_CONCAT(name) AS cols FROM pragma_table_info('spots')",
    columnNames,
    addMissingColumns,
    checkStatsColumns,
    migrateStatsColumns,
    isDuplicateColumnError
};
