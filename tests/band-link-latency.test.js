'use strict';

/**
 * 频率联动的下发时延（v0.4.29）。
 *
 * 现场问题：换波段后要 2–10 秒天线才跟上。组成是
 *   ① 只有 2 秒一次的 inject 轮询在判定（0–2000ms 随机相位）；
 *   ② N1MM 报文到达、席位频段已更新，但没人立刻排一次判定；
 *   ③ 判定本身（投影 + 逐跳 route + 审计）约 1ms；
 *   ④ 下发后的回读确认 0.33–0.37s（v0.4.28 已有，本轮不动）。
 *
 * 修法：N1MM 报来电台状态就触发一次判定（150ms 防抖合并连发报文），
 * 2 秒轮询降为 1 秒安全网。既有语义不变：同一波段只切一次、失败按
 * pending 重试、不因抖动重复下发。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bandLink = require('../lib/devices/band-link.js');
const commands = require('../lib/devices/commands.js');
const service = require('../lib/devices/service.js');
const customRegistry = require('../lib/devices/custom/registry.js');

/* 任何用例都不许真的去连 broker：后台回读会反复探设备，一旦落到默认 mqtt 实现，
 * 就会建出真 socket 并每秒重连，`node --test` 再也退不出去（EXIT=124）。
 * 与 tests/devices.test.js 同一套离线适配器护栏。 */
function offlineMqtt() {
    return {
        async send() { return {ok: true}; },
        async subscribe() { return () => {}; },
        async read() { return {ok: false, errors: [{error: 'transport-offline'}], values: {}}; },
        async probe() { return {ok: false, detail: 'offline'}; },
        close() {},
        closeAll() {}
    };
}

test.beforeEach(() => {
    customRegistry.setAdapters({mqtt: offlineMqtt()});
});

test.after(() => {
    /* 后台回读等待最长 8 秒：用例结束后它还活着就会一直探设备（装了真适配器时
     * 更会留 socket）。收尾先把它全部停掉，再交还适配器与 transports。 */
    commands.abortPendingReadbacks();
    commands.resetForTests();
    customRegistry.resetForTests({mqtt: offlineMqtt()});
    /* 护栏：结束后不得残留定时器与 TCP 句柄，否则进程无法自然退出。 */
    const live = process.getActiveResourcesInfo()
        .filter(item => item === 'Timeout' || item === 'TCPConnectWrap' || item === 'TCPSocketWrap');
    assert.deepEqual(live, [], '用例结束后不得残留定时器/套接字：' + live.join(','));
});

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {store, get(key) { return store[key]; }, set(key, value) { store[key] = value; }};
}

function harness() {
    const global = makeContext({});
    bandLink.setEnabled(global, {seat: 'OP-A', enabled: true, operator: 'BG7TV'}, new Date());
    const antennas = [
        {id: 'ant-40', name: 'ANT-40', bands: ['40m'], preferred: true, routed_by: null},
        {id: 'ant-20', name: 'ANT-20', bands: ['20m'], preferred: true, routed_by: null}
    ];
    const calls = [];
    const route = async item => {
        calls.push({at: Date.now(), antenna: item.antenna_id});
        return {status: 202, payload: {ok: true}, accepted: true};
    };
    const run = async band => {
        const state = bandLink.readState(global);
        const result = await bandLink.tick({now: new Date(), state, antennas,
            seats: [{seat: 'OP-A', band, online: true, reachable: ['ant-40', 'ant-20']}], route});
        bandLink.writeState(global, state);
        return result;
    };
    return {global, calls, run};
}

test('频率联动：单轮判定到下发在毫秒级，不引入额外等待', async () => {
    const fx = harness();
    await fx.run('40m');
    fx.calls.length = 0;
    const started = Date.now();
    await fx.run('20m');
    const elapsed = Date.now() - started;
    assert.equal(fx.calls.length, 1, '换波段要下发一次 route');
    assert.equal(fx.calls[0].antenna, 'ant-20');
    // 判定本身（投影 + 逐跳 route + 审计）远小于 1 秒预算。
    assert.ok(elapsed < 100, '单轮判定耗时 ' + elapsed + 'ms，应远小于 1 秒');
});

test('频率联动：同一波段只切一次，防抖重复触发不重复下发', async () => {
    const fx = harness();
    await fx.run('40m');
    fx.calls.length = 0;
    // 模拟一次 QSY 里连发 4 条报文触发的 4 次判定：只有第一轮动手。
    for (let i = 0; i < 4; i += 1) await fx.run('20m');
    assert.equal(fx.calls.length, 1, '同一波段重复触发只能下发一次，实际 ' + fx.calls.length);
    // 换回旧波段要能再切一次（不是被永久抑制）。
    await fx.run('40m');
    assert.equal(fx.calls.length, 2);
});

test('频率联动：事件触发的 100ms 防抖小于 1 秒预算', () => {
    const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flow.json'), 'utf8'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const kick = flow.find(node => node.name === 'Band link kick');
    assert.ok(kick, 'flow.json 需要有 Band link kick 节点');
    /* 窗口从 150ms 收到 100ms：判定读的是「触发这一刻」的电台状态，窗口内后到的
     * 报文只是把 packets 计数加一，不会延后判定。现场分段里这 50ms 直接来自预算。 */
    assert.match(kick.func, /\}, 100\);/);
    // 事件源：N1MM 解析节点必须连到 kick，kick 再接到 Prepare band link。
    const parse = byId.get('dxc0000000000095');
    assert.ok(parse.wires[0].includes(kick.id), 'N1MM 报文要能触发联动判定');
    assert.deepEqual(kick.wires[0], ['dxdev00000000b1']);
    // 安全网：轮询从 2 秒压到 1 秒。
    assert.equal(byId.get('dxdev00000000b0').repeat, '1');
    // 审计写入不能被 kick 抢走 id：Run band link 仍要落到 Apply band link audit。
    assert.equal(byId.get('dxdev00000000b4').type, 'sqlite');
    assert.deepEqual(byId.get('dxdev00000000b3').wires[0], ['dxdev00000000b4']);
    /* 取数走设备快照缓存：命中时 Prepare 直接送到 Run（第二个输出），不再经过
     * sqlite 节点；未命中才读一次库，回来后由 Run 回填缓存。 */
    const prepare = byId.get('dxdev00000000b1');
    assert.equal(prepare.outputs, 2);
    assert.deepEqual(prepare.wires[0], ['dxdev00000000b2'], '未命中仍走 sqlite 读');
    assert.deepEqual(prepare.wires[1], ['dxdev00000000b3'], '命中要绕过 sqlite 直达 Run');
    assert.match(prepare.func, /snapshotCache\(\)/);
    assert.match(byId.get('dxdev00000000b3').func, /rememberSnapshotRows\(/);
});

/* ---------------- flow 节点的真实行为（把 func 原文跑起来） ---------------- */

const vm = require('node:vm');

function nodeRunner(funcSource, options) {
    const opts = options || {};
    const sent = [];
    const logs = [];
    const store = {};
    const sandbox = {
        context: {
            get(key) { return store[key]; },
            set(key, value) { store[key] = value; }
        },
        node: {
            send(payload) { sent.push(payload); },
            log(line) { logs.push(String(line)); }
        },
        setTimeout,
        clearTimeout,
        Date,
        Promise,
        JSON,
        Object,
        Number,
        String,
        Array,
        Math,
        console: {log() {}, warn() {}}
    };
    sandbox.global = {get: key => (key === 'dx' ? opts.dx || null : undefined)};
    vm.createContext(sandbox);
    const wrapper = vm.runInContext('(async (msg) => {\n' + funcSource + '\n})', sandbox);
    return {sent, logs, run: msg => wrapper(msg), store};
}

function flowFunc(name) {
    const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flow.json'), 'utf8'));
    const node = flow.find(item => item.name === name);
    assert.ok(node, 'flow.json 缺少节点 ' + name);
    return node.func;
}

test('Band link kick：窗口内连发只排一次判定，窗口 = 100ms', async () => {
    const runner = nodeRunner(flowFunc('Band link kick'));
    const started = Date.now();
    await runner.run({payload: 'radio-info'});
    await runner.run({payload: 'radio-info'});
    await runner.run({payload: 'radio-info'});
    assert.equal(runner.sent.length, 0, '窗口内不得立刻下发判定');
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(runner.sent.length, 1, '连发三条报文只排一次判定');
    const payload = runner.sent[0];
    assert.equal(payload.payload, 'kick');
    assert.equal(payload.dx_probe.packets, 3, '诊断要记下窗口里合并了几条报文');
    assert.ok(payload.dx_probe.wait_ms >= 90, '实际等待 ' + payload.dx_probe.wait_ms + 'ms');
    assert.ok(Date.now() - started >= 90);
});

test('Prepare band link：缓存命中绕过 sqlite，未命中才把 SQL 交给读节点', async () => {
    const rows = [{kind: 'device', id: 'dev-1'}];
    const hits = nodeRunner(flowFunc('Prepare band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {snapshotCache: () => ({rows, generation: 7, cached: true})},
            storage: {devices: {snapshotQuery: () => 'SELECT 1;'}}
        }
    });
    const hitMsg = {dx_probe: {fired_at: Date.now()}};
    assert.equal(await hits.run(hitMsg), null);
    assert.equal(hits.sent.length, 1);
    assert.equal(hits.sent[0][0], null, '命中时不往 sqlite 送消息');
    assert.equal(hits.sent[0][1].payload, rows);
    assert.equal(hits.sent[0][1].dx_cache, 'hit');
    assert.equal(hits.sent[0][1].topic, undefined, '命中时不该再拼查询');
    assert.ok(Number.isFinite(hitMsg.dx_probe.prepared_ms));

    const misses = nodeRunner(flowFunc('Prepare band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {snapshotCache: () => ({rows: null, generation: 9, cached: false})},
            storage: {devices: {snapshotQuery: () => 'SELECT 1;'}}
        }
    });
    const missMsg = {};
    const returned = await misses.run(missMsg);
    assert.equal(misses.sent.length, 0);
    assert.equal(returned.topic, 'SELECT 1;');
    assert.equal(returned.dx_cache, 'miss');
    assert.equal(returned.dx_snapshot_gen, 9);
});

test('Run band link：未命中时回填缓存，慢了才打分段诊断', async () => {
    const calls = [];
    const sinks = [];
    const runner = nodeRunner(flowFunc('Run band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {
                // 回读确认要能主动推一条：节点把 node.send 注册给 lib。
                setBroadcastSink: fn => sinks.push(fn),
                rememberSnapshotRows: (rows, generation) => calls.push({rows, generation}),
                bandLinkTick: async () => ({actions: [], sql: [], broadcast: null})
            }
        }
    });
    const rows = [{kind: 'device', id: 'dev-1'}];
    const out = await runner.run({payload: rows, dx_cache: 'miss', dx_snapshot_gen: 3});
    assert.deepEqual(calls, [{rows, generation: 3}], '未命中才回填');
    assert.equal(sinks.length, 1, '广播出口要交出去，确认那一刻页面才收得到');
    assert.equal(out.length, 2);
    assert.equal(out[0], null, '没有审计 SQL 就不写');
    assert.equal(out[1], null, '没有动作就不广播');
    assert.deepEqual(runner.logs, [], '不慢就不打日志');

    // 慢的一轮：读设备 260ms，tick 150ms —— 现场看到的就是这一行。
    const slow = nodeRunner(flowFunc('Run band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {
                setBroadcastSink: () => {},
                rememberSnapshotRows: () => {},
                bandLinkTick: async () => ({actions: [], sql: [], broadcast: null})
            }
        }
    });
    const prepared = Date.now() - 260;
    await slow.run({
        payload: rows, dx_cache: 'miss', dx_snapshot_gen: 3,
        dx_probe: {kick_at: prepared - 100, fired_at: Date.now() - 150, wait_ms: 100, packets: 2,
            prepared_ms: prepared}
    });
    assert.equal(slow.logs.length, 1);
    assert.match(slow.logs[0], /band-link slow: wait=100ms packets=2 read=\d+ms\(miss\)/);
});

/* ---------------- 设备快照缓存 ---------------- */

test('设备快照缓存：命中复用到配置写入，写后立刻失效', () => {
    service.invalidateSnapshot();
    assert.equal(service.snapshotCache().rows, null, '冷启动没有缓存');
    const rows = [deviceRow()];
    const generation = service.snapshotCache().generation;
    assert.ok(service.rememberSnapshotRows(rows, generation));
    assert.equal(service.snapshotCache().rows, rows, '同一代直接复用，不再读库');

    /* 只读动作（开关联动）不带配置 SQL，不许把缓存打掉。 */
    service.handle(makeContext({}), rows,
        {action: 'band-link', seat: 'S1', enabled: true}, new Date('2026-03-01T12:00:00.000Z'));
    assert.equal(service.snapshotCache().rows, rows, '只读动作不该失效');

    /* 配置写入（删除设备）带 devices 表的 SQL：缓存必须作废。 */
    service.handle(makeContext({}), rows, {action: 'delete', id: 'dev-1'},
        new Date('2026-03-01T12:00:00.000Z'));
    assert.equal(service.snapshotCache().rows, null, '配置写入后必须重新读库');
    service.invalidateSnapshot();
});

test('设备快照缓存：读在途时配置被改过，这批行不入缓存', () => {
    service.invalidateSnapshot();
    const generation = service.snapshotCache().generation;
    service.invalidateSnapshot();
    assert.equal(service.rememberSnapshotRows([deviceRow()], generation), null);
    assert.equal(service.snapshotCache().rows, null);
});

test('设备快照缓存：TTL 只是外部改库的兜底', () => {
    service.invalidateSnapshot();
    const generation = service.snapshotCache().generation;
    service.rememberSnapshotRows([deviceRow()], generation, 0);
    assert.notEqual(service.snapshotCache(60 * 1000).rows, null, 'TTL 内仍复用');
    assert.equal(service.snapshotCache(6 * 60 * 1000).rows, null, '过了 TTL 强制重读');
    service.invalidateSnapshot();
});

/* ---------------- 服务端并发：事件触发 + 轮询同时到达 ---------------- */

function deviceRow(overrides) {
    return Object.assign({
        kind: 'device', id: 'dev-1', name: 'Device 1', type: 'antenna', parent_id: null,
        bands: '20m', install_offset_deg: 0, travel_timeout_sec: 120, notes: '',
        created_ts: '2026-01-01T00:00:00.000Z', updated_ts: '2026-01-01T00:00:00.000Z'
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

/* 假电台 + 假切换器：radio-1 经矩阵 matrix-1 接到 20m/40m 两支天线。 */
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
    const radio = freqKhz => ({
        ts: now.toISOString(), computerName: 'pc-a', radioName: 'IC-7610',
        freqKhz, mode: 'CW', opCall: 'BG7TV', isTransmitting: false
    });
    return {now, rows, radio};
}

test('频率联动：事件触发与轮询同时到达时只下发一次 route', async () => {
    const selects = [];
    commands.resetForTests();
    commands.setTransports({
        /* 切换器慢一点（30ms 才回 202）：下发在途时再进来一轮判定，正是现场
         * 偶尔看到「同一副天线连着被下发两次」的窗口。 */
        select: async item => {
            selects.push(item);
            await new Promise(resolve => setTimeout(resolve, 30));
            return {ok: true};
        },
        switchSelect: async item => { selects.push(item); return {ok: true}; }
    });
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        // N1MM 事件触发与 1 秒安全网可能撞在一起：两轮判定并行进来。
        const [first, second] = await Promise.all([
            service.bandLinkTick(globalCtx, station.rows, station.now),
            service.bandLinkTick(globalCtx, station.rows, station.now)
        ]);
        assert.equal(selects.length, 1, '并发两轮判定只能下发一次 route，实际 ' + selects.length);
        const dispatched = first.actions.concat(second.actions).filter(item => item.executed);
        assert.equal(dispatched.length, 1, '只允许一轮真的动手');
        assert.equal(dispatched[0].antenna_id, 'ant-20');
        // 后一轮要么排队后被丢掉，要么读得出「已经在这个天线上」，都不能再发一次。
        assert.equal(second.actions.length, 0, '排队/已判定的那轮不得再产出动作');
    } finally {
        commands.resetForTests();
    }
});

test('频率联动：切换器慢（400ms 才回 202）时连续换波段，每次只下发一副天线', async () => {
    const selects = [];
    commands.resetForTests();
    commands.setTransports({
        select: async item => {
            selects.push(item);
            await new Promise(resolve => setTimeout(resolve, 400));
            return {ok: true};
        },
        switchSelect: async item => { selects.push(item); return {ok: true}; }
    });
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        await service.bandLinkTick(globalCtx, station.rows, station.now);
        selects.length = 0;
        const seen = [];
        for (const freq of [7020, 14020, 7020]) {
            globalCtx.set('radioStates', {'PC-A:1': station.radio(freq)});
            const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
            seen.push(result.actions.map(item => item.antenna_id).join(',') || '-');
        }
        // 三次真实换波段 → 三次下发，顺序与电台一致，没有一次重复。
        assert.equal(selects.length, 3, '实际下发 ' + selects.length + ' 次');
        assert.deepEqual(seen, ['ant-40', 'ant-20', 'ant-40']);
    } finally {
        commands.resetForTests();
    }
});

/* ---------------- 联动下发不得被 ACK 等待拖住（现场 tick=15004ms） ---------------- */

const runtime = require('../lib/devices/runtime.js');
const customKernel = require('../lib/devices/custom/index.js');
const customPresets = require('../lib/devices/custom/presets/index.js');

/** 一台走自定义内核的切换器（预设 dx-json-switch，select 命令按 outlet 下发）。 */
function customSwitchRow() {
    const applied = customPresets.apply({preset: 'dx-json-switch'}, {deviceId: 'sw-1'});
    return {
        kind: 'device', id: 'sw-1', name: 'switch-1', type: 'switch', parent_id: null, bands: '',
        install_offset_deg: 0, travel_timeout_sec: 0, notes: '',
        access_mode: 'auto', access_method: 'custom',
        access_json: JSON.stringify(applied.value),
        config_json: JSON.stringify({in_count: 1, out_count: 8}),
        created_ts: '2026-01-01T00:00:00.000Z', updated_ts: '2026-01-01T00:00:00.000Z'
    };
}

test('联动下发不等 ACK：设备静默时命令立即返回，commanded 留着等回读', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [customSwitchRow()];
    const globalCtx = makeContext({});
    const {devices, sources, links, controlLinks} = service.splitRows(rows);
    const original = customKernel.execute;
    const originalRead = customKernel.read;
    /* 设备静默：ACK 永远等到超时才失败（现场 1.5 秒，这里按 300ms 等比缩放）。 */
    customKernel.execute = async () => {
        await new Promise(resolve => setTimeout(resolve, 300));
        return {ok: false, error: 'ack-timeout'};
    };
    /* 后台回读也会探设备：这里一律回「读不到」，测试不去碰真实适配器
     * （装了 mqtt 的环境里真连 broker 会留下 socket，进程退不出去）。 */
    customKernel.read = async () => ({ok: false, values: {}, absent: [],
        errors: [{error: 'transport-unavailable'}], at: null});
    const run = auto => {
        const started = Date.now();
        return commands.execute({
            global: globalCtx, devices, sources, links, controlLinks, deviceId: 'sw-1',
            body: {command: 'select', port: 'in', outlet: 'ant3'},
            auto, headers: {'x-dx-seat': 'S1'}, now
        }).then(result => ({result, ms: Date.now() - started}));
    };
    try {
        const auto = await run(true);
        assert.ok(auto.ms <= 100, '联动下发必须在 100ms 内返回，实际 ' + auto.ms + 'ms');
        assert.equal(auto.result.payload.ok, true, '派发成功就是 accepted');
        assert.equal(auto.result.payload.dispatched_background, true, '联动必须走后台派发分支');
        // 不写 ack:false：联动结果不该被记成 unacked，黄字由快照投影给出。
        assert.equal(auto.result.payload.ack, undefined);
        let entry = runtime.stateOf(globalCtx, 'sw-1');
        assert.deepEqual(entry.switch.commanded, {in: 'ant3'}, 'commanded 要先写，ACK/回读后补');
        assert.notEqual(entry.switch.state, 'verified', '派发≠回读确认');
        // 后台 ACK 超时只留错误，不回滚 commanded：设备恢复后第一帧就能对号确认。
        await new Promise(resolve => setTimeout(resolve, 360));
        entry = runtime.stateOf(globalCtx, 'sw-1');
        assert.deepEqual(entry.switch.commanded, {in: 'ant3'}, '超时不能把目标口位撤掉');
        assert.equal(entry.custom.last_error, 'ack-timeout');
        const snap = service.snapshot(globalCtx, rows, now);
        assert.equal(snap.switches['sw-1'].verified, false);
        assert.equal(snap.switches['sw-1'].commanded.in, 'ant3', '黄字「回读位置」要读得到目标口位');

        // 手动路径不变：仍然等 ACK（这里 300ms 没等到就按未回执收尾）。
        const manual = await run(false);
        assert.ok(manual.ms >= 250, '手动点击仍要等 ACK，实际 ' + manual.ms + 'ms');
    } finally {
        /* 先把后台回读收手，再撤桩：顺序反了，撤桩后的那几拍会打到真实适配器。 */
        commands.abortPendingReadbacks();
        customKernel.execute = original;
        customKernel.read = originalRead;
    }
});

test('联动走型号链路（非 custom）同样不等 ACK：慢下发只在后台跑', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    /* 没有 access_json 的切换器 = 型号/继电器链路：下发走 switchSelect transport。
     * 现场这条路要等设备 ACK（1.5 秒），联动必须派发即返回。 */
    const row = {
        kind: 'device', id: 'sw-model', name: 'switch-model', type: 'matrix', parent_id: null,
        bands: '', install_offset_deg: 0, travel_timeout_sec: 0, notes: '',
        access_mode: 'auto', access_method: 'vendor',
        access_json: JSON.stringify({protocol: 'ag-tcp', connection: {host: '10.0.0.9', port: 9007}}),
        config_json: JSON.stringify({brand: '4o3a', model: 'antenna-genius', in_count: 2, out_count: 8,
            host: '10.0.0.9', port: 9007}),
        created_ts: '2026-01-01T00:00:00.000Z', updated_ts: '2026-01-01T00:00:00.000Z'
    };
    const rows = [row];
    const globalCtx = makeContext({});
    const {devices, sources, links, controlLinks} = service.splitRows(rows);
    const sent = [];
    /* 用可控闸门模拟「下发很慢」：不留 1.5 秒定时器，收尾一放就干净退出。 */
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    commands.resetForTests();
    commands.setTransports({
        switchSelect: async item => {
            sent.push(item);
            await gate;
            return {ok: true};
        }
    });
    try {
        const started = Date.now();
        const result = await commands.execute({
            global: globalCtx, devices, sources, links, controlLinks, deviceId: 'sw-model',
            body: {command: 'select', port: 'in1', outlet: 'out3'},
            auto: true, headers: {'x-dx-seat': 'S1'}, now
        });
        const ms = Date.now() - started;
        assert.ok(ms <= 100, '型号链路联动也必须 ≤100ms 返回，实际 ' + ms + 'ms');
        assert.equal(result.payload.ok, true);
        assert.equal(result.payload.dispatched_background, true, '型号链路也必须走后台派发分支');
        assert.equal(result.payload.ack, undefined, '联动不写 ack:false');
        assert.equal(sent.length, 1, '下发本身仍要真的派发出去');
        const entry = runtime.stateOf(globalCtx, 'sw-model');
        assert.deepEqual(entry.switch.commanded, {in1: 'out3'}, 'commanded 先写');
    } finally {
        // 放行后台派发，别把「慢链路」的定时器留给进程。
        release();
        await new Promise(resolve => setTimeout(resolve, 10));
        commands.resetForTests();
    }
});

test('联动下发成功:广播带 switch_follow_up 与目标天线，页面才认得出「未回读→已确认」', async () => {
    const selects = [];
    commands.resetForTests();
    commands.setTransports({
        select: async item => { selects.push(item); return {ok: true}; },
        switchSelect: async item => { selects.push(item); return {ok: true}; }
    });
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
        assert.equal(selects.length, 1);
        assert.equal(result.broadcast.switch_follow_up, true, '下发成功要通知页面补刷');
        assert.equal(result.broadcast.antenna_id, 'ant-20', '绿字要能对上号');
        assert.equal(result.broadcast.action, 'band-link-tick');
    } finally {
        commands.resetForTests();
    }
});

test('联动判出无天线：状态里写明 no-antenna，广播照样触发一次快照刷新', async () => {
    commands.resetForTests();
    commands.setTransports({
        select: async () => ({ok: true}),
        switchSelect: async () => ({ok: true})
    });
    try {
        const station = fakeStation();
        // 15m：这副走线上没有 15m 天线 —— 联动不动手，但必须说得出原因。
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(21020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
        assert.equal(result.actions.length, 1);
        assert.equal(result.actions[0].reason, 'no-antenna');
        assert.equal(result.actions[0].executed, false);
        assert.equal(service.bandLink.readState(globalCtx).seats.S1.last.reason, 'no-antenna');
        // 没有下发也要广播：页面靠这次刷新去读 last 并弹提示。
        assert.ok(result.broadcast, '无天线也要让页面刷新');
        assert.equal(result.broadcast.switch_follow_up, false);
    } finally {
        commands.resetForTests();
    }
});

test('联动成功必出绿字：广播→补刷→同一句成功文案，三处缺一不可', () => {
    const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const op = read('public/js/pages/op-page.mjs');
    const main = read('public/js/main.mjs');
    const serviceSrc = read('lib/devices/service.js');
    // 服务端：联动下发成功时带 switch_follow_up + 目标天线。
    assert.match(serviceSrc, /switch_follow_up: !!dispatched/);
    assert.match(serviceSrc, /antenna_id: dispatched \? dispatched\.antenna_id : null/);
    // 页面：广播体透传进 OP 页，随即进入与手动点击同一套补刷。
    assert.match(main, /ctx\.op\.handleDevices\(message\)/);
    assert.match(op, /const decided = linkNoticeForMessage\(t, info\);/);
    assert.match(op, /bandLinkFollow = \{antenna_id: targetId, at: Date\.now\(\)\}/);
    assert.match(op, /scheduleSwitchFollowUp\(\);/);
    /* 快照跳变可能被跨过：兜底分支必须也在，且与手动共用 antSwitchSuccessText。 */
    assert.match(op, /const linkFollow = bandLinkFollow && Date\.now\(\) - bandLinkFollow\.at <= 20000/);
    assert.match(op, /routed\.has\(bandLinkFollow\.antenna_id\)/);
    assert.match(op, /announceSwitchSuccess\(first, routeSwitchAcked\(info\)\)/);
    const i18n = read('public/js/i18n.js');
    assert.match(i18n, /'op\.device\.commandConfirmedSwitch': '已切换到 \{ant\}（设备已回执）'/);
});

/* ---------------- 绿字绑在 verified 那一刻：服务端主动推，不等快照 ---------------- */

test('回读确认即广播 switch-verified：绿字不必等下一次快照或补刷', () => {
    const events = require('../lib/devices/events.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext({});
    const seen = [];
    events.setSink(payload => seen.push(payload));
    try {
        runtime.updateEntry(globalCtx, 'sw-1', {
            switch: {state: 'pending', commanded: {in: 'ant3'}, ports: {}, acked: false, online: true}
        }, now);
        commands.trackRoute('ant-20', 'S1',
            [{device_id: 'sw-1', port: 'in', outlet: 'ant3'}], 'ANT 20m');
        commands.markSwitchVerified(globalCtx, 'sw-1', {in: 'ant3'});
        assert.equal(seen.length, 1, '确认那一刻必须推一条');
        assert.equal(seen[0].action, 'switch-verified');
        assert.equal(seen[0].antenna_id, 'ant-20');
        assert.equal(seen[0].acked, false, '没收到 ACK 时口径必须是 false');
        assert.equal(seen[0].antenna_name, 'ANT 20m', '广播要带天线名，页面不用先拉快照');
        const entry = runtime.stateOf(globalCtx, 'sw-1');
        assert.equal(entry.switch.state, 'verified');
        // 同一条 route 不会重复广播。
        commands.markSwitchVerified(globalCtx, 'sw-1', {in: 'ant3'});
        assert.equal(seen.length, 1);
    } finally {
        commands.resetForTests();
        events.resetForTests();
    }
});

test('多跳 route 只有每一跳都回读确认才广播，ACK 齐了才写「设备已回执」', () => {
    const events = require('../lib/devices/events.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext({});
    const seen = [];
    events.setSink(payload => seen.push(payload));
    try {
        for (const [id, outlets] of [['sw-1', {in: 'ant3'}], ['sw-2', {in: 'ant1'}]]) {
            runtime.updateEntry(globalCtx, id, {
                switch: {state: 'pending', commanded: outlets, ports: {}, acked: true, online: true}
            }, now);
        }
        commands.trackRoute('ant-7', 'S1', [
            {device_id: 'sw-1', port: 'in', outlet: 'ant3'},
            {device_id: 'sw-2', port: 'in', outlet: 'ant1'}
        ]);
        commands.markSwitchVerified(globalCtx, 'sw-1', {in: 'ant3'});
        assert.equal(seen.length, 0, '只确认了第一跳，不能说整条链路已切好');
        commands.markSwitchVerified(globalCtx, 'sw-2', {in: 'ant1'});
        assert.equal(seen.length, 1);
        assert.equal(seen[0].antenna_id, 'ant-7');
        assert.equal(seen[0].acked, true, '两跳都 ACK 过，文案才写「设备已回执」');
    } finally {
        commands.resetForTests();
        events.resetForTests();
    }
});

/* ---------------- 静默恢复：轮询帧对上目标口位就自动补确认 ---------------- */

test('设备静默恢复后第一帧对上目标口位：轮询直接补确认并广播，不用再换一次波段', async () => {
    const events = require('../lib/devices/events.js');
    const customPoll = require('../lib/devices/custom/poll.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [customSwitchRow()];
    const {devices} = service.splitRows(rows);
    const globalCtx = makeContext({});
    const seen = [];
    events.setSink(payload => seen.push(payload));
    const original = customKernel.read;
    try {
        runtime.updateEntry(globalCtx, 'sw-1', {
            switch: {state: 'unverified', commanded: {in: 'ant3'}, ports: {}, acked: false, online: true},
            last_command_ms: now.getTime()
        }, now);
        commands.trackRoute('ant-20', 'S1',
            [{device_id: 'sw-1', port: 'in', outlet: 'ant3'}], 'ANT 20m');
        // 设备恢复：这一次轮询读回了新口位。
        customKernel.read = async () => ({ok: true, values: {ports: {in: 'ant3'}},
            absent: [], errors: [], at: Date.now()});
        await customPoll.pollCustoms(globalCtx, devices, new Date(now.getTime() + 12000));
        const entry = runtime.stateOf(globalCtx, 'sw-1');
        assert.equal(entry.switch.state, 'verified', '恢复后的第一帧就该落成已确认');
        assert.equal(seen.length, 1);
        assert.equal(seen[0].action, 'switch-verified');
    } finally {
        customKernel.read = original;
        events.resetForTests();
    }
});

test('联动无天线的提示必须可见：电台卡渲染时就走提示，文案两种语言都有', () => {
    const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const op = read('public/js/pages/op-page.mjs');
    assert.match(op, /import \{[^}]*LINK_REJECT_REASONS as LINK_REJECT_REASONS_SHARED/);
    assert.match(op, /function noteBandLinkRejection\(entry\)/);
    assert.match(op, /const entry = bandLinkEntry\(\);\s*\n\s*\/\*[\s\S]{0,200}?\*\/\s*\n\s*noteBandLinkRejection\(entry\);/);
    assert.match(op, /opToast\(text\)/);
    /* 拒绝是结论，不能被「已发送，设备未回执」这条过程状态顶掉：
     * 现场这条走线常年 unconfirmed，缺了 keep 分支页面就什么都不显示。 */
    assert.match(op, /antSwitchNotice\.kind === 'link'/);
    assert.match(op, /antSwitchNotice = \{text: notice\.text, level: notice\.level, kind: notice\.kind, at: Date\.now\(\)\}/);
    const i18n = read('public/js/i18n.js');
    assert.match(i18n, /'op\.station\.reason\.no-antenna': '该频段没有本席位可达的天线'/);
    assert.match(i18n, /'op\.station\.reason\.no-antenna': 'No reachable antenna covers that band'/);
});

test('晚到的回读不冒充新结果：与当前目标口位对不上就不标 verified', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const rows = [customSwitchRow()];
    const globalCtx = makeContext({});
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'unverified', commanded: {in: 'ant4'}, ports: {}, online: true}
    }, now);
    /* 上一轮（目标 ant3）的后台等待现在才命中：不能把这条旧回读当成 ant4 的确认。 */
    commands.markSwitchVerified(globalCtx, 'sw-1', {in: 'ant3'});
    let entry = runtime.stateOf(globalCtx, 'sw-1');
    assert.notEqual(entry.switch.state, 'verified');
    assert.deepEqual(entry.switch.commanded, {in: 'ant4'});
    const stale = service.snapshot(globalCtx, rows, now);
    assert.equal(stale.switches['sw-1'].verified, false);

    // 与目标一致的回读照常确认。
    commands.markSwitchVerified(globalCtx, 'sw-1', {in: 'ant4'});
    entry = runtime.stateOf(globalCtx, 'sw-1');
    assert.equal(entry.switch.state, 'verified');
    assert.deepEqual(entry.switch.ports, {in: 'ant4'});
});

/* ---------------- tick → route：下发慢也不能拖住本轮判定 ---------------- */

test('bandLinkTick 走 route 也不等下发：慢链路 1.5s，本轮判定仍需毫秒级返回', async () => {
    commands.resetForTests();
    const started = [];
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    const slow = async item => {
        started.push(item);
        await gate;
        return {ok: true};
    };
    commands.setTransports({select: slow, switchSelect: slow});
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(14020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        const begin = Date.now();
        const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
        const ms = Date.now() - begin;
        assert.ok(ms <= 300, '本轮判定不能被下发拖住，实际 ' + ms + 'ms');
        assert.equal(result.actions.length, 1);
        assert.equal(result.actions[0].executed, true, '派发成功就是已执行');
        assert.equal(started.length, 1, '下发本身仍要真的发出去');
        assert.equal(result.broadcast.switch_follow_up, true, '广播照旧带目标天线');
    } finally {
        release();
        await new Promise(resolve => setTimeout(resolve, 10));
        commands.resetForTests();
    }
});

/* ---------------- 拒绝轮也要能被页面看见（广播不再只看 actions） ---------------- */

test('拒绝轮没有 action 也广播：页面靠这次刷新去读 band_link.last 并弹提示', () => {
    const before = {seats: {S1: {enabled: true, seen_band: '20m',
        last: {ts: '2026-03-01T12:00:00.000Z', band: '20m', reason: 'already'}}}};
    const marks = service.bandLinkSeatMarks(before);
    // 原地改（bandLink.tick 的写法）：结论时间戳变了，但本轮没有产出 action。
    const state = {seats: {S1: {enabled: true, seen_band: '40m',
        last: {ts: '2026-03-01T12:00:05.000Z', band: '40m', reason: 'no-antenna'}}}};
    assert.equal(service.bandLinkSeatMarksChanged(marks, state), true, '拒绝结论变了就要广播');
    assert.equal(service.bandLinkSeatMarksChanged(marks, before), false, '没变化就不刷页面');
});

test('拒绝轮在真 tick 上也带广播（actions 为空也不许静默）', async () => {
    commands.resetForTests();
    commands.setTransports({select: async () => ({ok: true}), switchSelect: async () => ({ok: true})});
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(21020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
        assert.equal(result.actions.length, 1);
        assert.equal(result.actions[0].reason, 'no-antenna');
        assert.ok(result.broadcast, '拒绝轮必须有广播');
        assert.equal(result.broadcast.action, 'band-link-tick');
        assert.equal(result.broadcast.switch_follow_up, false);
        assert.equal(result.broadcast.seat, 'S1');
        assert.equal(result.broadcast.last.reason, 'no-antenna', '结论要随广播走，页面才画得出黄字');
        assert.equal(result.broadcast.last.band, '15m');
    } finally {
        commands.resetForTests();
    }
});

/* ---------------- 收尾：不留定时器/套接字，进程要能自然退出 ---------------- */

test('联动相关用例跑完不留定时器与套接字', async () => {
    /* 前台回读等待在 race 落定后必须收手，后台等待必须能一次收掉：
     * 漏一个就会让 `node --test` 跑完不退出（EXIT=124）。 */
    commands.abortPendingReadbacks();
    await new Promise(resolve => setTimeout(resolve, 250));
    const live = process.getActiveResourcesInfo()
        .filter(item => item === 'Timeout' || item === 'TCPConnectWrap' || item === 'TCPSocketWrap');
    assert.deepEqual(live, [], '不得残留定时器/套接字：' + live.join(','));
});


/* ---------------- 广播体 → 提示文案（页面与用例共用一份纯函数） ---------------- */

test('link-notice：广播体直接给出绿字/黄字，页面不必等快照', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.station.reason.no-antenna': '该频段没有本席位可达的天线',
        'op.device.commandConfirmedSwitch': '已切换到 {ant}（设备已回执）',
        'op.device.switchConfirmedReadback': '已切换到 {ant}（回读已确认）'
    };
    const t = (key, params) => (dict[key] || key).replace('{ant}', params && params.ant || '');

    const verified = notice.linkNoticeForMessage(t, {
        type: 'devices', action: 'switch-verified',
        antenna_id: 'ant-20', antenna_name: 'ANT 40m', acked: false, seat: 'S1'
    });
    assert.equal(verified.notice.text, '已切换到 ANT 40m（回读已确认）');
    assert.equal(verified.notice.level, 'good');
    assert.equal(verified.followAntenna, 'ANT 40m');

    const acked = notice.successNotice(t, {antenna_name: 'ANT 40m', acked: true});
    assert.equal(acked.text, '已切换到 ANT 40m（设备已回执）', 'acked=true 才写「设备已回执」');

    const rejected = notice.linkNoticeForMessage(t, {
        type: 'devices', action: 'band-link-tick', seat: 'S1',
        last: {band: '40m', reason: 'no-antenna', ts: '2026-03-01T12:00:00.000Z'}
    });
    assert.equal(rejected.notice.text, '40M 该频段没有本席位可达的天线');
    assert.equal(rejected.notice.level, 'warn', '拒绝必须是黄字');
    assert.equal(rejected.notice.key, 'no-antenna|2026-03-01T12:00:00.000Z', '同一结论只提示一次');
    // 已切换成功的 tick 不带拒绝结论，不该冒黄字。
    assert.equal(notice.linkNoticeForMessage(t, {action: 'band-link-tick',
        last: {band: '40m', reason: 'already', ts: 'x'}}).notice, null);
});

test('OP 页的提示由广播体直接驱动，不再只靠 3 秒快照', () => {
    const op = require('fs').readFileSync(require('path').join(__dirname, '..',
        'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    assert.match(op, /import \{[^}]*linkNoticeForMessage[^}]*\} from '\.\.\/\.\.\/shared\/op\/link-notice\.mjs/);
    /* handleDevices 里必须当场画：绿字走 announceSwitchSuccess，黄字走 paint + toast。 */
    assert.match(op, /const decided = linkNoticeForMessage\(t, info\);/);
    /* 拒绝只走 noteLinkRejection 一条路：key 比对与新鲜度都在里面，
     * 两条通道各发一帧时才不会弹两次 toast。 */
    assert.match(op, /noteLinkRejection\(info && info\.last\)/);
    /* 换波段那一刻也要主动补刷：广播万一没到，也不能等 3 秒轮询。 */
    assert.match(op, /if \(band && band !== lastStationBand\) \{[\s\S]{0,120}?scheduleSwitchFollowUp\(\);/);
});

test('广播到达即渲染：报文→DOM 同一拍，不等快照也不留定时器', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.station.reason.no-antenna': '该频段没有本席位可达的天线',
        'op.device.commandConfirmedSwitch': '已切换到 {ant}（设备已回执）',
        'op.device.switchConfirmedReadback': '已切换到 {ant}（回读已确认）'
    };
    const t = (key, params) => (dict[key] || key).replace('{ant}', (params && params.ant) || '');
    /* 最小 DOM：只放 op-page 真正写的两个节点（天线区 note 与 toast）。 */
    const note = {textContent: '', className: 'op-bottom-note'};
    const toast = {textContent: '', visible: false};
    let seenKey = '';
    /* 与 op-page.handleDevices 同一顺序：算结论 → 写 DOM → （拒绝时）toast。 */
    function deliver(message) {
        const started = process.hrtime.bigint();
        const decided = notice.linkNoticeForMessage(t, message);
        let duplicated = false;
        if (decided.notice) {
            note.textContent = decided.notice.text;
            note.className = 'op-bottom-note ' + decided.notice.level;
            if (decided.notice.kind === 'link') {
                duplicated = decided.notice.key === seenKey;
                if (!duplicated) {
                    seenKey = decided.notice.key;
                    toast.textContent = decided.notice.text;
                    toast.visible = true;
                }
            }
        }
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        return {ms, duplicated};
    }

    const verified = deliver({type: 'devices', action: 'switch-verified', antenna_id: 'ant-20',
        antenna_name: 'ANT 40m', acked: false, seat: 'S1'});
    assert.equal(note.textContent, '已切换到 ANT 40m（回读已确认）');
    assert.match(note.className, /good/);
    assert.ok(verified.ms < 20, '报文→DOM 必须在同一拍内完成，实际 ' + verified.ms.toFixed(1) + 'ms');

    note.textContent = ''; note.className = 'op-bottom-note'; toast.visible = false;
    const rejected = deliver({type: 'devices', action: 'band-link-tick', seat: 'S1',
        last: {band: '40m', reason: 'no-antenna', ts: '2026-03-01T12:00:00.000Z'}});
    assert.equal(note.textContent, '40M 该频段没有本席位可达的天线');
    assert.match(note.className, /warn/);
    assert.equal(toast.textContent, note.textContent, 'toast 与黄字同一句');
    assert.equal(toast.visible, true);
    assert.ok(rejected.ms < 20, '拒绝提示同样同一拍渲染，实际 ' + rejected.ms.toFixed(1) + 'ms');

    assert.equal(deliver({type: 'devices', action: 'band-link-tick', seat: 'S1',
        last: {band: '40m', reason: 'no-antenna', ts: '2026-03-01T12:00:00.000Z'}}).duplicated, true);
    assert.equal(seenKey, 'no-antenna|2026-03-01T12:00:00.000Z');
});

/* ---------------- 拒绝链路的「发出端」：判定 → 广播体 → WS 节点 ---------------- */

test('拒绝轮广播真的接到 WS 节点上（flow 发出端不打折）', () => {
    const fs = require('fs');
    const path = require('path');
    const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flow.json'), 'utf8'));
    const node = flow.find(item => item.id === 'dxdev00000000b3');
    assert.ok(node, 'band-link 执行节点必须在');
    assert.equal(node.outputs, 2, 'band-link 节点必须有两个出口：审计 + 广播');
    assert.ok(node.wires[1].includes('dxc000000000000e'), '第二个出口必须接到 WS 广播节点');
    const ws = flow.find(item => item.id === 'dxc000000000000e');
    assert.equal(ws.type, 'websocket out');
    /* 广播体必须由 bandLinkTick 的返回值构造：拒绝轮（actions 为空）也一样。 */
    assert.match(node.func, /const broadcast = result\.broadcast/);
    /* 现场实测：只靠返回值分发时，无下发轮的第二出口没有帧；改成显式 node.send。 */
    assert.match(node.func, /if \(broadcast\) node\.send\(\[null, broadcast\]\);/);
    /* 打点：拒绝轮也要在日志里看得见原因（现场靠这一行定位）。 */
    assert.match(node.func, /item\.reason/);
});

test('版本位一条链：index.html → main.mjs → op-page.mjs 同版本', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..');
    const index = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
    const main = fs.readFileSync(path.join(root, 'public', 'js', 'main.mjs'), 'utf8');
    const mainPin = /js\/main\.mjs\?v=([\d.]+)/.exec(index);
    const opPin = /pages\/op-page\.mjs\?v=([\d.]+)/.exec(main);
    assert.ok(mainPin && opPin, 'index.html 与 main.mjs 的版本位都要在');
    assert.equal(mainPin[1], opPin[1],
        'main.mjs 与 op-page.mjs 必须同版本位，否则老浏览器只换掉其中一份');
    /* 本版必须高于修 no-antenna 提示之前的 2.4.54，老缓存才会失效。 */
    assert.ok(Number(opPin[1].split('.').pop()) >= 55, '版本位要升到含本次修复的一档');
});

test('波段无可用天线时，卡片空态不许把联动拒绝的黄字清掉', () => {
    const fs = require('fs');
    const path = require('path');
    const op = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    assert.match(op, /const keepNotice = !!antSwitchNotice && \(antSwitchNotice\.kind === 'link'/);
    assert.match(op, /if \(keepNotice\) \{\s*paintAntSwitchNote\(\);\s*return;\s*\}/);
    /* 清空提示只该发生在没有结论的时候。 */
    assert.match(op, /antSwitchNotice = null;\s*\}\s*\};/);
});

/* ---------------- 发出端：真跑 b3 函数体，看第二出口有没有值 ---------------- */

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** 用桩把 flow 里的函数节点跑起来：真的执行 node.func，不是读代码推断。 */
async function runFlowNode(id, msg, dx) {
    const fs = require('fs');
    const path = require('path');
    const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flow.json'), 'utf8'));
    const node = flow.find(item => item.id === id);
    assert.ok(node && node.func, id + ' 必须是函数节点');
    const sent = [];
    const logs = [];
    const sandbox = {
        node: {
            send: payload => sent.push(payload),
            log: text => logs.push(text),
            warn: text => logs.push(text),
            error: text => logs.push(String(text))
        },
        global: {
            get: key => (key === 'dx' ? dx : undefined),
            set: () => {}
        },
        RED: {util: {}},
        env: {get: () => undefined},
        context: {get: () => undefined, set: () => {}},
        flow: {get: () => undefined, set: () => {}},
        util: {},
        STATUS: () => {}
    };
    const fn = new AsyncFunction('msg', 'node', 'global', 'RED', 'env', 'context', 'flow', 'util', 'STATUS',
        node.func);
    const returned = await fn(msg, sandbox.node, sandbox.global, sandbox.RED, sandbox.env,
        sandbox.context, sandbox.flow, sandbox.util, sandbox.STATUS);
    return {sent, logs, returned, node};
}

function fakeDx(tick) {
    return {
        ready: {whenReady: async () => {}},
        devices: {
            setBroadcastSink: () => {},
            rememberSnapshotRows: () => {},
            bandLinkTick: async () => tick
        }
    };
}

test('b3 真跑：无 action 但结论变了时，第二出口必须收到带 type/seat/last 的 payload', async () => {
    const tick = {
        actions: [], sql: [],
        broadcast: {
            type: 'devices', action: 'band-link-tick', switch_follow_up: false,
            antenna_id: null, antenna_name: '', seat: 'S1',
            last: {ts: '2026-03-01T12:00:00.000Z', band: '6m', reason: 'no-antenna', antenna_id: null}
        }
    };
    const {sent, returned, node} = await runFlowNode('dxdev00000000b3', {payload: []}, fakeDx(tick));
    assert.equal(sent.length, 1, '必须显式发一次广播，不能只靠返回值');
    const [first, second] = sent[0];
    assert.equal(first, null, '第一出口（审计）这轮没有 SQL');
    assert.ok(second && second.payload, '第二出口必须带 payload');
    assert.equal(second.payload.type, 'devices');
    assert.equal(second.payload.seat, 'S1');
    assert.equal(second.payload.last.reason, 'no-antenna');
    assert.equal(second.payload.last.band, '6m');
    assert.equal(second.payload.action, 'band-link-tick');
    /* 返回值仍要给审计出口留位置，但不能再把广播塞回返回值（现场那条不生效）。 */
    assert.ok(Array.isArray(returned));
    assert.equal(returned[1], null, '广播已走 node.send，返回值第二口置空避免重复');
    assert.equal(node.wires[1].includes('dxc000000000000e'), true, '第二出口必须接 WS 节点');
});

test('b3 真跑：真下发的轮次也不重复发两条（返回值不再带广播）', async () => {
    const tick = {
        actions: [{seat: 'S1', band: '20m', from: '15m', reason: 'band-change', executed: true, antenna_id: 'ant-20'}],
        sql: ['UPDATE x'],
        broadcast: {
            type: 'devices', action: 'band-link-tick', switch_follow_up: true,
            antenna_id: 'ant-20', antenna_name: 'ANT 20m', seat: 'S1', last: null
        }
    };
    const {sent, returned} = await runFlowNode('dxdev00000000b3', {payload: []}, fakeDx(tick));
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1].payload.switch_follow_up, true);
    assert.equal(sent[0][1].payload.antenna_name, 'ANT 20m');
    assert.equal(returned[0].topic, 'UPDATE x', '审计 SQL 仍从第一出口回去');
});

test('拒绝轮同时走 lib 广播出口（现场已验证能到浏览器的那条）', async () => {
    const events = require('../lib/devices/events.js');
    const seen = [];
    events.setSink(payload => seen.push(payload));
    commands.resetForTests();
    commands.setTransports({select: async () => ({ok: true}), switchSelect: async () => ({ok: true})});
    try {
        const station = fakeStation();
        const globalCtx = makeContext({radioStates: {'PC-A:1': station.radio(21020)}});
        await service.handle(globalCtx, station.rows,
            {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}, station.now);
        const result = await service.bandLinkTick(globalCtx, station.rows, station.now);
        assert.ok(result.broadcast, '返回值里要有广播');
        assert.equal(seen.length, 1, '无下发轮必须额外走一遍 lib 出口');
        assert.equal(seen[0].action, 'band-link-tick');
        assert.equal(seen[0].last.reason, 'no-antenna');
        assert.equal(seen[0].seat, 'S1');
    } finally {
        commands.resetForTests();
        events.resetForTests();
    }
});


test('两条通道各来一帧，同一结论只弹一次 toast', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {'op.station.reason.no-antenna': '该频段没有本席位可达的天线',
        'op.station.reason.occupied': '目标天线已被占用'};
    const t = key => dict[key] || key;
    /* 与 op-page.noteLinkRejection 同一口径：key 比对 + 120s 新鲜度，先比对再弹。 */
    let lastLinkRejectKey = '';
    let toasts = 0;
    let text = '';
    function noteLinkRejection(last) {
        const decided = notice.rejectNotice(t, last);
        if (!decided) return false;
        if (decided.key === lastLinkRejectKey) return false;
        const at = Date.parse(String((last && last.ts) || ''));
        if (!Number.isFinite(at) || Date.now() - at > 120000) return false;
        lastLinkRejectKey = decided.key;
        text = decided.text;
        toasts += 1;
        return true;
    }
    const ts = new Date().toISOString();
    const frame = {band: '6m', reason: 'no-antenna', ts};
    /* b3 的 node.send 与 lib 的 events.emit 各一帧（现场间隔 ~2ms）。 */
    assert.equal(noteLinkRejection(frame), true);
    assert.equal(noteLinkRejection(frame), false, '第二帧不许再弹');
    assert.equal(toasts, 1);
    assert.equal(text, '6M 该频段没有本席位可达的天线');
    /* 新结论（另一条、带新时间戳）照常提示一次。 */
    const other = {band: '6m', reason: 'occupied', ts: new Date(Date.now() + 1000).toISOString()};
    assert.equal(noteLinkRejection(other), true);
    assert.equal(noteLinkRejection(other), false);
    assert.equal(toasts, 2, '不同结论各一次');
    /* 陈年结论（>120s）不弹：页面刷新不该重播旧提示。 */
    assert.equal(noteLinkRejection({band: '6m', reason: 'no-antenna',
        ts: new Date(Date.now() - 300000).toISOString()}), false);
    assert.equal(toasts, 2);
});

/* ---------------- 手动点击：ACK 档不能被 0.1 秒后的回读确认顶掉 ---------------- */

test('手动点击后 2 秒内 note 文本至多变化一次，最终停在「设备已回执」档', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.device.commandConfirmedSwitch': '已切换到 {ant}（设备已回执）',
        'op.device.switchConfirmedReadback': '已切换到 {ant}（回读已确认）'
    };
    const t = (key, params) => (dict[key] || key).replace('{ant}', (params && params.ant) || '');
    /* 现场时间轴：0.36s 手动 ACK 落 notice，0.47s switch-verified（acked=false）到达。 */
    const started = Date.now();
    let current = notice.nextSuccessNotice(null, {
        text: notice.successNotice(t, {antenna_name: 'ANT-6m', acked: true}).text,
        level: 'good', kind: 'switch', acked: true, at: started + 360
    });
    const texts = [current.text];
    /* 0.47s：服务端 switch-verified 带 acked=false（联动/回读档）。 */
    current = notice.nextSuccessNotice(current, {
        text: notice.successNotice(t, {antenna_name: 'ANT-6m', acked: false}).text,
        level: 'good', kind: 'switch', acked: false, at: started + 470
    });
    texts.push(current.text);
    /* 1.2s 再来一条同档回读确认（快照跳变路径）。 */
    current = notice.nextSuccessNotice(current, {
        text: notice.successNotice(t, {antenna_name: 'ANT-6m', acked: false}).text,
        level: 'good', kind: 'switch', acked: false, at: started + 1200
    });
    texts.push(current.text);

    assert.equal(new Set(texts).size, 1, '2 秒窗口内文案只该有一个值，实际：' + texts.join(' → '));
    assert.equal(current.text, '已切换到 ANT-6m（设备已回执）');

    /* 保鲜期过后（>1.5s）自然切到回读档：语义没丢，只是不闪。 */
    current = notice.nextSuccessNotice(current, {
        text: notice.successNotice(t, {antenna_name: 'ANT-6m', acked: false}).text,
        level: 'good', kind: 'switch', acked: false, at: started + 2200
    });
    assert.equal(current.text, '已切换到 ANT-6m（回读已确认）');
});

test('联动路径文案不变：没有 ACK 就只写「回读已确认」，且不会被保鲜逻辑吞掉', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.device.commandConfirmedSwitch': '已切换到 {ant}（设备已回执）',
        'op.device.switchConfirmedReadback': '已切换到 {ant}（回读已确认）'
    };
    const t = (key, params) => (dict[key] || key).replace('{ant}', (params && params.ant) || '');
    const now = Date.now();
    const first = notice.nextSuccessNotice(null, {
        text: '已切换到 ANT 40m（回读已确认）', level: 'good', kind: 'switch', acked: false, at: now
    });
    assert.equal(first.text, '已切换到 ANT 40m（回读已确认）');
    /* 再来一条同样带 acked=false 的确认：文案保持一致（不出现 ACK 档）。 */
    const second = notice.nextSuccessNotice(first, {
        text: '已切换到 ANT 40m（回读已确认）', level: 'good', kind: 'switch', acked: false, at: now + 300
    });
    assert.equal(second.text, '已切换到 ANT 40m（回读已确认）');
    /* 后来真拿到 ACK：能升级到「设备已回执」，保鲜只挡降级不挡升级。 */
    const upgraded = notice.nextSuccessNotice(second, {
        text: notice.successNotice(t, {antenna_name: 'ANT 40m', acked: true}).text,
        level: 'good', kind: 'switch', acked: true, at: now + 900
    });
    assert.equal(upgraded.text, '已切换到 ANT 40m（设备已回执）');
});

test('OP 页手动成功文案也过保鲜：两处都走 nextSuccessNotice', () => {
    const op = require('fs').readFileSync(require('path').join(__dirname, '..',
        'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    assert.match(op, /nextSuccessNotice\(antSwitchNotice, \{/);
    assert.match(op, /antSwitchNotice = warn \? candidate : nextSuccessNotice\(antSwitchNotice, candidate\);/);
    const notice = require('fs').readFileSync(require('path').join(__dirname, '..',
        'public', 'shared', 'op', 'link-notice.mjs'), 'utf8');
    assert.match(notice, /export const ACK_TIER_HOLD_MS = 1500;/);
});

/* ---------------- 波段拦截的两套文案：点某副天线 vs 整波段无候选 ---------------- */

test('点不支持当前波段的天线：只说该天线，不带「该波段没有可用天线」', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.device.bandBlocked': '该波段没有可用天线，未下发',
        'op.device.antennaBandBlocked': '该天线不支持当前波段，未下发',
        'dev.error.band-mismatch': '该天线不支持 {band}，可用 {bands}'
    };
    const t = (key, params) => (dict[key] || key)
        .replace('{band}', (params && params.band) || '')
        .replace('{bands}', (params && params.bands) || '');
    const note = ' · ' + t('dev.error.band-mismatch', {band: '6m', bands: '20m / 15m / 10m'});

    const clicked = notice.bandBlockedMessage(t, {antenna: true, note});
    assert.equal(clicked, '该天线不支持 6m，可用 20m / 15m / 10m');
    assert.ok(!clicked.includes('该波段没有可用天线'), '点单一副天线时不能说整个波段没有天线');

    // 服务端没带 band/bands 时给一句兜底，同样只针对这副天线。
    assert.equal(notice.bandBlockedMessage(t, {antenna: true, note: ''}),
        '该天线不支持当前波段，未下发');

    // 整波段无候选（联动/没有具体天线）：才说全波段，且仍带原因。
    const whole = notice.bandBlockedMessage(t, {antenna: false, note});
    assert.equal(whole, '该波段没有可用天线，未下发 · 该天线不支持 6m，可用 20m / 15m / 10m');
    assert.equal(notice.bandBlockedMessage(t, {antenna: false, note: ''}),
        '该波段没有可用天线，未下发');
});

test('文案分流的两个键中英都齐，页面两处拦截都走 bandBlockedMessage', () => {
    const fs = require('fs');
    const path = require('path');
    const i18n = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'i18n.js'), 'utf8');
    assert.match(i18n, /'op\.device\.bandBlocked': '该波段没有可用天线，未下发'/);
    assert.match(i18n, /'op\.device\.antennaBandBlocked': '该天线不支持当前波段，未下发'/);
    assert.match(i18n, /'op\.device\.bandBlocked': 'No usable antenna on this band — nothing was sent'/);
    assert.match(i18n, /'op\.device\.antennaBandBlocked': 'That antenna does not cover this band — nothing was sent'/);
    const op = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    assert.equal((op.match(/bandBlockedMessage\(t, \{/g) || []).length, 2,
        '两处波段拦截都必须走分流函数，不能再自己拼 bandBlocked');
    assert.ok(!op.includes("t('op.device.bandBlocked')"), '页面不许再直接拼「该波段没有可用天线」');
});

test('芯片路径只传 {id} 也必须走「该天线」分支（现场 46cf94b 的分流失效）', async () => {
    const fs = require('fs');
    const path = require('path');
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.device.bandBlocked': '该波段没有可用天线，未下发',
        'op.device.antennaBandBlocked': '该天线不支持当前波段，未下发',
        'dev.error.band-mismatch': '该天线不支持 {band}，可用 {bands}'
    };
    const t = (key, params) => (dict[key] || key)
        .replace('{band}', (params && params.band) || '')
        .replace('{bands}', (params && params.bands) || '');
    const note = ' · ' + t('dev.error.band-mismatch', {band: '6m', bands: '20m / 15m / 10m'});

    /* 从 op-page 里取真实的 isAntennaTarget 判定，避免用例自己另写一套口径。 */
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    const start = source.indexOf('function isAntennaTarget(device, body) {');
    assert.ok(start > 0, 'op-page 必须有 isAntennaTarget');
    const end = source.indexOf('\n    function errorNote', start);
    const bodyText = source.slice(start, end);
    const isAntennaTarget = new Function('return (' + bodyText.replace('function isAntennaTarget', 'function') + ')')();

    /* 现场那两种入参：chip 的 {id}，以及放宽后补的 type。 */
    const chipDevice = {id: 'ant-6m'};
    const chipBody = {command: 'route', device_id: 'ant-6m'};
    assert.equal(isAntennaTarget(chipDevice, chipBody), true, '只给 {id} 也必须认成「点了具体天线」');
    assert.equal(isAntennaTarget({id: 'ant-6m', type: 'antenna'}, chipBody), true);
    /* 整波段/无具体天线：device 是别的类型，body 也没有指向该 id。 */
    assert.equal(isAntennaTarget({id: 'sw-1', type: 'switch'}, {command: 'select'}), false);

    /* 关键断言：芯片路径的文案只出该天线，不带「该波段没有可用天线」。 */
    const chipText = notice.bandBlockedMessage(t, {
        antenna: isAntennaTarget(chipDevice, chipBody), note
    });
    assert.equal(chipText, '该天线不支持 6m，可用 20m / 15m / 10m');
    assert.ok(!chipText.includes('该波段没有可用天线'));

    /* 页面实现必须真的传 type，且两处都走放宽后的判定。 */
    assert.match(source, /runDeviceCommand\(chip, \{id: antennaId, type: 'antenna'\}/);
    assert.equal((source.match(/antenna: isAntennaTarget\(/g) || []).length, 2);
});

/* ---------------- 成功提示：从哪副切到哪副（0.4.30 现场反馈） ---------------- */

test('成功文案写成「已从 {原天线} 切换到 {目标天线}」，两种降级不编造来源', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {
        'op.device.commandConfirmed': '设备已回执，切换成功',
        'op.device.commandConfirmedSwitch': '已切换到 {ant}（设备已回执）',
        'op.device.switchConfirmedReadback': '已切换到 {ant}（回读已确认）',
        'op.device.switchFromAcked': '已从 {from} 切换到 {to}（设备已回执）',
        'op.device.switchFromReadback': '已从 {from} 切换到 {to}（回读已确认）'
    };
    const t = (key, params) => (dict[key] || key)
        .replace('{ant}', (params && params.ant) || '')
        .replace('{from}', (params && params.from) || '')
        .replace('{to}', (params && params.to) || '');

    /* 正常态：回读已确认（联动常态，acked=false）。 */
    assert.equal(notice.successText(t, {from: 'ANT-20/15/10', to: '单波段天线80M', acked: false}),
        '已从 ANT-20/15/10 切换到 单波段天线80M（回读已确认）');
    /* 手动点击拿到 ACK：同一句结构，只换分档。 */
    assert.equal(notice.successText(t, {from: 'ANT-20/15/10', to: '单波段天线80M', acked: true}),
        '已从 ANT-20/15/10 切换到 单波段天线80M（设备已回执）');

    /* 降级一：页面刚打开/首次切换，原天线未知。 */
    assert.equal(notice.successText(t, {from: '', to: '单波段天线80M', acked: false}),
        '已切换到 单波段天线80M（回读已确认）');
    /* 降级二：来源与目标同一副（重复确认），不写成「已从 A 切到 A」。 */
    assert.equal(notice.successText(t, {from: '单波段天线80M', to: '单波段天线80M', acked: false}),
        '已切换到 单波段天线80M（回读已确认）');

    /* 目标名缺失才落到最泛的一句，分档仍可区分。 */
    assert.equal(notice.successText(t, {from: 'ANT-20', to: '', acked: true}), '设备已回执，切换成功');
    /* 中英文都齐（无缺键）。 */
    const i18n = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'i18n.js'), 'utf8');
    assert.match(i18n, /'op\.device\.switchFromAcked': '已从 \{from\} 切换到 \{to\}（设备已回执）'/);
    assert.match(i18n, /'op\.device\.switchFromReadback': '已从 \{from\} 切换到 \{to\}（回读已确认）'/);
    assert.match(i18n, /'op\.device\.switchFromAcked': 'Switched to \{to\} from \{from\} \(device acknowledged\)'/);
    assert.match(i18n, /'op\.device\.switchFromReadback': 'Switched to \{to\} from \{from\} \(readback confirmed\)'/);
});

test('原天线只取「已回读确认」的那一副，未回读期间不把目标当来源', () => {
    const op = require('fs').readFileSync(require('path').join(__dirname, '..',
        'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    /* 成功文案只走统一入口，手动与联动共用。 */
    assert.match(op, /return successText\(t, \{/);
    assert.match(op, /function previousAntennaName\(targetName\) \{/);
    /* 更新点必须在「未回读」判断之后：否则 routed 还是目标本身。 */
    assert.match(op, /if \(!antSwitchUnconfirmed && routed\.size\) \{[\s\S]{0,800}?lastRoutedAntenna = \{id: String\(currentId\),/);
    /* 两处成功提示都带原天线。 */
    assert.match(op, /antSwitchSuccessText\(name, acked === true, previousAntennaName\(name\)\)/);
    assert.match(op, /antSwitchSuccessText\(antennaName, ackedNow,\s*previousAntennaName\(deviceLabel\(antennaName\)\)\)/);
    /* 保鲜逻辑与分档键未变。 */
    assert.match(op, /nextSuccessNotice\(antSwitchNotice, \{/);
});

/* ---------------- 联动结论行：{原天线} → {目标天线}（现场 5 副天线名） ---------------- */

test('结论行写成「原 → 目标」：不重复波段、不带 reason 字样、无来源时降级', async () => {
    const notice = await import('../public/shared/op/link-notice.mjs');
    const dict = {'op.station.linkSwitchTo': '切换到 {ant}'};
    const t = (key, params) => (dict[key] || key).replace('{ant}', (params && params.ant) || '');
    /* 现场实际的五副天线名（v0.4.30 只读取证）。 */
    const FIELD = ['10M 5EL', '15M 4EL', '80M V', '40M 2EL', '20M 3EL'];

    const line = notice.linkSwitchLine(t, {
        reason: 'single-band', band: '80m',
        antenna_name: '80M V', from_antenna_name: '40M 2EL'
    });
    assert.equal(line, '40M 2EL → 80M V');
    /* 波段不许再拼一次（现场原写法是「切到单频段天线 80M → 80M V」）。 */
    assert.ok(!line.includes('80M → 80M'), '波段重复：' + line);
    assert.ok(!line.includes('切到单频段天线'), 'reason 不进主句：' + line);
    assert.ok(!/\b80M\b.*\b80m\b/i.test(line));

    /* 五副天线两两组合都只出现一次波段前缀。 */
    for (const from of FIELD) {
        for (const to of FIELD) {
            const text = notice.linkSwitchLine(t, {reason: 'preferred',
                antenna_name: to, from_antenna_name: from});
            if (from === to) {
                assert.equal(text, '切换到 ' + to, 'from===to 不许写成 A → A');
                continue;
            }
            assert.equal(text, from + ' → ' + to);
            const band = to.split(' ')[0];
            assert.equal(text.split(band).length - 1, 1, '目标波段只能出现一次：' + text);
        }
    }

    /* 降级一：原天线未知（首次 / 页面刚开）。 */
    assert.equal(notice.linkSwitchLine(t, {reason: 'only', antenna_name: '80M V'}),
        '切换到 80M V');
    /* 降级二：只有 id 没有名字时也按 id 降级，不编造名字。 */
    assert.equal(notice.linkSwitchLine(t, {reason: 'single-band', antenna_id: 'ant-80'}),
        '切换到 ant-80');
    /* 目标都没有：返回空串，由调用方回落到 reason 文案。 */
    assert.equal(notice.linkSwitchLine(t, {reason: 'single-band'}), '');

    /* 三类原因都走同一句格式。 */
    for (const reason of ['single-band', 'only', 'preferred']) {
        assert.equal(notice.linkSwitchLine(t, {reason, antenna_name: '80M V',
            from_antenna_name: '20M 3EL'}), '20M 3EL → 80M V');
    }
});

test('结论行的原天线由服务端给出：从 routed_by 反查，切完立刻写进 last', async () => {
    const bandLink = require('../lib/devices/band-link.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const state = {seats: {S1: {enabled: true, operator: 'BG7TVF'}}};
    const antennas = [
        /* 席位此刻接在 40M 2EL 上（routed_by 来自 ownership 投影）。 */
        {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
        {id: 'ant-80', name: '80M V', bands: ['80m'], routed_by: []}
    ];
    const routed = [];
    const result = await bandLink.tick({
        now, state,
        seats: [{seat: 'S1', band: '80m', online: true,
            reachable: ['ant-40', 'ant-80']}],
        antennas,
        route: async request => {
            routed.push(request);
            return {status: 200, payload: {ok: true}, sql: [], broadcast: null};
        }
    });
    assert.equal(routed.length, 1, '换波段必须真的下发一次');
    assert.equal(routed[0].antenna_id, 'ant-80');
    const last = state.seats.S1.last;
    assert.equal(last.reason, 'single-band');
    assert.equal(last.antenna_name, '80M V', '目标天线名');
    assert.equal(last.from_antenna_name, '40M 2EL', '原天线必须记进 last，结论行才画得出 A → B');
    assert.equal(last.from_antenna_id, 'ant-40');

    /* 已经在本波段天线上（already）：来源与目标同一副，不许留成 A → A 的原料。 */
    const state2 = {seats: {S1: {enabled: true}}};
    await bandLink.tick({
        now, state: state2,
        seats: [{seat: 'S1', band: '80m', online: true, reachable: ['ant-80']}],
        antennas: [{id: 'ant-80', name: '80M V', bands: ['80m'], routed_by: ['S1']}],
        route: async () => ({status: 200, payload: {ok: true}})
    });
    const last2 = state2.seats.S1.last;
    assert.equal(last2.reason, 'already');
    assert.equal(last2.from_antenna_name, '', '目标自己不算来源');

    /* 下发失败/未回执分支也要保留原天线（结论行会从「切换」变成黄字，但仍要一致）。 */
    const state3 = {seats: {S1: {enabled: true}}};
    await bandLink.tick({
        now, state: state3,
        seats: [{seat: 'S1', band: '15m', online: true, reachable: ['ant-40', 'ant-15']}],
        antennas: [
            {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
            {id: 'ant-15', name: '15M 4EL', bands: ['15m'], routed_by: []}
        ],
        route: async () => ({status: 500, payload: {ok: false, error: 'boom'}})
    });
    assert.equal(state3.seats.S1.last.reason, 'route-failed');
    assert.equal(state3.seats.S1.last.from_antenna_name, '40M 2EL');

    /* 结论行的文案拼装只有一个入口：页面不许自己再拼 band / reason。 */
    const op = require('fs').readFileSync(require('path').join(__dirname, '..',
        'public', 'js', 'pages', 'op-page.mjs'), 'utf8');
    assert.match(op, /const line = linkSwitchLine\(t, \{/);
    assert.ok(!op.includes("reason + band + ' → ' + antenna"), '旧写法必须删掉');
    /* reason 只进 tooltip。 */
    assert.match(op, /function linkNoteTitle\(entry\)/);
    assert.match(op, /title="' \+ esc\(linkNoteTitle\(entry\)\)/);
});

/* ---------------- last 的原天线必须能落盘/回读（现场 3 秒快照一覆盖就丢） ---------------- */

test('原天线经 sanitizeLast 写盘再读回仍在，/api/devices 的 last 带 from_antenna_name', async () => {
    const bandLink = require('../lib/devices/band-link.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext({});
    const antennas = [
        {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
        {id: 'ant-80', name: '80M V', bands: ['80m'], routed_by: []}
    ];
    bandLink.setEnabled(globalCtx, {seat: 'S1', enabled: true, operator: 'BG7TVF', now});
    /* tick 就地改这一份 state；写完盘再从 global 读回来，走的是同一套白名单。 */
    const state = bandLink.readState(globalCtx);
    await bandLink.tick({
        now, state,
        seats: [{seat: 'S1', band: '80m', online: true, reachable: ['ant-40', 'ant-80']}],
        antennas,
        route: async () => ({status: 200, payload: {ok: true}})
    });
    bandLink.writeState(globalCtx, state);
    const reread = bandLink.readState(globalCtx);
    const last = reread.seats.S1.last;
    assert.equal(last.from_antenna_name, '40M 2EL', '白名单漏字段：读回来就没了');
    assert.equal(last.from_antenna_id, 'ant-40');
    assert.equal(last.antenna_name, '80M V');

    /* REST 出口同一份数据（页面每 3 秒拉的就是它）。 */
    const service = require('../lib/devices/service.js');
    const snap = service.snapshot(globalCtx, [], now);
    assert.equal(snap.band_link.seats.S1.last.from_antenna_name, '40M 2EL',
        '/api/devices 的 last 必须带原天线，否则快照一刷新就退回「切换到 X」');
    assert.equal(snap.band_link.seats.S1.last.from_antenna_id, 'ant-40');
});

test('already / route-failed / tx-active / unacked 四个分支的原天线同样能落盘', async () => {
    const bandLink = require('../lib/devices/band-link.js');
    const now = new Date('2026-03-01T12:00:00.000Z');
    const cases = [
        /* already：来源=目标，白名单允许空（不写 A → A）。 */
        {name: 'already', band: '80m', routed: ['ant-80'], antennas: [
            {id: 'ant-80', name: '80M V', bands: ['80m'], routed_by: ['S1']}],
            route: async () => ({status: 200, payload: {ok: true}}),
            expectFrom: null},
        {name: 'route-failed', band: '15m', routed: ['ant-40'], antennas: [
            {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
            {id: 'ant-15', name: '15M 4EL', bands: ['15m'], routed_by: []}],
            route: async () => ({status: 500, payload: {ok: false, error: 'boom'}}),
            expectFrom: '40M 2EL'},
        {name: 'unacked', band: '10m', routed: ['ant-40'], antennas: [
            {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
            {id: 'ant-10', name: '10M 5EL', bands: ['10m'], routed_by: []}],
            route: async () => ({status: 200, payload: {ok: true, ack: false}}),
            expectFrom: '40M 2EL'},
        {name: 'tx-active', band: '20m', routed: ['ant-40'], antennas: [
            {id: 'ant-40', name: '40M 2EL', bands: ['40m'], routed_by: ['S1']},
            {id: 'ant-20', name: '20M 3EL', bands: ['20m'], routed_by: []}],
            route: async () => ({status: 423, payload: {ok: false, error: 'tx-active'}}),
            expectFrom: '40M 2EL'}
    ];
    for (const item of cases) {
        const globalCtx = makeContext({});
        bandLink.setEnabled(globalCtx, {seat: 'S1', enabled: true, now});
        const state = bandLink.readState(globalCtx);
        await bandLink.tick({
            now, state,
            seats: [{seat: 'S1', band: item.band, online: true}],
            antennas: item.antennas, route: item.route
        });
        bandLink.writeState(globalCtx, state);
        const last = bandLink.readState(globalCtx).seats.S1.last;
        assert.equal(last.reason, item.name, '分支不符合预期：' + JSON.stringify(last));
        if (item.expectFrom) {
            assert.equal(last.from_antenna_name, item.expectFrom,
                item.name + ' 分支的原天线没落盘');
        } else {
            assert.equal(last.from_antenna_name, undefined,
                item.name + ' 分支不许把目标当来源');
        }
    }
});
