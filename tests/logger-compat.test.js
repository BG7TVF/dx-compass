'use strict';

/* P0 兼容层回归：TR4W / DXLog.net / HRD Logbook 三家都声称发 "N1MM 格式"，
 * 但字段细节各有差异。本文件的 fixture 全部按一手证据构造：
 *   - TR4W：TR4W/TR4W 源码 LOGSUBS2.PAS（BuildUDPContact/SendScore）、uRadioPolling.pas；
 *   - DXLog：dxlog.net/docs Additional_Information#UDP_broadcast 官方样本
 *     （原生格式 + "Use N1MM QSO format" 两套、RadioInfo、contactdelete）；
 *   - HRD：官方 QSO Forwarding 口径（N1MM XML contactinfo、字段精简集）。
 * 目标是锁定解析层对每家实际差异的行为，改动解析器时不得回归。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const n1mm = require('../lib/qsos/n1mm.js');
const coexist = require('../lib/qsos/coexist.js');
const storage = require('../lib/storage');
const ingestApi = require('../lib/qsos/ingest.js');

const NOW = new Date('2026-12-13T12:00:00.000Z');

/* ---------- TR4W（源码级证据） ---------- */

test('TR4W contactinfo：app 标源、band=MHz、rxfreq=10Hz、GUID 主键、Run/S&P 归一', () => {
    const qso = n1mm.parseContact({contactinfo: {
        app: 'TR4W',
        contestname: 'CQ WW DX CW',
        contestnr: '3',
        timestamp: '2026-11-28 13:39:48',
        mycall: 'BG7ABC/P',
        band: '14',
        mode: 'USB',
        rxfreq: '1420100',
        txfreq: '1420100',
        operator: 'BG7ABC',
        call: 'W1AW',
        countryprefix: 'W',
        wpxprefix: 'W1AW',
        stationprefix: 'W1AW',
        continent: 'NA',
        snt: '599',
        rcv: '579',
        sntnr: '123',
        rcvnr: '',
        gridsquare: '',
        exchange1: '599 012 B',
        // TR4W Issue 262：section 填的是 QTHString 而不是真正的 section。
        section: 'Connecticut',
        comment: '',
        qth: 'Connecticut',
        name: '',
        power: '',
        zone: '5',
        ismultiplier1: '1',
        ismultiplier2: '0',
        ismultiplier3: '0',
        points: '3',
        radionr: '1',
        IsRunQSO: '1',
        StationName: 'DESKTOP-TR4W',
        ID: '2a844e5f-5d9b-4c91-9d5d-0f1e2d3c4b5a',
        IsClaimedQso: '1'
    }}, NOW);
    assert.equal(qso.source, 'TR4W');
    assert.equal(qso.band, '20m');
    assert.equal(qso.freqKhz, 14201);
    assert.equal(qso.mode, 'USB');
    assert.equal(qso.rawId, '2a844e5f-5d9b-4c91-9d5d-0f1e2d3c4b5a');
    assert.equal(qso.exchange, '599 012 B');
    assert.equal(qso.isRun, 1);
    assert.equal(qso.isBusted, 0);
    assert.equal(qso.isMult, true);
    assert.equal(qso.stationName, 'DESKTOP-TR4W');
    assert.equal(qso.ts, '2026-11-28T13:39:48.000Z');
});

test('TR4W S&P 与 skipped（IsClaimedQso=0）归一为 isRun=0 / isBusted=1', () => {
    const qso = n1mm.parseContact({contactinfo: {
        app: 'TR4W', call: 'DL1ABC', band: '7', mode: 'CW',
        rxfreq: '7002000', IsRunQSO: '0', IsClaimedQso: '0'
    }}, NOW);
    assert.equal(qso.isRun, 0);
    assert.equal(qso.isBusted, 1);
});

test('TR4W RadioInfo：席位字段取标准名', () => {
    const radio = n1mm.parseRadio({RadioInfo: {
        app: 'TR4W',
        StationName: 'DESKTOP-TR4W',
        RadioNr: '2',
        Freq: '2102500',
        TXFreq: '2102500',
        Mode: 'CW',
        OpCall: 'BG7ABC',
        IsRunning: 'True',
        IsTransmitting: 'False',
        IsSplit: 'False',
        ActiveRadioNr: '2',
        RadioName: 'TS-590',
        IsConnected: 'True'
    }}, NOW);
    assert.equal(radio.source, 'TR4W');
    assert.equal(radio.stationName, 'DESKTOP-TR4W');
    assert.equal(radio.radioNr, '2');
    assert.equal(radio.freqKhz, 21025);
    assert.equal(radio.radioName, 'TS-590');
    assert.equal(radio.isRunning, true);
});

test('TR4W dynamicresults：属性式 total 汇总与 class 声明均可消费', () => {
    const result = n1mm.normalize({dynamicresults: {
        soft: 'TR4W',
        contest: 'CQ WW DX CW',
        // TR4W 也发 <class ops=... transmitter=...>（源码 SendScore 实证）。
        class: {$: {ops: 'SINGLE-OP', mode: 'MIXED', power: 'HIGH', transmitter: 'ONE'}},
        total: '2',
        multiplier: '1',
        breakdown: [
            {$: {}, qso: [{$: {band: 'total', mode: 'ALL'}, _: '2'}],
                mult: [{$: {band: '15', mode: 'CW'}, _: '1'},
                    {$: {band: 'total', mode: 'ALL', type: 'CTY'}, _: '1'}],
                point: [{$: {band: 'total', mode: 'ALL'}, _: '4'}]},
            {$: {}, calls: []}
        ],
        score: '4',
        timestamp: '2026-11-28 13:39:48'
    }}, NOW);
    assert.equal(result.kind, 'score');
    assert.equal(result.event.source, 'TR4W');
    assert.deepEqual([result.event.qsos, result.event.mults, result.event.points, result.event.score],
        [2, 1, 4, 4]);
    assert.equal(result.contestClass.ops, 'SINGLE-OP');
    assert.equal(result.contestClass.transmitter, 'ONE');
});

/* ---------- DXLog.net（官方文档样本） ---------- */

test('DXLog 原生格式 contactinfo：logger 标源、qsoid 主键、exch1..4 拼 exchange、runqso/xqso 归一', () => {
    const qso = n1mm.parseContact({contactinfo: {
        logger: 'DXLog v4.0.0',
        qsoid: '19',
        contestname: 'ARRL-SS-CW',
        local: 'True',
        timestamp: '2020-01-13 18:28:07',
        mycall: 'SM7IUN',
        band: '3.5',
        mode: 'LSB',
        txfreq: '352376',
        rxfreq: '352376',
        call: 'K1XM',
        operator: 'SM7IUN',
        comment: '',
        exch1: '076',
        exch2: 'B',
        exch3: '54',
        exch4: 'GA',
        nr: '19',
        snt: '57',
        rcv: '59',
        sntnr: '19',
        country: 'K',
        points: '1',
        runqso: 'True',
        stationid: 'SM7IUN_A',
        guid: '11223344556677889900aabbccddeeff'
    }}, NOW);
    assert.equal(qso.source, 'DXLog v4.0.0');
    assert.equal(qso.rawId, '19');
    assert.equal(qso.band, '80m');
    assert.equal(qso.freqKhz, 3523.76);
    assert.equal(qso.exchange, '076 B 54 GA');
    assert.equal(qso.isRun, 1);
    assert.equal(qso.isBusted, 0);
    assert.equal(qso.stationName, 'SM7IUN_A');
});

test('DXLog 原生格式 xqso=True 判废；缺 qsoid 时退到 guid', () => {
    const qso = n1mm.parseContact({contactinfo: {
        logger: 'DXLog v4.0.0',
        xqso: 'True',
        call: 'K1XM', band: '7', mode: 'CW', rxfreq: '704000',
        timestamp: '2020-01-13 18:28:07',
        guid: 'aabbccddeeff00112233445566778899'
    }}, NOW);
    assert.equal(qso.isBusted, 1);
    assert.equal(qso.rawId, 'aabbccddeeff00112233445566778899');
});

test('DXLog 原生 contactdelete 只带 qsoid 也能定位删除', () => {
    const result = n1mm.normalize({contactdelete: {qsoid: '19'}}, NOW);
    assert.equal(result.kind, 'delete');
    assert.equal(result.event.rawId, '19');
});

test('DXLog "Use N1MM QSO format"：exchange1 恒空，band 可能用逗号小数', () => {
    const qso = n1mm.parseContact({contactinfo: {
        app: 'N1MM',
        contestname: 'ARRL-SS-CW',
        timestamp: '2026-08-06 05:35:05',
        mycall: 'SM7IUN',
        band: '21',
        mode: 'LSB',
        rxfreq: '2103200',
        call: 'K1XM',
        snt: '59',
        rcv: '57',
        sntnr: '19',
        exchange1: '',
        points: '1',
        StationName: 'SM7IUN_A',
        ID: '71295a0f059402775c29902f7d79040a',
        run1run2: '1'
    }}, NOW);
    assert.equal(qso.band, '15m');
    assert.equal(qso.freqKhz, 21032);
    assert.equal(qso.rawId, '71295a0f059402775c29902f7d79040a');
    assert.equal(qso.stationName, 'SM7IUN_A');
    // N1MM 格式刻意丢掉 exch 内容（官方文档：只在 CabrilloString 里给全文），
    // exchange 允许为空，推荐站点用 DXLog 原生格式。
    assert.equal(qso.exchange, '');
    assert.equal(qso.isRun, 0);
});

test('DXLog N1MM 格式 band=3,5 逗号小数归一为 80m', () => {
    const qso = n1mm.parseContact({contactinfo: {
        app: 'N1MM', call: 'K1XM', band: '3,5', mode: 'LSB', rxfreq: '352376'
    }}, NOW);
    assert.equal(qso.band, '80m');
});

test('DXLog RadioInfo：小写字段、Station 代替 StationName、Technique 透传', () => {
    const radio = n1mm.parseRadio({RadioInfo: {
        app: 'DXLog',
        radioNr: '1',
        freq: '704000',
        txfreq: '704000',
        station: 'STN1',
        mode: 'CW',
        opcall: 'K1XM',
        technique: 'SO2R',
        stationType: 'HQ',
        InactiveFreq: '1400000'
    }}, NOW);
    assert.equal(radio.source, 'DXLog');
    assert.equal(radio.stationName, 'STN1');
    assert.equal(radio.radioNr, '1');
    assert.equal(radio.freqKhz, 7040);
    assert.equal(radio.opCall, 'K1XM');
    assert.equal(radio.technique, 'SO2R');
    assert.equal(radio.stationType, 'HQ');
});

/* ---------- HRD Logbook（官方口径为 N1MM XML contactinfo，字段精简） ---------- */

test('HRD 精简 contactinfo：缺 ID 用可重复组合键，重投不产生新行', () => {
    const payload = {contactinfo: {
        app: 'N1MM',
        call: 'ON5MB',
        band: '20',
        mode: 'FT8',
        rxfreq: '14074000',
        timestamp: '2026-12-13 09:30:00',
        mycall: 'N0CALL',
        snt: '529',
        rcv: '-07',
        operator: 'N0CALL'
    }};
    const first = n1mm.parseContact(payload, NOW);
    const second = n1mm.parseContact(payload, NOW);
    assert.equal(first.rawId, 'ON5MB|2026-12-13T09:30:00.000Z|20|FT8');
    assert.equal(first.n1mmId, second.n1mmId);
    assert.equal(first.band, '20m');
    assert.equal(first.freqKhz, 14074);
});

test('时间戳冒号前后夹带多余空格仍能解析（官方样本 16 :43:38 异常写法）', () => {
    const qso = n1mm.parseContact({contactinfo: {
        call: 'K1ABC', band: '20', mode: 'CW', rxfreq: '14025000',
        timestamp: '2020-01-17 16 :43:38'
    }}, NOW);
    assert.equal(qso.ts, '2020-01-17T16:43:38.000Z');
});

/* ---------- 来源标记 source 的持久化 ---------- */

test('qsos.source 落库：VALUES 带软件名，重发报文覆盖旧值，缺省写 NULL', () => {
    const base = {n1mmId: '1', ts: 't', mycall: '', operator: '', call: 'K1',
        band: '20', freqKhz: 14074, mode: 'CW', rstSnt: '', rstRcv: '', exchange: '',
        grid: '', country: '', continent: '', zone: '', points: 1, isMult: true,
        contest: '', radioNr: '2', stationName: ''};
    const sql = storage.qso.upsert({...base, source: "DXLog v4.0.0"});
    assert.match(sql, /INSERT INTO qsos \(.*coord_accuracy, source\) VALUES/);
    assert.match(sql, /'DXLog v4\.0\.0'\) ON CONFLICT\(n1mm_id\)/);
    assert.match(sql, /source=excluded\.source/);
    assert.match(storage.qso.upsert(base), /NULL, NULL, NULL, NULL, NULL\) ON CONFLICT\(n1mm_id\)/);
});

test('radio_state/score_state 的 source 随状态写入', () => {
    const radioSql = storage.n1mm.radioUpsert({seat: 'LOCAL:1', radioNr: '1', instance: 'LOCAL',
        ts: '2026-12-13T12:00:00.000Z', freqKhz: 14025, mode: 'CW', isRunning: true, source: 'TR4W'});
    assert.match(radioSql, /function_key_caption, source\) VALUES/);
    assert.match(radioSql, /'TR4W'\);$/);
    const scoreSql = storage.n1mm.scoreUpsert({ts: 't', contest: 'CQWW', qsos: 10, mults: 4,
        points: 30, score: 120, source: 'HRD Logbook'});
    assert.match(scoreSql, /INSERT OR REPLACE INTO score_state \(id, ts, contest, qsos, mults, points, score, source\)/);
    assert.match(scoreSql, /'HRD Logbook'\);$/);
});

test('stateQuery 带回 source，restore 把它写回内存状态', () => {
    const sql = storage.n1mm.stateQuery();
    assert.match(sql, /function_key_caption, source FROM radio_state/);
    assert.match(sql, /score, NULL, source FROM score_state/);
    class Ctx {
        constructor() { this.values = {}; }
        get(k) { return this.values[k]; }
        set(k, v) { this.values[k] = v; }
    }
    const ctx = new Ctx();
    const restored = ingestApi.restore(ctx, [
        {kind: 'radio', id: 'LOCAL:1', radio_nr: '1', instance: 'LOCAL',
            ts: '2026-12-13T12:00:00.000Z', freq_khz: 14025, tx_freq_khz: 14025, mode: 'CW',
            is_running: 1, is_transmitting: 0, is_split: 0, op_call: 'OP', radio_name: '',
            station_name: '', function_key_caption: null, source: 'TR4W'},
        {kind: 'score', id: 'live', ts: '2026-12-13T12:00:00.000Z', contest: 'CQWW',
            qsos: 10, mults: 4, points: 30, score: 120, source: 'DXLog v4.0.0'}
    ], NOW);
    assert.equal(restored, true);
    assert.equal(ctx.get('radioState').source, 'TR4W');
    assert.equal(ctx.get('scoreState').source, 'DXLog v4.0.0');
});

test('旧库迁移：checkStatsColumns 覆盖 score_state，migrateStatsColumns 补齐三表 source 列', () => {
    assert.match(storage.schema.checkStatsColumns(), /pragma_table_info\('score_state'\)/);
    const stmts = storage.schema.migrateStatsColumns([
        {t: 'qsos', col: 'id'},
        {t: 'radio_state', col: 'seat'},
        {t: 'score_state', col: 'id'},
        {t: 'qrz_calls', col: 'call'}
    ]);
    assert.ok(stmts.includes('ALTER TABLE qsos ADD COLUMN source TEXT'), stmts.join('|'));
    assert.ok(stmts.includes('ALTER TABLE radio_state ADD COLUMN source TEXT'), stmts.join('|'));
    assert.ok(stmts.includes('ALTER TABLE score_state ADD COLUMN source TEXT'), stmts.join('|'));
    // 目标列齐全时不再发 ALTER（幂等）。
    assert.deepEqual(storage.schema.migrateStatsColumns([
        {t: 'qsos', col: 'is_run'}, {t: 'qsos', col: 'is_busted'},
        {t: 'qsos', col: 'coord_source'}, {t: 'qsos', col: 'coord_accuracy'},
        {t: 'qsos', col: 'source'},
        {t: 'radio_state', col: 'function_key_caption'}, {t: 'radio_state', col: 'source'},
        {t: 'score_state', col: 'source'}, {t: 'qrz_calls', col: 'source'}
    ]), []);
});

/* ---------- 共存仲裁：防止同时开两家日志软件 ---------- */

function coexistCtx() {
    const store = {};
    return {get: k => store[k], set: (k, v) => { store[k] = v; }};
}

// xml2js explicitArray 开时的数组形态（关时的对象形态由本文件其余 fixture 覆盖）。
function familyPacket(root, field, value) {
    return {[root]: [{[field]: [value]}]};
}

test('谱系归一：去版本号统一四大谱系，缺字段算未知不参与仲裁', () => {
    assert.equal(coexist.packetFamily(familyPacket('contactinfo', 'app', 'TR4W')), 'TR4W');
    assert.equal(coexist.packetFamily(familyPacket('contactinfo', 'logger', 'DXLog v4.0.0')), 'DXLog');
    assert.equal(coexist.packetFamily(familyPacket('radioinfo', 'app', 'N1MM')), 'N1MM');
    assert.equal(coexist.packetFamily(familyPacket('dynamicresults', 'soft', 'HRD Logbook')), 'HRD');
    assert.equal(coexist.packetFamily({contactinfo: [{}]}), '');
    assert.equal(coexist.packetFamily({mystery: [{}]}), '');
    assert.equal(coexist.packetFamily(null), '');
});

test('exclusive（默认）：先发者独占，第二家的报文被拦下并计数', () => {
    const ctx = coexistCtx();
    const t = +NOW;
    const a = coexist.observe(ctx, 'TR4W', t, 'exclusive');
    assert.deepEqual([a.accept, a.primary, a.conflict], [true, 'TR4W', []]);
    const b = coexist.observe(ctx, 'DXLog', t + 1000, 'exclusive');
    assert.deepEqual([b.accept, b.primary, b.conflict], [false, 'TR4W', ['DXLog']]);
    assert.deepEqual([b.changed, b.notify], [true, true]);
    // 冲突持续中事件按 5s 节流，不看被拦计数逐包刷屏。
    const c = coexist.observe(ctx, 'DXLog', t + 2000, 'exclusive');
    assert.deepEqual([c.accept, c.changed, c.notify], [false, false, false]);
    const st = coexist.status(ctx, t + 2000, 'exclusive');
    assert.equal(st.type, 'loggerCoexist');
    assert.equal(st.primary, 'TR4W');
    assert.deepEqual(st.conflict, ['DXLog']);
    assert.equal(st.sources.find(s => s.name === 'DXLog').rejected, 2);
});

test('alert 模式：照常放行入库，但冲突与状态照常上报', () => {
    const ctx = coexistCtx();
    assert.equal(coexist.observe(ctx, 'N1MM', +NOW, 'alert').accept, true);
    const b = coexist.observe(ctx, 'TR4W', +NOW + 1000, 'alert');
    assert.deepEqual([b.accept, b.mode, b.conflict], [true, 'alert', ['TR4W']]);
    assert.equal(coexist.status(ctx, +NOW + 1000, 'alert').mode, 'alert');
});

test('主源交接与冲突解除：主源静默超时后由仍在发的接管，多余的关掉后清空', () => {
    const ctx = coexistCtx();
    const t = +NOW;
    coexist.observe(ctx, 'TR4W', t, 'exclusive');
    coexist.observe(ctx, 'DXLog', t + 1000, 'exclusive');
    // 操作员关掉 TR4W、DXLog 继续发：超过活跃窗口后 DXLog 接任主源，冲突清零。
    const hand = coexist.observe(ctx, 'DXLog', t + coexist.ACTIVE_MS + 1000, 'exclusive');
    assert.deepEqual([hand.accept, hand.primary, hand.conflict], [true, 'DXLog', []]);
    assert.deepEqual([hand.changed, hand.notify], [true, true]);
    // 这时再打开 TR4W——它就成了被拦的“多余一家”。
    const back = coexist.observe(ctx, 'TR4W', t + coexist.ACTIVE_MS + 2000, 'exclusive');
    assert.deepEqual([back.accept, back.conflict], [false, ['TR4W']]);
});

test('同谱系多实例（SO2R/多台电脑同款软件）不算冲突', () => {
    const ctx = coexistCtx();
    assert.equal(coexist.observe(ctx, 'N1MM', +NOW, 'exclusive').accept, true);
    const second = coexist.observe(ctx, 'N1MM', +NOW + 500, 'exclusive');
    assert.deepEqual([second.accept, second.conflict, second.changed], [true, [], false]);
});

test('未知谱系（没有 app/logger/soft 字段）永不拦截', () => {
    const ctx = coexistCtx();
    coexist.observe(ctx, 'TR4W', +NOW, 'exclusive');
    const unknown = coexist.observe(ctx, '', +NOW + 1000, 'exclusive');
    assert.deepEqual([unknown.accept, unknown.conflict], [true, []]);
    // 未知谱系也不抢占主源、不进 sources 清单。
    assert.equal(coexist.status(ctx, +NOW + 1000, 'exclusive').primary, 'TR4W');
});
