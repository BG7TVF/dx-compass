'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const adif = require('../lib/adif');
const storage = require('../lib/storage');

const TS = '2026-11-18T07:10:41.000Z';

/* 真实 N1MM 导出的最小切片：包含 APP_N1MM_* 扩展、GBK 写出的中文 NetBIOS 名。 */
const SAMPLE = [
    'ADIF Export from N1MMLogger.net - Version 1.0.11480.0',
    'Contest Name: CQWWSSB - 2026-10-17',
    '<EOH>',
    ' <CALL:5>BH8GH <QSO_DATE:8>20261113 <TIME_ON:6>092516 <BAND:3>15M <STATION_CALLSIGN:6>BG7TVF ' +
    '<FREQ:8>21.23200 <CONTEST_ID:9>CQ-WW-SSB <MODE:3>SSB <RST_RCVD:2>59 <RST_SENT:2>59 <OPERATOR:5>BG7WA ' +
    '<CQZ:2>24 <STX_STRING:2>24 <APP_N1MM_POINTS:1>0 <APP_N1MM_RADIO_NR:1>1 <APP_N1MM_CONTINENT:2>AS ' +
    '<APP_N1MM_ISRUNQSO:1>0 <PFX:3>BH8 <APP_N1MM_MULT1:1>1 <APP_N1MM_MULT2:1>1 <APP_N1MM_MULT3:1>0 ' +
    '<APP_N1MM_ID:32>35ec49ef75d0420cbaecc1ef8933f43f <EOR>',
    ' <CALL:6>BG7XXZ <QSO_DATE:8>20261118 <TIME_ON:6>071041 <BAND:3>10M <STATION_CALLSIGN:6>BG7TVF ' +
    '<FREQ:8>28.23000 <CONTEST_ID:9>CQ-WW-SSB <MODE:3>SSB <RST_RCVD:2>59 <RST_SENT:2>59 <OPERATOR:6>BA7SAY ' +
    '<CQZ:2>24 <STX_STRING:2>24 <APP_N1MM_POINTS:1>1 <APP_N1MM_CONTINENT:2>AS <APP_N1MM_ISRUNQSO:1>1 ' +
    '<PFX:3>BG7 <APP_N1MM_MULT1:1>0 <APP_N1MM_MULT2:1>1 <APP_N1MM_MULT3:1>0 <EOR>'
].join('\n');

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

test('ADIF 解析按 EOR 切分，跳过文件头并读取 APP_N1MM_* 扩展', () => {
    const fields = adif.parse(SAMPLE);
    assert.equal(fields.length, 2);
    assert.equal(fields[0].CALL, 'BH8GH');
    assert.equal(fields[1].APP_N1MM_POINTS, '1');
    const prepared = adif.prepare(SAMPLE, 'sample.adi');
    assert.equal(prepared.ok, true);
    assert.equal(prepared.total, 2);
    assert.equal(prepared.records.length, 2);
    const qso = prepared.records[0].qso;
    assert.equal(qso.n1mmId, 'ADIF|35ec49ef75d0420cbaecc1ef8933f43f');
    assert.equal(qso.ts, '2026-11-13T09:25:16.000Z');
    assert.equal(qso.call, 'BH8GH');
    assert.equal(qso.mycall, 'BG7TVF');
    assert.equal(qso.operator, 'BG7WA');
    // 15M → 米波名，与 N1MM 实时入库同口径。
    assert.equal(qso.band, '15m');
    assert.equal(qso.freqKhz, 21232);
    assert.equal(qso.mode, 'SSB');
    assert.equal(qso.rstSnt, '59');
    assert.equal(qso.rstRcv, '59');
    assert.equal(qso.exchange, '24');
    assert.equal(qso.zone, '24');
    assert.equal(qso.country, 'BH8');
    assert.equal(qso.continent, 'AS');
    assert.equal(qso.contest, 'CQ-WW-SSB');
    assert.equal(qso.radioNr, '1');
    assert.equal(qso.isMult, true);
    assert.equal(qso.isRun, 0);
    assert.equal(prepared.records[1].qso.isRun, 1);
});

test('长度字段与实际字符数不一致时不会吞掉后续标签', () => {
    // 中文 Windows 上 N1MM 按 GBK 写，未正确解码时字符数会多于 :len。
    const broken = ' <CALL:3>E2A <QSO_DATE:8>20261118 <TIME_ON:6>195909 <BAND:3>80M ' +
        '<APP_N1MM_NETBIOSNAME:14>BG7TVF\uFFFD\uFFFDTHINKPA <CQZ:2>26 <EOR>';
    const fields = adif.parse(broken);
    assert.equal(fields.length, 1);
    assert.equal(fields[0].CALL, 'E2A');
    // 关键：越界那一截必须停在下一个 '<'，否则 CQZ 会被吞掉。
    assert.equal(fields[0].CQZ, '26');
    assert.equal(adif.prepare(broken).records[0].qso.zone, '26');
});

test('缺呼号或缺日期的记录计为无效并给出原因', () => {
    const text = '<EOH>\n' +
        '<CALL:5>K1ABC <QSO_DATE:8>20261118 <TIME_ON:6>000000 <EOR>\n' +
        '<QSO_DATE:8>20261118 <TIME_ON:6>000000 <EOR>\n' +
        '<CALL:5>K2ABC <EOR>\n';
    const prepared = adif.prepare(text);
    assert.equal(prepared.total, 3);
    assert.equal(prepared.records.length, 1);
    assert.deepEqual(prepared.reasons, {missingCall: 1, missingDate: 1});
    const plan = adif.plan([], prepared);
    assert.equal(plan.summary.imported, 1);
    assert.equal(plan.summary.invalid, 2);
});

test('重复导入：库里已有的和文件内部重复的都只计数不覆盖', () => {
    const prepared = adif.prepare(SAMPLE);
    const first = adif.plan([], prepared);
    assert.equal(first.summary.imported, 2);
    assert.equal(first.summary.duplicates, 0);
    assert.match(first.sql, /^INSERT INTO qsos .* ON CONFLICT\(n1mm_id\) DO UPDATE/);
    // 同一文件再导一次：全部跳过。
    const rows = prepared.records.map(item => ({
        call: item.qso.call, timestamp: item.qso.ts, band: item.qso.band
    }));
    const second = adif.plan(rows, prepared);
    assert.equal(second.summary.imported, 0);
    assert.equal(second.summary.duplicates, 2);
    assert.equal(second.sql, '');
    // 文件里同一条出现两次，只入一条。
    const doubled = adif.prepare(SAMPLE + '\n' + SAMPLE.split('\n').slice(3).join('\n'));
    assert.equal(adif.plan([], doubled).summary.imported, 2);
});

test('占位行不参与去重，导入真实明细后占位数量随之收敛', async () => {
    const db = await openDb();
    try {
        await exec(db, storage.schema.CREATE_QSOS);
        await exec(db, storage.qso.syncPlaceholders(4, 'CQWW', TS));
        const [before] = await all(db, storage.qso.countQuery());
        assert.deepEqual({total: Number(before.total), placeholders: Number(before.placeholders)},
            {total: 4, placeholders: 4});

        const prepared = adif.prepare(SAMPLE);
        const rows = await all(db, storage.qso.signatureQuery());
        const plan = adif.plan(rows, prepared);
        assert.equal(plan.summary.imported, 2);
        await exec(db, plan.sql);
        // 与实时入库同一条占位同步：真实行补上后回收对应占位，总数仍是 Score。
        await exec(db, storage.qso.syncPlaceholders(4, 'CQWW', TS));

        const [after] = await all(db, storage.qso.countQuery());
        const total = Number(after.total);
        const placeholders = Number(after.placeholders);
        assert.deepEqual({total, placeholders, real: total - placeholders},
            {total: 4, placeholders: 2, real: 2});
        const rows2 = await all(db, storage.qso.query('10'));
        assert.equal(rows2.filter(row => row.placeholder === 0).length, 2);
        assert.match(String(rows2[0].n1mm_id), /^ADIF\|/);
    } finally {
        await close(db);
    }
});

test('体积与空文件在落库前就被挡住', () => {
    const big = '<EOH>\n' + 'x'.repeat(adif.MAX_BYTES + 1);
    const tooBig = adif.prepare(big);
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.statusCode, 413);
    assert.equal(tooBig.error, 'file-too-large');
    assert.equal(adif.prepare('   ').error, 'empty-file');
    assert.equal(adif.prepare('ADIF Export\n<EOH>\n').error, 'no-records');
});

test('单引号在 SQL 里被转义，导入不会拼坏语句', () => {
    const text = "<EOH>\n<CALL:6>O'NEIL <QSO_DATE:8>20261118 <TIME_ON:6>010203 <EOR>\n";
    const plan = adif.plan([], adif.prepare(text));
    assert.equal(plan.summary.imported, 1);
    assert.match(plan.sql, /'O''NEIL'/);
    // 一条记录一条语句，批量执行不会因为分号缺漏而丢行。
    assert.equal(plan.sql.split(';').filter(part => part.trim()).length, 1);
});
