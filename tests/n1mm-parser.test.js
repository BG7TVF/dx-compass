'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const n1mm = require('../lib/qsos/n1mm.js');
const derive = require('../lib/qsos/derive.js');
const qsoApi = require('../lib/qsos/service.js');

const NOW = new Date('2026-11-08T12:34:00.000Z');

test('contactinfo 容忍小写字段、数组/标量混用与缺失字段', () => {
    const payload = {contactinfo: {
        id: '42', Call: 'k1abc', BAND: '20', mode: 'CW', rxfreq: '14025000',
        timestamp: '2026-11-08 12:30:00', mycall: 'N0CALL', points: '3'
    }};
    const qso = n1mm.parseContact(payload, NOW);
    assert.equal(qso.call, 'K1ABC');
    assert.equal(qso.n1mmId, 'DXI|LOCAL|42');
    assert.equal(qso.rawId, '42');
    // 入库前 band 统一成米波名；报文里的 20 指 20 米波。
    assert.equal(qso.band, '20m');
    assert.equal(qso.mode, 'CW');
    assert.equal(qso.freqKhz, 14025);
    assert.equal(qso.ts, '2026-11-08T12:30:00.000Z');
    assert.equal(qso.points, 3);
    assert.equal(qso.isMult, false);
    assert.equal(qso.grid, '');
    assert.equal(qso.lat, null);
});

test('N1MM 的 band 字段按兆赫数值换算成米波名', () => {
    const make = band => n1mm.parseContact({contactinfo: {
        ID: '1', call: 'JA1XX', band, mode: 'CW', rxfreq: '21013000'
    }}, NOW).band;
    assert.equal(make('21'), '15m');
    assert.equal(make('14'), '20m');
    assert.equal(make('7'), '40m');
    assert.equal(make('3.5'), '80m');
    assert.equal(make('28'), '10m');
    // 已经是米波名的写法保持幂等。
    assert.equal(make('15M'), '15m');
});

test('频率单位兼容 Hz / 10 Hz / kHz', () => {
    assert.equal(n1mm.toKhz('14025000'), 14025);
    assert.equal(n1mm.toKhz('1407400'), 14074);
    assert.equal(n1mm.toKhz('14074'), 14074);
    assert.equal(n1mm.toKhz('14.074'), 14074);
    assert.equal(n1mm.toKhz(''), null);
    assert.equal(n1mm.toKhz('abc'), null);
});

test('大小写不一致的根节点仍能识别', () => {
    assert.equal(n1mm.routeContact({CONTACTINFO: {call: 'K1ABC'}}), 'contactinfo');
    const radio = n1mm.parseRadio({radioinfo: {radionr: '2', freq: '14025000',
        mode: 'CW', isrunning: 'true'}}, NOW);
    assert.equal(radio.radioNr, '2');
    assert.equal(radio.freqKhz, 14025);
    assert.equal(radio.isRunning, true);
    const score = n1mm.parseScore({DynamicResults: {contest: ['CQWW'], score: ['10']}}, NOW);
    assert.equal(score.contest, 'CQWW');
    assert.equal(score.score, 10);
});

test('contactdelete 归一化为删除事件', () => {
    const result = n1mm.normalize({contactdelete: {ID: '{A-1}', call: 'k1abc'}}, NOW);
    assert.equal(result.kind, 'delete');
    assert.equal(result.event.rawId, '{A-1}');
    assert.equal(result.event.id, 'DXI|LOCAL|{A-1}');
    assert.equal(result.event.call, 'K1ABC');
    assert.match(result.event.qso.n1mmId, /A-1/);
});

test('分数报文遍历全部 breakdown，而不是只看第一条', () => {
    const score = n1mm.parseScore({dynamicresults: {
        contest: ['CQ WW CW'], score: ['1000'],
        breakdown: [
            {$: {band: '20'}, qso: [{$: {band: '20', mode: 'CW'}, _: '9'}]},
            {$: {band: 'total'}, qso: [{$: {band: 'total', mode: 'ALL'}, _: '12'}],
                mult: [{$: {band: 'total', mode: 'ALL'}, _: '5'}],
                points: [{$: {band: 'total', mode: 'ALL'}, _: '36'}]}
        ]
    }}, NOW);
    assert.deepEqual([score.qsos, score.mults, score.points, score.score], [12, 5, 36, 1000]);
});

test('总乘数按 type 求和，点数读取 N1MM 的单数 point 标签', () => {
    const score = n1mm.parseScore({dynamicresults: {
        contest: ['CQ-WW-CW'], score: ['34668'],
        breakdown: [{
            qso: [{$: {band: 'total', mode: 'ALL'}, _: '368'}],
            mult: [
                {$: {band: 'total', mode: 'ALL', type: 'zone'}, _: '26'},
                {$: {band: 'total', mode: 'ALL', type: 'country'}, _: '28'}
            ],
            point: [{$: {band: 'total', mode: 'ALL'}, _: '642'}]
        }]
    }}, NOW);
    assert.deepEqual([score.qsos, score.mults, score.points], [368, 54, 642]);
});

test('未知或空包返回 unknown，不抛异常', () => {
    assert.equal(n1mm.normalize(null, NOW).kind, 'unknown');
    assert.equal(n1mm.normalize({hello: 'world'}, NOW).kind, 'unknown');
    assert.equal(n1mm.normalize({contactinfo: {}}, NOW).kind, 'unknown');
    assert.equal(n1mm.normalize({contactdelete: {}}, NOW).kind, 'unknown');
});

/* 竞赛组别优先取报文声明的 <class ops × transmitter>，拓扑推断只在没有声明时兜底。 */
const CLASS_PACKET = '<class power="HIGH" assisted="ASSISTED" transmitter="TWO" '
    + 'ops="MULTI-OP" bands="ALL" mode="SSB" overlay="N/A" station="FIXED" ></class>';

test('parseContestClass 从报文原文摘出 ops 与 transmitter', () => {
    const declared = n1mm.parseContestClass(CLASS_PACKET);
    assert.equal(declared.ops, 'MULTI-OP');
    assert.equal(declared.transmitter, 'TWO');
    assert.equal(declared.mode, 'SSB');
    assert.equal(n1mm.parseContestClass(Buffer.from(CLASS_PACKET)).transmitter, 'TWO');
    assert.equal(n1mm.parseContestClass('<contactinfo><call>BD1ABC</call></contactinfo>'), null);
    assert.equal(n1mm.parseContestClass(null), null);
});

test('parseContestClass 兼容 xml 节点解析出的对象形态', () => {
    const declared = n1mm.parseContestClass(
        {session: {class: [{$: {Ops: 'SINGLE-OP', transmitter: 'two'}}]}});
    assert.equal(declared.ops, 'SINGLE-OP');
    assert.equal(declared.transmitter, 'TWO');
    // 名字叫 class 但没有 ops / transmitter 的节点不算组别声明。
    assert.equal(n1mm.parseContestClass({row: {class: [{$: {name: 'x'}}]}}), null);
});

test('单独的 <class> 报文归一化成 class 事件', () => {
    const result = n1mm.normalize(CLASS_PACKET, NOW);
    assert.equal(result.kind, 'class');
    assert.equal(result.error, undefined);
    assert.equal(result.event.type, 'class');
    assert.equal(result.event.ops, 'MULTI-OP');
    assert.equal(result.event.transmitter, 'TWO');
});

test('组别由 ops × transmitter 组合判定', () => {
    const cases = [
        ['MULTI-OP', 'MULTI', 'MM'],
        ['MULTI-OP', 'TWO', 'M2'],
        ['MULTI-OP', 'ONE', 'MS'],
        ['MULTI-OP', 'SWITCHING', 'MS'],
        ['SINGLE-OP', 'TWO', 'SO2R'],
        ['SINGLE-OP', 'ONE', 'SO1R'],
        ['SINGLE-OP', 'N/A', 'SO1R'],
        ['SINGLE-OP', '', 'SO1R'],
        // 组合写法（Cabrillo <category-multi> 口径）也要认。
        ['MULTI-TWO', '', 'M2'],
        ['MULTI-ONE', '', 'MS'],
        ['MULTI-MULTI', '', 'MM'],
        ['SINGLE-ONE', '', 'SO1R']
    ];
    for (const [ops, transmitter, want] of cases) {
        assert.equal(derive.categoryFromDeclared({ops, transmitter}), want, `${ops}/${transmitter}`);
    }
    // 判读不明的写法交回拓扑推断，不能瞎猜成 MM。
    assert.equal(derive.categoryFromDeclared({ops: 'MULTI-OP', transmitter: ''}), '');
    assert.equal(derive.categoryFromDeclared({ops: 'CHECKLOG', transmitter: 'TWO'}), '');
    assert.equal(derive.categoryFromDeclared({ops: '', transmitter: ''}), '');
    assert.equal(derive.categoryFromDeclared(null), '');
});

test('UDP 直收的 <class> 报文经 logRawN1mm 写入画像，组别不再靠拓扑反推', () => {
    class Context {
        constructor() { this.values = {}; }
        get(k) { return this.values[k]; }
        set(k, v) { this.values[k] = v; }
    }
    const ctx = new Context();
    // 单席位、单操作员，拓扑只会推出 SO1R；报文声明 MULTI-OP × TWO 应判成 M2。
    qsoApi.logRawN1mm(ctx, {raw: Buffer.from(CLASS_PACKET), ip: '127.0.0.1', port: 12060});
    const profile = derive.profile(ctx);
    assert.equal(profile.category, 'M2');
    assert.equal(profile.categorySource, 'class');
    // 功率组别同样取自 <class power="HIGH">，与可通研判的 50W 标称无关。
    assert.equal(profile.powerClass, 'HP');
    assert.equal(profile.txPowerW, undefined);
});

test('功率组别只认 <class power> 声明，不从瓦特数反推', () => {
    const cases = [
        ['HIGH', 'HP'], ['QRO', 'HP'], ['FULL', 'HP'], ['C', 'HP'], ['HP', 'HP'],
        ['LOW', 'LP'], ['B', 'LP'], ['LP', 'LP'],
        ['QRP', 'QRP'], ['A', 'QRP'],
        ['N/A', 'UNKNOWN'], ['', 'UNKNOWN'], ['MYSTERY', 'UNKNOWN']
    ];
    for (const [power, want] of cases) {
        assert.equal(derive.powerClassFromDeclared({power}), want, power);
    }
    assert.equal(derive.powerClassFromDeclared(null), 'UNKNOWN');
});

test('只有 <class power> 能判出组别时也记录声明', () => {
    class Context {
        constructor() { this.values = {}; }
        get(k) { return this.values[k]; }
        set(k, v) { this.values[k] = v; }
    }
    const ctx = new Context();
    // ops 明确但 transmitter 缺省：组别判不出，功率组别仍要落进画像。
    qsoApi.logRawN1mm(ctx, {
        raw: '<class power="QRP" ops="SINGLE-OP" ></class>', ip: '127.0.0.1', port: 12060
    });
    const profile = derive.profile(ctx);
    assert.equal(profile.powerClass, 'QRP');
    assert.equal(profile.category, 'SO1R');
});
