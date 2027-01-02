'use strict';

/**
 * OP 页面「频率联动」开关与波段提示回归。
 *
 * 现场两个问题都在 OP 页：
 *   1. 频率联动开关点了不生效——页面把操作员名读成 `state.station...`，
 *      而 OP 页的 state 里没有 station 键，点击在发请求之前就抛 TypeError，
 *      被 catch 当成保存失败，勾选立刻弹回去，服务端永远收不到开关。
 *   2. 电台频率与波段对不上时提示有误——页面用大屏的粗分桶 bandOf
 *      （≥30MHz 一律 VHF、表外频率算进相邻波段）显示波段，而频率联动、
 *      天线切换与 route 校验用的是服务端 lib/radio/bands.js 的 kHz 表，
 *      两边结论不一致。
 *
 * 前端没有 DOM 测试环境：这里把页面里真实的 applyBandLink / bandLinkOperator
 * 源码抽出来，注入最小 DOM 桩与假服务端跑；服务端侧用假电台 + 假切换器
 * 验证开关落库、换频段下发链路仍是既有契约，说明问题只在前端。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const storage = require('../lib/storage');
const ownership = require('../lib/devices/ownership.js');
const commands = require('../lib/devices/commands.js');
const service = require('../lib/devices/service.js');
const bandLink = require('../lib/devices/band-link.js');

const ROOT = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(ROOT, 'public/js/pages/op-page.mjs'), 'utf8');
const i18n = fs.readFileSync(path.join(ROOT, 'public/js/i18n.js'), 'utf8');

function block(text, start, end) {
    const from = text.indexOf(start);
    assert.ok(from >= 0, 'missing ' + start);
    const to = text.indexOf(end, from + start.length);
    assert.ok(to > from, 'missing end of ' + start);
    return text.slice(from + start.length, to);
}

/** 抽一整个函数声明（从 signature 到下一个函数的起点）。 */
function fnSource(text, signature, nextMarker) {
    const from = text.indexOf(signature);
    assert.ok(from >= 0, 'missing ' + signature);
    const to = text.indexOf(nextMarker, from + signature.length);
    assert.ok(to > from, 'missing end of ' + signature);
    return text.slice(from, to);
}

/* ---------------- 前端：把页面里真实的两段函数抽出来跑 ---------------- */

const SEAT_OPERATOR_SRC = () => fnSource(page, 'function bandLinkOperator(seat) {', '\n    async function applyBandLink');
const APPLY_SRC = () => fnSource(page, 'async function applyBandLink(want) {', '\n    function compassTicks()');

function buildBandLinkOperator(choices) {
    return new Function('seatChoices', `${SEAT_OPERATOR_SRC()}\nreturn bandLinkOperator;`)(() => choices);
}

function fakeDom() {
    const body = {dataset: {}, closest: () => null};
    const toggle = {checked: false, parentElement: {dataset: {}}};
    const note = {className: '', textContent: ''};
    const nodes = {'#opStationBody': body, '#opBandLink': toggle, '#opStationNote': note};
    const $ = selector => nodes[selector] || null;
    return {$, body, toggle, note};
}

function buildApply({dom, seat, operator, setBandLink, loadDevices, translate}) {
    const bandLinkOperator = buildBandLinkOperator([{value: seat, operator}]);
    return new Function(
        '$', 'setBandLink', 'stationSeatKey', 'bandLinkOperator', 't', 'loadDevices',
        `${APPLY_SRC()}\nreturn applyBandLink;`
    )(dom.$, setBandLink, () => seat, bandLinkOperator,
        translate || (key => key), loadDevices || (async () => {}));
}

test('频率联动开关：点一下会真的把开关写到服务端，不再原地弹回', async () => {
    const dom = fakeDom();
    const calls = [];
    const applied = [];
    dom.toggle.checked = true;
    const applyBandLink = buildApply({
        dom,
        seat: 'S1',
        operator: 'BG7TV',
        setBandLink: async (...args) => {
            calls.push(args);
            return {ok: true, seat: 'S1', enabled: true};
        },
        loadDevices: async () => { applied.push('load'); }
    });
    await applyBandLink(true);

    assert.deepEqual(calls, [['S1', true, {operator: 'BG7TV'}]],
        '开关必须带着席位与操作员名发到 /api/devices，而不是在本地被吞掉');
    assert.equal(dom.toggle.checked, true, '服务端接受后勾选保持');
    assert.equal(dom.note.textContent, '', '成功时不得写失败提示');
    assert.deepEqual(applied, ['load'], '成功后要重拉快照，让其它席位看到开关状态');
    assert.equal(dom.body.dataset.busy, undefined, '忙碌标记必须清掉，否则开关永久禁用');
    assert.equal(dom.toggle.parentElement.dataset.busy, undefined);
});

test('频率联动开关：服务端拒绝才回退勾选并给出失败提示', async () => {
    const dom = fakeDom();
    dom.toggle.checked = true;
    const applyBandLink = buildApply({
        dom,
        seat: 'S1',
        operator: '',
        setBandLink: async () => { throw new Error('HTTP 400'); }
    });
    await applyBandLink(true);
    assert.equal(dom.toggle.checked, false, '保存失败要退回原状态');
    assert.equal(dom.note.textContent, 'op.station.linkFailed');
    assert.match(dom.note.className, /bad/);
});

test('频率联动开关：操作员名取自席位计划，页面不再读不存在的 state.station', () => {
    assert.ok(!page.includes('state.station.'),
        'OP 页 state 没有 station 键，读它会让每次点击都在发请求前抛错');
    const bandLinkOperator = buildBandLinkOperator([
        {value: 'S1', operator: 'BG7TV'},
        {value: 'S2', operator: ''}
    ]);
    assert.equal(bandLinkOperator('S1'), 'BG7TV');
    assert.equal(bandLinkOperator('S2'), '');
    assert.equal(bandLinkOperator('S9'), '', '未知席位不给操作员名，也不抛错');
});

/* ---------------- 服务端：假电台 + 假切换器 ---------------- */

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function deviceRow(overrides) {
    return Object.assign({
        kind: 'device',
        id: 'dev-1',
        name: 'Device 1',
        type: 'antenna',
        parent_id: null,
        bands: '20m',
        install_offset_deg: 0,
        travel_timeout_sec: 120,
        notes: '',
        created_ts: '2026-01-01T00:00:00.000Z',
        updated_ts: '2026-01-01T00:00:00.000Z'
    }, overrides || {});
}

function rfRow(aDevice, aPort, bDevice, bPort) {
    const swap = aDevice > bDevice || (aDevice === bDevice && aPort > bPort);
    const link = swap
        ? {a_device: bDevice, a_port: bPort, b_device: aDevice, b_port: aPort}
        : {a_device: aDevice, a_port: aPort, b_device: bDevice, b_port: bPort};
    link.link_id = 'rf:' + link.a_device + ':' + link.a_port + '~' + link.b_device + ':' + link.b_port;
    return Object.assign({kind: 'rf', id: link.link_id}, link,
        {created_ts: '2026-01-01T00:00:00.000Z'});
}

function fakeStation() {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        deviceRow({
            id: 'radio-1', name: 'radio-1', type: 'radio', bands: '', travel_timeout_sec: 0,
            config_json: JSON.stringify({computer: 'PC-A', model: 'IC-7610', seat: 1})
        }),
        deviceRow({
            id: 'matrix-1', name: 'matrix-1', type: 'matrix', bands: '',
            config_json: JSON.stringify({
                in_count: 1, out_count: 2, relay_url: 'http://relay.local/out',
                channels: {'in1:out1': 1, 'in1:out2': 2}
            })
        }),
        deviceRow({id: 'ant-20', name: '20m Yagi', type: 'antenna', bands: '20m'}),
        deviceRow({id: 'ant-40', name: '40m Dipole', type: 'antenna', bands: '40m'}),
        rfRow('radio-1', 'out', 'matrix-1', 'in1'),
        rfRow('matrix-1', 'out1', 'ant-20', 'in'),
        rfRow('matrix-1', 'out2', 'ant-40', 'in')
    ];
    const radio = (freqKhz) => ({
        ts: now.toISOString(),
        computerName: 'pc-a',
        radioName: 'IC-7610',
        freqKhz,
        mode: 'CW',
        opCall: 'BG7TV',
        isTransmitting: false
    });
    return {now, rows, radio};
}

test('假电台：波段判定来自服务端 kHz 表，开关按稳定席位键落库', () => {
    const station = fakeStation();
    const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
    const project = freqKhz => {
        globalCtx.set('radioStates', {'PC-A:1': station.radio(freqKhz)});
        return ownership.project({
            devices: station.rows.filter(row => row.kind === 'device').map(row =>
                storage.devices.toDevice(row)),
            links: station.rows.filter(row => row.kind === 'rf'),
            radioStates: globalCtx.get('radioStates'),
            now: station.now
        });
    };

    assert.equal(project(14020).by_seat.S1.band, '20m');
    // 表外频率：服务端不给波段，联动与 route 的波段校验就都不动手。
    assert.equal(project(21470).by_seat.S1.band, '');
    assert.equal(project(50150).by_seat.S1.band, '6m', '6m 必须是 6m，不能被粗分桶折成 VHF');
});

test('假电台：换频段后频率联动仍按席位下发天线（服务端契约未变）', async () => {
    commands.resetForTests();
    const selects = [];
    // 继电器矩阵走 'select' transport；两个都接上，避免型号协议差异影响用例。
    commands.setTransports({
        select: async item => { selects.push(item); return {ok: true}; },
        switchSelect: async item => { selects.push(item); return {ok: true}; }
    });

    const station = fakeStation();
    const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
    const at = station.now;

    const opened = await service.handle(globalCtx, station.rows,
        {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, at);
    assert.equal(opened.status, 200);
    assert.equal(opened.payload.enabled, true);
    assert.equal(bandLink.readState(globalCtx).seats.S1.enabled, true, '开关落在 global 的 bandLink 里');
    assert.equal(service.snapshot(globalCtx, station.rows, at).band_link.seats.S1.enabled, true,
        '快照要带开关，界面才能把勾选画回来');

    // 第一次判定：已经在 20m，切到唯一的 20m 天线。
    const first = await service.bandLinkTick(globalCtx, station.rows, at);
    assert.equal(first.actions.length, 1);
    assert.equal(first.actions[0].antenna_id, 'ant-20');
    assert.equal(first.actions[0].reason, 'single-band');

    // 同一频段再来一轮：不重复下发。
    const second = await service.bandLinkTick(globalCtx, station.rows,
        new Date(at.getTime() + 3000));
    assert.equal(second.actions.length, 0, '同频段不能反复动天线');

    // 假电台换到 40m：联动把天线跟过去。
    globalCtx.set('radioStates', {'PC-A:1': station.radio(7020)});
    const third = await service.bandLinkTick(globalCtx, station.rows,
        new Date(at.getTime() + 6000));
    assert.equal(third.actions.length, 1);
    assert.equal(third.actions[0].band, '40m');
    assert.equal(third.actions[0].antenna_id, 'ant-40');
    assert.equal(third.actions[0].executed, true);
    assert.ok(selects.length >= 2, '联动切换必须真走切换器下发，不是只改状态');
    assert.equal(service.snapshot(globalCtx, station.rows, at).band_link.seats.S1.last.band, '40m');

    // 关掉开关：状态保留，但不再判定。
    await service.handle(globalCtx, station.rows,
        {action: 'band-link', seat: 'S1', enabled: false}, at);
    globalCtx.set('radioStates', {'PC-A:1': station.radio(14050)});
    const off = await service.bandLinkTick(globalCtx, station.rows,
        new Date(at.getTime() + 9000));
    assert.equal(off.actions.length, 0);
    assert.equal(off.skipped, 'disabled');
    commands.resetForTests();
});

/* ---------------- 波段提示：频率 → 波段只有一张表 ---------------- */

test('波段提示：频率在表外时不编波段，6m/2m/70cm 不折叠成 VHF', async () => {
    const {bandOfKhz} = await import('../public/js/settings-model.mjs');
    const {bandOf: serverBandOf} = require('../lib/radio/bands.js');

    // 表内：界面与后端必须给出同一个波段（只有大小写差异）。
    for (const freqKhz of [1800, 3500, 3800, 5330, 7000, 7100, 10136, 14020, 14200,
        14350, 18100, 21020, 21450, 24900, 28020, 29700, 50150, 54000, 144300, 430000]) {
        assert.equal(bandOfKhz(freqKhz).toLowerCase(), String(serverBandOf(freqKhz)).toLowerCase(),
            `频率 ${freqKhz} kHz 的波段在前后端必须一致`);
    }
    assert.equal(bandOfKhz(50150), '6M');
    assert.equal(bandOfKhz(144300), '2M');
    assert.equal(bandOfKhz(430000), '70CM');

    // 表外：宁可留空，也不能挂一个与频率不符的波段名。
    for (const freqKhz of [0, 100, 5300, 14360, 21470, 45000, 14.074]) {
        assert.equal(bandOfKhz(freqKhz), '', `频率 ${freqKhz} 不在任何波段内，必须返回空串`);
    }

    // 页面不能再退回粗分桶 bandOf（它把 6m 折成 VHF、把 5.3MHz 算成 60m）。
    assert.ok(page.includes('bandOfKhz'), 'OP 页要用共享 kHz 表判波段');
    const withoutHelper = page.replace(/bandOfKhz/g, 'X');
    assert.ok(!/\bbandOf\s*\(/.test(withoutHelper), 'OP 页不得再调用粗分桶 bandOf');
});

test('波段提示：频率表外时联动文案说明「不在已知波段内」，不再一直等判定', () => {
    assert.ok(i18n.includes("'op.station.outOfBand': '当前频率不在已知波段内'"));
    assert.ok(i18n.includes("'op.station.outOfBand': 'Current frequency is outside any known band'"));
    const note = block(page, 'function linkNoteText(entry) {', '\n    function stationMetaCell');
    assert.ok(note.includes("t('op.station.outOfBand')"), '联动结论栏要写清为什么没动作');
    assert.ok(note.indexOf("t('op.station.outOfBand')") < note.indexOf("t('op.station.linkWaiting')"),
        '先判表外频率，再退回「等待频段判定」');

    // 电台报了频率就只按频率算波段；最近一条 QSO 的波段只在完全没有频率时兜底。
    const band = block(page, 'function currentBand() {', '\n    /* A switcher/matrix');
    assert.ok(band.indexOf('bandOfKhz(freqKhz)') > 0, '有频率时按共享 kHz 表判波段');
    assert.ok(band.indexOf('bandOfKhz(freqKhz)') < band.indexOf('lastQsoFor('),
        'QSO 波段只能在没有频率时兜底，不能替电台报一个波段');
});

/* ---------------- 结论栏随当前频率收敛（ISSUE-15-1 / 15-2） ---------------- */

/** 抽出页面真实的 linkNoteText，注入最小依赖跑。 */
function buildLinkNote({freqKhz}) {
    const source = fnSource(page, 'function linkNoteText(entry) {', '\n    function stationMetaCell');
    const radioOf = () => (freqKhz === undefined ? undefined : {freqKhz});
    // 波段表用服务端那一张（linkNoteText 的分支只关心空/非空，表本身另有对账用例）。
    const bandOfKhz = freq => {
        const band = require('../lib/radio/bands.js').bandOf(freq);
        return band ? String(band).toUpperCase() : '';
    };
    /* 切换结论行的格式在 link-notice 里（唯一入口），这里注入真实实现：
     * 结论行写「原 → 目标」，不再自己拼 reason/band。 */
    const notice = require('../public/shared/op/link-notice.mjs');
    return new Function(
        't', 'radioOf', 'stationSeatKey', 'currentSeat', 'bandOfKhz', 'deviceLabel',
        'seatOwnership', 'antSwitchMismatch', 'linkSwitchLine', 'LINK_SWITCH_REASONS',
        `${source}\nreturn linkNoteText;`
    )(
        key => key,
        radioOf,
        () => 'S1',
        () => 'S1',
        bandOfKhz,
        label => label,
        // 这条用例只验波段结论；天线切换未回执的覆盖在 OP 提示用例里。
        () => null,
        () => null,
        notice.linkSwitchLine,
        notice.LINK_SWITCH_REASONS
    );
}

const STALE_20M = {
    seat: 'S1',
    enabled: true,
    last: {reason: 'single-band', band: '20m', antenna_name: '20m Yagi'}
};

test('结论栏：QSY 20m → 21.470（表外）后不再沿用旧波段结论', () => {
    // 表内：旧结论照常显示，确认不是把结论栏整体关掉。
    // 原天线未知（这条 last 没有来源）时降级成「切换到 {目标}」；
    // `t` 是恒等桩，所以这里看到的是键名 + 参数拼接的结果。
    assert.equal(buildLinkNote({freqKhz: 14020})(STALE_20M), 'op.station.linkSwitchTo');
    // 有原天线时写「A → B」，不看 reason、也不重复波段。
    assert.equal(buildLinkNote({freqKhz: 14020})({
        seat: 'S1', enabled: true,
        last: {reason: 'single-band', band: '20m', antenna_name: '20m Yagi',
            from_antenna_name: '40m Dipole'}
    }), '40m Dipole → 20m Yagi');

    // 表外：last 里还是 20m 的结论，但当前频率已经出了已知波段，必须改口。
    assert.equal(buildLinkNote({freqKhz: 21470})(STALE_20M), 'op.station.outOfBand',
        '表外频率要压过 last 里的旧结论');
    assert.equal(buildLinkNote({freqKhz: 5300})(STALE_20M), 'op.station.outOfBand');
});

test('结论栏：频率 0 / 无读数按未上报处理，显示等待判定而不是表外', () => {
    const zero = buildLinkNote({freqKhz: 0});
    const missing = buildLinkNote({freqKhz: undefined});
    assert.equal(zero(STALE_20M), 'op.station.linkWaiting',
        '0 不是表外频率，而是没读数：不猜表外、也不沿用旧结论');
    assert.equal(missing(STALE_20M), 'op.station.linkWaiting');
    assert.equal(zero({seat: 'S1', enabled: true, last: null}), 'op.station.linkWaiting');
    // 关掉开关时结论栏仍然是"已关闭"，不受频率影响。
    assert.equal(zero({seat: 'S1', enabled: false, last: null}), 'op.station.linkOff');
    assert.equal(buildLinkNote({freqKhz: 21470})({seat: 'S1', enabled: false, last: null}),
        'op.station.linkOff');
});
