'use strict';

/**
 * OP 联动改造（席位模型 / 离线门闩 / TX 源 / 链路 DTO / 接管 / 快捷预设）。
 *
 * 这些用例只碰后端领域模块：席位计划、ownership 投影、指令门闩与预设存储，
 * 不启动 Node-RED，也不读写真实 SQLite。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const storage = require('../lib/storage');
const model = require('../lib/devices/model.js');
const ownership = require('../lib/devices/ownership.js');
const runtime = require('../lib/devices/runtime.js');
const commands = require('../lib/devices/commands.js');
const presets = require('../lib/devices/rotator-presets.js');
const service = require('../lib/devices/service.js');

function fakeTransports() {
    commands.resetForTests();
    commands.setTransports({
        rotate: async () => ({ok: true}),
        stop: async () => ({ok: true}),
        select: async () => ({ok: true}),
        switchSelect: async () => ({ok: true}),
        towerHold: async () => ({ok: true}),
        towerRelease: async () => ({ok: true}),
        ampSet: async () => ({ok: true, dispatched: true})
    });
}

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function deviceRow(overrides) {
    const base = {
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
    };
    return Object.assign(base, overrides || {});
}

function device(overrides) {
    return storage.devices.toDevice(deviceRow(overrides));
}

function rfRow(aDevice, aPort, bDevice, bPort) {
    const swap = aDevice > bDevice || (aDevice === bDevice && aPort > bPort);
    const link = swap
        ? {a_device: bDevice, a_port: bPort, b_device: aDevice, b_port: aPort}
        : {a_device: aDevice, a_port: aPort, b_device: bDevice, b_port: bPort};
    link.link_id = 'rf:' + link.a_device + ':' + link.a_port + '~' + link.b_device + ':' + link.b_port;
    return {
        kind: 'rf',
        id: link.link_id,
        link_id: link.link_id,
        a_device: link.a_device,
        a_port: link.a_port,
        b_device: link.b_device,
        b_port: link.b_port,
        created_ts: '2026-01-01T00:00:00.000Z'
    };
}

function radioRow(id, seat, computer, radioName) {
    const config = {computer, model: radioName};
    if (seat !== undefined && seat !== null) config.seat = seat;
    return {
        kind: 'device',
        id,
        name: id,
        type: 'radio',
        parent_id: null,
        bands: '',
        install_offset_deg: 0,
        travel_timeout_sec: 0,
        notes: '',
        config_json: JSON.stringify(config),
        created_ts: '2026-01-01T00:00:00.000Z',
        updated_ts: '2026-01-01T00:00:00.000Z'
    };
}

function radioState(ts, overrides) {
    return Object.assign({
        ts: ts instanceof Date ? ts.toISOString() : ts,
        computerName: 'pc-a',
        radioName: 'IC-7610',
        freqKhz: 14020,
        mode: 'CW',
        isTransmitting: false
    }, overrides || {});
}

test('未绑定电台只生成空席：有号、无 radio_ids、不写回设备，OP 席位表为空', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [radioRow('radio-c', null, 'PC-C', 'FT-817')];
    const devices = rows.map(row => storage.devices.toDevice(row));

    const plan = ownership.seatPlan({devices, radioStates: {}, now});
    assert.equal(plan.seats.length, 1);
    assert.equal(plan.seats[0].no, 1);
    assert.deepEqual(plan.seats[0].radio_ids, []);
    assert.equal(plan.seats[0].placeholder, true);
    assert.deepEqual(plan.seats[0].keys, []);
    // 不自动绑定：radio_to_no 里查不到这台未绑定电台，设备配置也没被写回席位号。
    assert.equal(plan.radio_to_no['radio-c'], undefined);
    assert.equal(devices[0].config.seat, undefined);

    const view = ownership.project({devices, links: [], radioStates: {}, now});
    assert.deepEqual(Object.keys(view.by_seat), []);
});

test('设备电台按 config.seat 归席，席位键由 computer+RadioName 反查', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-a', 2, 'PC-A', 'IC-7610'),
        radioRow('radio-b', 2, 'PC-B', 'FT-817')
    ];
    const devices = rows.map(row => storage.devices.toDevice(row));
    const plan = ownership.seatPlan({
        devices,
        radioStates: {
            'PC-A:1': radioState(now),
            'PC-B:1': radioState(now, {computerName: 'pc-b', radioName: 'FT-817'})
        },
        now
    });
    assert.equal(plan.seats.length, 1);
    assert.equal(plan.seats[0].no, 2);
    assert.deepEqual(plan.seats[0].radio_ids, ['radio-a', 'radio-b']);
    assert.deepEqual(plan.seats[0].keys.sort(), ['PC-A:1', 'PC-B:1']);
    assert.equal(plan.radio_to_no['radio-a'], 2);
});

test('一席最多 2 台电台：第三台同号被拒绝，两台合法', () => {
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1})}),
        device({id: 'radio-2', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1})})
    ];
    const ok = model.normalizeDevice({
        type: 'radio', name: 'Radio 3', config: {seat: 2}
    }, {devices, now: new Date('2026-03-01T12:00:00.000Z')});
    assert.equal(ok.ok, true);

    const full = model.normalizeDevice({
        type: 'radio', name: 'Radio 3', config: {seat: 1}
    }, {devices, now: new Date('2026-03-01T12:00:00.000Z')});
    assert.equal(full.ok, false);
    assert.equal(full.status, 409);
    assert.equal(full.error, 'seat-full');
});

test('X-DX-Seat 认 S1，也兼容旧实时键反查；租约与审计统一用稳定键', async () => {
    fakeTransports();
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-1', 1, 'PC-A', 'IC-7610'),
        deviceRow({id: 'rot-1', name: 'Rotator', type: 'rotator', bands: ''})
    ];
    const devices = rows.filter(row => row.kind === 'device').map(row => storage.devices.toDevice(row));
    const plan = ownership.seatPlan({devices, radioStates: {'PC-A:1': radioState(now)}, now});
    assert.deepEqual(ownership.resolveSeat('S1', plan), {key: 'S1', no: 1});
    assert.deepEqual(ownership.resolveSeat('1', plan), {key: 'S1', no: 1});
    assert.deepEqual(ownership.resolveSeat('PC-A:1', plan), {key: 'S1', no: 1});

    const globalCtx = makeContext({radioStates: {'PC-A:1': radioState(now)}});
    for (const header of ['S1', 'PC-A:1']) {
        const result = await service.handleCommand(globalCtx, rows, 'rot-1',
            {command: 'rotate', azimuth: 90}, {'x-dx-seat': header}, now);
        // 同角度重发按幂等处理，respond 返回 200 duplicate；两者都算已受理。
        assert.ok(result.status === 202 || result.status === 200);
        assert.equal(result.broadcast.seat, 'S1');
        assert.equal(runtime.leaseOf(globalCtx, 'rot-1', now.getTime()).seat, 'S1');
        assert.match(result.sql[0], /'S1'/);
    }
});

test('离线判定是 UDP 与 TX 源的「且」：任一路由在报就不算离线', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const stale = now.getTime() - 2 * 60 * 60 * 1000;
    const fresh = now.getTime() - 5000;
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'amp-1', type: 'amp', bands: ''}),
        device({id: 'ant-1', type: 'antenna', bands: '20m'})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'ant-1', 'in')
    ];
    const freshUdp = {'PC-A:1': radioState(now)};
    const staleUdp = {'PC-A:1': radioState(stale)};

    // A. UDP 在报、TX 源早已静默：仍在线，不锁。
    const a = ownership.project({
        devices, links, radioStates: freshUdp,
        deviceStates: {'amp-1': {last_report_ms: stale}}, now
    }).by_seat.S1;
    assert.equal(a.online, true);
    assert.equal(a.offline_ms, 0);
    assert.equal(a.locked, false);

    // B. UDP 静默、TX 源在报：仍在线，不锁（这是“发射中不刷新 N1MM”的常见情形）。
    const b = ownership.project({
        devices, links, radioStates: staleUdp,
        deviceStates: {'amp-1': {last_report_ms: fresh}}, now
    }).by_seat.S1;
    assert.equal(b.online, true);
    // 最近证据来自 5 秒前的 TX 源上报，所以离线时长按 TX 源算。
    assert.equal(b.offline_ms, 5000);
    assert.equal(b.locked, false);

    // C. 两路都静默超过 1 小时：离线并禁止操作。
    const c = ownership.project({
        devices, links, radioStates: staleUdp,
        deviceStates: {'amp-1': {last_report_ms: stale}}, now
    }).by_seat.S1;
    assert.equal(c.online, false);
    assert.ok(c.offline_ms >= 2 * 60 * 60 * 1000);
    assert.equal(c.locked, true);

    // D. 没有 TX 源时只看 UDP。
    const onlyRadio = [devices[0]];
    const d = ownership.project({
        devices: onlyRadio, links: [], radioStates: staleUdp, now
    }).by_seat.S1;
    assert.equal(d.locked, true);
});

test('超过 1 小时的席位被拒绝一切控制命令', async () => {
    fakeTransports();
    const base = new Date('2026-03-01T10:00:00.000Z');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-1', 1, 'PC-A', 'IC-7610'),
        deviceRow({id: 'rot-1', name: 'Rotator', type: 'rotator', bands: ''})
    ];
    const globalCtx = makeContext({radioStates: {'PC-A:1': radioState(base)}});
    const result = await service.handleCommand(globalCtx, rows, 'rot-1',
        {command: 'rotate', azimuth: 90}, {'x-dx-seat': 'S1'}, now);
    assert.equal(result.status, 409);
    assert.equal(result.payload.error, 'seat-offline');
});

test('TX 源沿 RF 向上游，遇切换器即停；合路器下游共享给所有上游席位', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'radio-2', type: 'radio', bands: '', config_json: JSON.stringify({seat: 2, computer: 'PC-B', model: 'FT-817'})}),
        device({id: 'amp-1', type: 'amp', bands: ''}),
        device({id: 'swr-1', type: 'swr', bands: ''}),
        device({id: 'sw-1', type: 'switch', bands: '', config_json: JSON.stringify({out_count: 2})}),
        // 合路器下游共享：两条电台经不同 in 口进入同一合路器。
        device({id: 'cb-1', type: 'combiner', bands: '20m'}),
        device({id: 'amp-2', type: 'amp', bands: ''}),
        device({id: 'ant-1', type: 'antenna', bands: '20m'}),
        device({id: 'tw-1', type: 'tower', bands: ''})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'swr-1', 'in'),
        rfRow('swr-1', 'out', 'sw-1', 'in'),
        rfRow('sw-1', 'ant1', 'cb-1', 'in:20m'),
        rfRow('radio-2', 'out', 'cb-1', 'in:20m'),
        rfRow('cb-1', 'out', 'amp-2', 'in'),
        rfRow('amp-2', 'out', 'ant-1', 'in'),
        rfRow('ant-1', null, 'tw-1', null)
    ];
    // 塔不接 RF，从连线里去掉（这里只是确认它不会被算成 TX 源）。
    const cleanLinks = links.filter(link => link.a_device !== 'ant-1' || link.b_device !== 'tw-1');
    const view = ownership.project({
        devices, links: cleanLinks,
        radioStates: {'PC-A:1': radioState(now), 'PC-B:1': radioState(now)},
        now
    });
    // 席位 1：amp/swr 属于它；切换器本身不算 TX 源，越过切换器后的 amp-2 也不算。
    assert.deepEqual(view.by_seat.S1.tx_sources, ['amp-1', 'swr-1']);
    // 席位 2：合路器与它下游的 amp-2 被共享归属。
    assert.deepEqual(view.by_seat.S2.tx_sources, ['amp-2', 'cb-1']);
});

test('接管离线席位前先把它改到空闲可达天线，失败则明确拒绝', async () => {
    fakeTransports();
    const stale = new Date('2026-03-01T10:00:00.000Z');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-1', 1, 'PC-A', 'IC-7610'),
        radioRow('radio-2', 2, 'PC-B', 'FT-817'),
        deviceRow({id: 'amp-1', name: 'Amp 1', type: 'amp', bands: ''}),
        deviceRow({id: 'amp-2', name: 'Amp 2', type: 'amp', bands: ''}),
        deviceRow({
            id: 'mx-1', name: 'Matrix', type: 'matrix', bands: '',
            config_json: JSON.stringify({
                in_count: 2, out_count: 3,
                channels: {'in1:out2': 1, 'in1:out3': 2, 'in2:out1': 3, 'in2:out2': 4}
            })
        }),
        deviceRow({id: 'ant-a', name: 'A', type: 'antenna', bands: '20m'}),
        deviceRow({id: 'ant-b', name: 'B', type: 'antenna', bands: '20m'}),
        deviceRow({id: 'ant-c', name: 'C', type: 'antenna', bands: '20m'}),
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'mx-1', 'in1'),
        rfRow('radio-2', 'out', 'amp-2', 'in'),
        rfRow('amp-2', 'out', 'mx-1', 'in2'),
        rfRow('mx-1', 'out1', 'ant-a', 'in'),
        rfRow('mx-1', 'out2', 'ant-b', 'in'),
        rfRow('mx-1', 'out3', 'ant-c', 'in')
    ];
    const globalCtx = makeContext({
        radioStates: {'PC-A:1': radioState(stale), 'PC-B:1': radioState(now)}
    });
    // 席位 1 占着 B（离线），席位 2 占着 A。
    runtime.updateEntry(globalCtx, 'mx-1', {
        switch: {state: 'accepted', readback: false, online: true, commanded: {in1: 'out2', in2: 'out1'}}
    }, now);

    const result = await service.handleCommand(globalCtx, rows, 'ant-b',
        {command: 'route'}, {'x-dx-seat': 'S2'}, now);
    assert.equal(result.status, 202);
    assert.deepEqual(result.payload.preempted,
        [{seat: 'S1', antenna_id: 'ant-c', from: 'ant-b'}]);
    assert.deepEqual(result.payload.steps.map(step => ({
        device_id: step.device_id, port: step.port, outlet: step.outlet, status: step.status
    })), [{device_id: 'mx-1', port: 'in2', outlet: 'out2', status: 202}]);
    const entry = runtime.stateOf(globalCtx, 'mx-1');
    assert.equal(entry.switch.commanded.in1, 'out3');
    // 路由记录写明归属：两根同轴分别记到 S1 / S2。
    assert.equal(runtime.routes(globalCtx)['ant-c'].seat, 'S1');
    assert.equal(runtime.routes(globalCtx)['ant-c'].radio_id, 'radio-1');
    assert.equal(runtime.routes(globalCtx)['ant-b'].seat, 'S2');
    assert.equal(runtime.routes(globalCtx)['ant-b'].radio_id, 'radio-2');

    // 没有空闲可达天线时拒绝接管，且不改动原路由。
    const tightRows = rows.filter(row => !(row.kind === 'rf' &&
        (row.a_device === 'ant-c' || row.b_device === 'ant-c')));
    const tightCtx = makeContext({
        radioStates: {'PC-A:1': radioState(stale), 'PC-B:1': radioState(now)}
    });
    runtime.updateEntry(tightCtx, 'mx-1', {
        switch: {state: 'accepted', readback: false, online: true, commanded: {in1: 'out2', in2: 'out1'}}
    }, now);
    const blocked = await service.handleCommand(tightCtx, tightRows, 'ant-b',
        {command: 'route'}, {'x-dx-seat': 'S2'}, now);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.payload.error, 'no-spare-antenna');
    assert.equal(blocked.payload.owner, 'S1');
    assert.equal(runtime.stateOf(tightCtx, 'mx-1').switch.commanded.in1, 'out2');
});

test('在线但未满 1 小时的席位仍视为占用，不允许抢占', async () => {
    fakeTransports();
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-1', 1, 'PC-A', 'IC-7610'),
        radioRow('radio-2', 2, 'PC-B', 'FT-817'),
        deviceRow({id: 'amp-1', type: 'amp', bands: ''}),
        deviceRow({id: 'amp-2', type: 'amp', bands: ''}),
        deviceRow({id: 'mx-1', type: 'matrix', bands: '', config_json: JSON.stringify({in_count: 2, out_count: 2})}),
        deviceRow({id: 'ant-a', type: 'antenna', bands: '20m'}),
        deviceRow({id: 'ant-b', type: 'antenna', bands: '20m'}),
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'mx-1', 'in1'),
        rfRow('radio-2', 'out', 'amp-2', 'in'),
        rfRow('amp-2', 'out', 'mx-1', 'in2'),
        rfRow('mx-1', 'out1', 'ant-a', 'in'),
        rfRow('mx-1', 'out2', 'ant-b', 'in')
    ];
    const globalCtx = makeContext({
        radioStates: {'PC-A:1': radioState(now), 'PC-B:1': radioState(now)}
    });
    runtime.updateEntry(globalCtx, 'mx-1', {
        switch: {state: 'accepted', readback: false, online: true, commanded: {in1: 'out2', in2: 'out1'}}
    }, now);
    const result = await service.handleCommand(globalCtx, rows, 'ant-b',
        {command: 'route'}, {'x-dx-seat': 'S2'}, now);
    assert.equal(result.status, 409);
    assert.equal(result.payload.error, 'antenna-occupied');
    assert.equal(result.payload.owner, 'S1');
});

test('塔由天线父链自动推导：一塔多天线只出一张，链路外塔不出现', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'sw-1', type: 'switch', bands: '', config_json: JSON.stringify({out_count: 2})}),
        device({id: 'ant-a', type: 'antenna', bands: '20m', parent_id: 'rot-1'}),
        device({id: 'ant-b', type: 'antenna', bands: '20m', parent_id: 'rot-1'}),
        device({id: 'ant-x', type: 'antenna', bands: '20m', parent_id: 'tw-2'}),
        device({id: 'rot-1', type: 'rotator', bands: '', parent_id: 'tw-1'}),
        device({id: 'tw-1', type: 'tower', bands: ''}),
        device({id: 'tw-2', type: 'tower', bands: ''})
    ];
    assert.equal(ownership.resolveTower(devices, devices.find(item => item.id === 'ant-a')).id, 'tw-1');
    assert.equal(ownership.resolveTower(devices, devices.find(item => item.id === 'ant-b')).id, 'tw-1');
    assert.equal(ownership.resolveTower(devices, devices.find(item => item.id === 'ant-x')).id, 'tw-2');
    assert.equal(ownership.resolveTower(devices, null), null);

    const links = [
        rfRow('radio-1', 'out', 'sw-1', 'in'),
        rfRow('sw-1', 'ant1', 'ant-a', 'in'),
        rfRow('sw-1', 'ant2', 'ant-b', 'in')
    ];
    const view = ownership.project({
        devices, links,
        radioStates: {'PC-A:1': radioState(now)},
        selections: {'sw-1': {in: 'ant2'}},
        now
    });
    const seat = view.by_seat.S1;
    assert.equal(seat.tower_id, 'tw-1');
    assert.equal(seat.rotator_id, 'rot-1');
    assert.deepEqual(seat.chain.map(item => item.device_id),
        ['radio-1', 'sw-1', 'ant-b', 'rot-1', 'tw-1']);
    // 链路外的天线与塔都不出现。
    assert.ok(!seat.chain.some(item => item.device_id === 'ant-x' || item.device_id === 'tw-2'));
});

test('SO2R 两路不同天线：两副天线的旋转器都显示，共用塔只出一张', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'radio-2', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-B', model: 'FT-817'})}),
        device({id: 'amp-1', type: 'amp', bands: ''}),
        device({id: 'amp-2', type: 'amp', bands: ''}),
        device({id: 'mx-1', type: 'matrix', bands: '', config_json: JSON.stringify({in_count: 2, out_count: 2})}),
        device({id: 'ant-a', type: 'antenna', bands: '20m', parent_id: 'rot-1'}),
        device({id: 'ant-b', type: 'antenna', bands: '20m', parent_id: 'rot-2'}),
        device({id: 'rot-1', type: 'rotator', bands: '', parent_id: 'tw-1'}),
        device({id: 'rot-2', type: 'rotator', bands: '', parent_id: 'tw-1'}),
        device({id: 'tw-1', type: 'tower', bands: ''})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'mx-1', 'in1'),
        rfRow('radio-2', 'out', 'amp-2', 'in'),
        rfRow('amp-2', 'out', 'mx-1', 'in2'),
        rfRow('mx-1', 'out1', 'ant-a', 'in'),
        rfRow('mx-1', 'out2', 'ant-b', 'in')
    ];
    const seat = ownership.project({
        devices, links,
        radioStates: {
            'PC-A:1': radioState(now),
            'PC-B:1': radioState(now, {computerName: 'pc-b', radioName: 'FT-817'})
        },
        selections: {'mx-1': {in1: 'out1', in2: 'out2'}},
        now
    }).by_seat.S1;
    assert.equal(seat.primary_antenna_id, 'ant-a');
    assert.deepEqual(seat.rotator_ids, ['rot-1', 'rot-2']);
    assert.deepEqual(seat.tower_ids, ['tw-1']);
    const ids = seat.chain.map(item => item.device_id);
    assert.equal(new Set(ids).size, ids.length, '链路设备必须按 device id 去重');
    for (const id of ['radio-1', 'radio-2', 'amp-1', 'amp-2', 'mx-1', 'ant-a', 'ant-b', 'rot-1', 'rot-2', 'tw-1']) {
        assert.equal(ids.filter(item => item === id).length, 1, id + ' 只能出现一次');
    }
});

test('SO2R 两路接同一天线：链路与旋转器/塔全部去重', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'radio-2', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-B', model: 'FT-817'})}),
        device({id: 'amp-1', type: 'amp', bands: ''}),
        device({id: 'amp-2', type: 'amp', bands: ''}),
        device({id: 'mx-1', type: 'matrix', bands: '', config_json: JSON.stringify({in_count: 2, out_count: 1})}),
        device({id: 'ant-a', type: 'antenna', bands: '20m', parent_id: 'rot-1'}),
        device({id: 'rot-1', type: 'rotator', bands: '', parent_id: 'tw-1'}),
        device({id: 'tw-1', type: 'tower', bands: ''})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'mx-1', 'in1'),
        rfRow('radio-2', 'out', 'amp-2', 'in'),
        rfRow('amp-2', 'out', 'mx-1', 'in2'),
        rfRow('mx-1', 'out1', 'ant-a', 'in')
    ];
    const seat = ownership.project({
        devices, links,
        radioStates: {
            'PC-A:1': radioState(now),
            'PC-B:1': radioState(now, {computerName: 'pc-b', radioName: 'FT-817'})
        },
        selections: {'mx-1': {in1: 'out1', in2: 'out1'}},
        now
    }).by_seat.S1;
    assert.deepEqual(seat.rotator_ids, ['rot-1']);
    assert.deepEqual(seat.tower_ids, ['tw-1']);
    const ids = seat.chain.map(item => item.device_id);
    assert.equal(new Set(ids).size, ids.length, '共用天线时不能重复出链路节点');
    for (const id of ['mx-1', 'ant-a', 'rot-1', 'tw-1']) {
        assert.equal(ids.filter(item => item === id).length, 1, id + ' 只能出现一次');
    }
});

test('链路 DTO：切换器只作路由节点；功放只算切换器之前的', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'amp-pre', type: 'amp', bands: ''}),
        device({id: 'sw-1', type: 'switch', bands: '', config_json: JSON.stringify({out_count: 2})}),
        device({id: 'amp-post', type: 'amp', bands: ''}),
        device({id: 'ant-a', type: 'antenna', bands: '20m'}),
        device({id: 'ant-b', type: 'antenna', bands: '20m'})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-pre', 'in'),
        rfRow('amp-pre', 'out', 'sw-1', 'in'),
        rfRow('sw-1', 'ant1', 'ant-a', 'in'),
        rfRow('sw-1', 'ant2', 'amp-post', 'in'),
        rfRow('amp-post', 'out', 'ant-b', 'in')
    ];
    const view = ownership.project({
        devices, links,
        radioStates: {'PC-A:1': radioState(now)},
        now
    });
    const seat = view.by_seat.S1;
    // 没有任何选择：射频物理可达但链路不确定，不臆造 chain。
    assert.deepEqual(seat.chain, []);
    assert.deepEqual(seat.reachable.sort(), ['ant-a', 'ant-b']);

    const routed = ownership.project({
        devices, links,
        radioStates: {'PC-A:1': radioState(now)},
        selections: {'sw-1': {in: 'ant2'}},
        now
    }).by_seat.S1;
    assert.deepEqual(routed.chain.map(item => [item.device_id, item.role]), [
        ['radio-1', 'radio'],
        ['amp-pre', 'amp'],
        ['sw-1', 'route'],
        ['amp-post', 'amp'],
        ['ant-b', 'antenna']
    ]);
    // 功放卡只显示切换器之前的那台；切换器后的 amp-post 不进功放归属。
    assert.deepEqual(routed.amps, ['amp-pre']);
});

test('跨波段手动选天线被拒绝并提示', async () => {
    fakeTransports();
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [
        radioRow('radio-1', 1, 'PC-A', 'IC-7610'),
        deviceRow({id: 'sw-1', type: 'switch', bands: '', config_json: JSON.stringify({out_count: 2})}),
        deviceRow({id: 'ant-20', type: 'antenna', bands: '20m'}),
        deviceRow({id: 'ant-40', type: 'antenna', bands: '40m'}),
        rfRow('radio-1', 'out', 'sw-1', 'in'),
        rfRow('sw-1', 'ant1', 'ant-20', 'in'),
        rfRow('sw-1', 'ant2', 'ant-40', 'in')
    ];
    const globalCtx = makeContext({radioStates: {'PC-A:1': radioState(now)}});
    const result = await service.handleCommand(globalCtx, rows, 'ant-40',
        {command: 'route'}, {'x-dx-seat': 'S1'}, now);
    assert.equal(result.status, 409);
    assert.equal(result.payload.error, 'band-mismatch');
    assert.equal(result.payload.band, '20m');
});

test('快捷转向预设按「席位 + 旋转器」存服务端，空槽保持为空', () => {
    const globalCtx = makeContext({});
    const saved = presets.save(globalCtx, {
        seat: 'S1',
        rotator_id: 'rot-1',
        presets: [{label: 'EU', azimuth: 300}, null, {label: 'JA', azimuth: 45}]
    }, new Date('2026-03-01T12:00:00.000Z'));
    assert.equal(saved.ok, true);
    assert.equal(saved.presets.length, 8);
    assert.deepEqual(saved.presets[0], {label: 'EU', azimuth: 300});
    assert.equal(saved.presets[1], null);
    assert.deepEqual(saved.presets[2], {label: 'JA', azimuth: 45});

    // 另一个席位/另一台旋转器互不影响。
    presets.save(globalCtx, {
        seat: 'S2', rotator_id: 'rot-1', presets: [{label: 'SA', azimuth: 180}]
    }, new Date('2026-03-01T12:05:00.000Z'));
    const view = presets.view(globalCtx);
    assert.deepEqual(view.seats.S1['rot-1'][0], {label: 'EU', azimuth: 300});
    assert.deepEqual(view.seats.S2['rot-1'][0], {label: 'SA', azimuth: 180});
    assert.deepEqual(view.seats.S1['rot-2'], undefined);

    // 没有内置默认值：新席位/新旋转器读到空表。
    assert.deepEqual(presets.view(makeContext({})).seats, {});
    // 非法席位明确拒绝。
    assert.equal(presets.save(globalCtx, {seat: '', rotator_id: 'rot-1', presets: []}).error, 'seat-required');
    assert.equal(presets.save(globalCtx, {seat: 'S1', rotator_id: '', presets: []}).error, 'rotator-required');
});

test('by_seat 只含有绑定电台的席位，并带离线状态与链路字段', () => {
    const stale = new Date('2026-03-01T10:00:00.000Z');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const devices = [
        device({id: 'radio-1', type: 'radio', bands: '', config_json: JSON.stringify({seat: 1, computer: 'PC-A', model: 'IC-7610'})}),
        device({id: 'radio-x', type: 'radio', bands: '', config_json: JSON.stringify({computer: 'PC-X', model: 'FT-817'})}),
        device({id: 'amp-1', type: 'amp', bands: ''}),
        device({id: 'ant-1', type: 'antenna', bands: '20m'})
    ];
    const links = [
        rfRow('radio-1', 'out', 'amp-1', 'in'),
        rfRow('amp-1', 'out', 'ant-1', 'in')
    ];
    const view = ownership.project({
        devices, links,
        radioStates: {'PC-A:1': radioState(stale), 'PC-X:1': radioState(stale)},
        now
    });
    assert.deepEqual(Object.keys(view.by_seat), ['S1']);
    const seat = view.by_seat.S1;
    assert.equal(seat.seat_key, 'S1');
    assert.deepEqual(seat.radio_ids, ['radio-1']);
    assert.equal(seat.locked, true);
    assert.ok(seat.offline_ms >= 2 * 60 * 60 * 1000);
    assert.deepEqual(seat.reachable, ['ant-1']);
    assert.deepEqual(seat.amps, ['amp-1']);
    assert.ok(Array.isArray(seat.chain));
    assert.ok(seat.ant_switch && Array.isArray(seat.ant_switch.reachable));
    // 未绑定电台只留下一个空席，不产生 by_seat 条目。
    const placeholder = view.seat_plan.seats.find(item => item.placeholder === true);
    assert.ok(placeholder);
    assert.deepEqual(placeholder.radio_ids, []);
});
