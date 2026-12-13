'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const storage = require('../lib/storage');

test('spot SQL retains column order, escaping and numeric NULL handling', () => {
    const sql = storage.spots.insert({spot_id: 7, timestamp: '2026-01-01', monitored_call: "O'CALL",
        de: 'DE1', freq: 14074, spot_call: "O'CALL", comment: "5'9", spot_time: '', mode: 'CW',
        signal: null, snr: null, lat: 1, lon: 2, distance_km: 3, distance_miles: 2,
        band: '20m', dx_lat: null, dx_lon: null, source: "psk'r"});
    assert.match(sql, /^INSERT OR IGNORE INTO spots \(spot_id, timestamp, monitored_call,/);
    assert.match(sql, /'O''CALL'/);
    assert.match(sql, /NULL, NULL, 1, 2, 3, 2, '20m', NULL, NULL, NULL, NULL, NULL, NULL, 'psk''r'\);$/);
    assert.equal(storage.spots.query("k'1", '25'),
        "SELECT * FROM spots WHERE monitored_call = 'K''1' OR spot_call = 'K''1' ORDER BY id DESC LIMIT 25");
    /* 对手语义取数：名单 + TTL 都在 SQL 里收敛，区域邻台行不会混入。 */
    assert.equal(storage.spots.watchedQuery(['k1', 'dl1'], 30, 400),
        "SELECT * FROM spots WHERE monitored_call IN ('K1','DL1') AND datetime(timestamp) >= datetime('now', '-30 minutes') ORDER BY id DESC LIMIT 400");
    assert.equal(storage.spots.watchedQuery([], 30, 400), 'SELECT * FROM spots WHERE 1=0;');
    /* TTL 跟着设置走：窗口从 30 分钟改到 90 分钟，SQL 同步变化。 */
    assert.match(storage.spots.watchedQuery(['K1'], 90, 400), /'-90 minutes'/);
});

test('schema migration emits only missing columns in original order', () => {
    assert.match(storage.schema.createSpotsTable(), /spot_id INTEGER UNIQUE/);
    assert.equal(storage.schema.migrateLegacyDb([{c: 1}]), 'SELECT 1');
    assert.equal(storage.schema.migrateLegacyDb([{c: 0}]), 'ALTER TABLE spots ADD COLUMN spot_id INTEGER');
    assert.deepEqual(storage.schema.addMissingColumns([{cols: 'id,band'}]), [
        'ALTER TABLE spots ADD COLUMN dx_lat REAL',
        'ALTER TABLE spots ADD COLUMN dx_lon REAL',
        'ALTER TABLE spots ADD COLUMN sender_grid TEXT',
        'ALTER TABLE spots ADD COLUMN receiver_grid TEXT',
        'ALTER TABLE spots ADD COLUMN dxcc_sender INTEGER',
        'ALTER TABLE spots ADD COLUMN dxcc_receiver INTEGER',
        'ALTER TABLE spots ADD COLUMN source TEXT'
    ]);
});

test('spot column migration is idempotent across sqlite row shapes', () => {
    const all = 'id,spot_id,timestamp,monitored_call,de,freq,spot_call,comment,spot_time,mode,' +
        'signal,snr,lat,lon,distance_km,distance_miles,band,dx_lat,dx_lon,' +
        'sender_grid,receiver_grid,dxcc_sender,dxcc_receiver,source';
    assert.deepEqual(storage.schema.addMissingColumns([{cols: all}]), []);
    assert.deepEqual(storage.schema.addMissingColumns(all), []);
    assert.deepEqual(storage.schema.addMissingColumns([
        {name: 'id'}, {name: 'band'}, {name: 'sender_grid'}
    ]), [
        'ALTER TABLE spots ADD COLUMN dx_lat REAL',
        'ALTER TABLE spots ADD COLUMN dx_lon REAL',
        'ALTER TABLE spots ADD COLUMN receiver_grid TEXT',
        'ALTER TABLE spots ADD COLUMN dxcc_sender INTEGER',
        'ALTER TABLE spots ADD COLUMN dxcc_receiver INTEGER',
        'ALTER TABLE spots ADD COLUMN source TEXT'
    ]);
    // 值数组形态：[cid, name, type, notnull, dflt_value, pk]
    assert.deepEqual(storage.schema.addMissingColumns([
        [0, 'id', 'INTEGER', 0, null, 0],
        [1, 'DXCC_SENDER', 'INTEGER', 0, null, 0],
        [2, ' dxcc_receiver ', 'INTEGER', 0, null, 0]
    ]), [
        'ALTER TABLE spots ADD COLUMN band TEXT',
        'ALTER TABLE spots ADD COLUMN dx_lat REAL',
        'ALTER TABLE spots ADD COLUMN dx_lon REAL',
        'ALTER TABLE spots ADD COLUMN sender_grid TEXT',
        'ALTER TABLE spots ADD COLUMN receiver_grid TEXT',
        'ALTER TABLE spots ADD COLUMN source TEXT'
    ]);
});

test('column migration never guesses when the PRAGMA result is unreadable', () => {
    for (const rows of [[], null, undefined, '', [{cols: null}], [{}], [null], 42]) {
        assert.deepEqual(storage.schema.addMissingColumns(rows), [],
            'unreadable column list must not emit blind ALTERs: ' + JSON.stringify(rows));
    }
    assert.deepEqual(storage.schema.columnNames([{cols: 'id, BAND ,band'}]), ['id', 'band']);
    assert.deepEqual(storage.schema.columnNames([['0', 'Id'], ['1', 'band']]), ['id', 'band']);
    assert.deepEqual(storage.schema.columnNames({sender_grid: 'TEXT', dxcc_sender: 'INTEGER'}),
        ['sender_grid', 'dxcc_sender']);
    assert.equal(storage.schema.columnNames([]).length, 0);
});

test('duplicate column errors are treated as already-migrated, not failures', () => {
    assert.equal(storage.schema.isDuplicateColumnError(
        'SQLITE_ERROR: duplicate column name: dxcc_sender'), true);
    assert.equal(storage.schema.isDuplicateColumnError(
        new Error('SQLITE_ERROR: duplicate column name: receiver_grid')), true);
    assert.equal(storage.schema.isDuplicateColumnError('SQLITE_ERROR: no such table: neighbors'), false);
    assert.equal(storage.schema.isDuplicateColumnError(null), false);
});

test('neighbor schema rebuilds triggers idempotently', () => {
    const statements = storage.schema.createNeighbors();
    assert.equal(statements[0], storage.schema.CREATE_NEIGHBORS);
    assert.match(statements[1], /^DROP TRIGGER IF EXISTS trg_spots_neighbor_tx;/);
    assert.match(statements[3], /^DROP TRIGGER IF EXISTS trg_spots_neighbor_rx;/);
    assert.match(statements[2], /^CREATE TRIGGER IF NOT EXISTS trg_spots_neighbor_tx/);
    assert.match(statements[4], /^CREATE TRIGGER IF NOT EXISTS trg_spots_neighbor_rx/);
});

test('recording and QSO SQL constructors remain centralized', () => {
    assert.equal(storage.recording.purge(), "DELETE FROM recording_spots WHERE date < date('now', '-2 months');");
    // 录制运行态快照：单行 upsert + 启动读回 + 恢复出厂清空。
    assert.match(storage.recording.stateUpsert({active: true, manual: true,
        startedAt: '2026-11-08T12:30:00.000Z', schedule: {start: '11-09 12:00',
            end: '11-09 13:00', repeat: 'daily'}}),
        /^INSERT OR REPLACE INTO recording_state \(id, active, manual, started_at, schedule, updated_at\) VALUES \(1, 1, 1, /);
    assert.match(storage.recording.stateUpsert({active: false, manual: false, startedAt: null, schedule: null}),
        /VALUES \(1, 0, 0, NULL, NULL, /);
    assert.equal(storage.recording.stateQuery(),
        'SELECT active, manual, started_at, schedule FROM recording_state WHERE id = 1;');
    assert.equal(storage.recording.clearState(), 'DELETE FROM recording_state;');
    assert.match(storage.schema.createRecordingStateTable(), /CREATE TABLE IF NOT EXISTS recording_state/);
    assert.equal(storage.qso.query('10'),
        "SELECT *, CASE WHEN n1mm_id LIKE '__PLACEHOLDER__|%' THEN 1 ELSE 0 END AS placeholder " +
        "FROM qsos ORDER BY (n1mm_id LIKE '__PLACEHOLDER__|%'), id DESC LIMIT 10;");
    assert.equal(storage.qso.countQuery(),
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN n1mm_id LIKE '__PLACEHOLDER__|%' THEN 1 ELSE 0 END), 0) AS placeholders FROM qsos;");
    assert.equal(storage.qso.remove('abc', '', ''), "DELETE FROM qsos WHERE n1mm_id = 'abc';");
    assert.match(storage.qso.upsert({n1mmId: '1', ts: 't', mycall: '', operator: '', call: 'K1',
        band: '20', freqKhz: 14074, mode: 'CW', rstSnt: '', rstRcv: '', exchange: '', grid: '',
        country: '', continent: '', zone: '', points: 1, isMult: true, contest: '', radioNr: '2',
        stationName: '', lat: null, lon: null}), /1, 1, 0, 0, '', '2', '', NULL, NULL, NULL, NULL, NULL\)/);
    // 重发 ContactInfo 不能把降级链补好的坐标抹掉：报文自带值优先，缺省才保留库内旧值。
    assert.match(storage.qso.upsert({n1mmId: '1', ts: 't', mycall: '', operator: '', call: 'K1',
        band: '20', freqKhz: 14074, mode: 'CW', rstSnt: '', rstRcv: '', exchange: '', grid: '',
        country: '', continent: '', zone: '', points: 1, isMult: true, contest: '', radioNr: '2',
        stationName: '', lat: null, lon: null}),
        /lat=COALESCE\(excluded\.lat, qsos\.lat\), lon=COALESCE\(excluded\.lon, qsos\.lon\)/);
    assert.match(storage.qso.upsert({n1mmId: '1', ts: 't', mycall: '', operator: '', call: 'K1',
        band: '20', freqKhz: 14074, mode: 'CW', rstSnt: '', rstRcv: '', exchange: '', grid: '',
        country: '', continent: '', zone: '', points: 1, isMult: true, contest: '', radioNr: '2',
        stationName: '', lat: null, lon: null}),
        /coord_source=COALESCE\(excluded\.coord_source, qsos\.coord_source\), coord_accuracy=COALESCE\(excluded\.coord_accuracy, qsos\.coord_accuracy\);$/);
});
