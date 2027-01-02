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
    const runner = nodeRunner(flowFunc('Run band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {
                rememberSnapshotRows: (rows, generation) => calls.push({rows, generation}),
                bandLinkTick: async () => ({actions: [], sql: [], broadcast: null})
            }
        }
    });
    const rows = [{kind: 'device', id: 'dev-1'}];
    const out = await runner.run({payload: rows, dx_cache: 'miss', dx_snapshot_gen: 3});
    assert.deepEqual(calls, [{rows, generation: 3}], '未命中才回填');
    assert.equal(out.length, 2);
    assert.equal(out[0], null, '没有审计 SQL 就不写');
    assert.equal(out[1], null, '没有动作就不广播');
    assert.deepEqual(runner.logs, [], '不慢就不打日志');

    // 慢的一轮：读设备 260ms，tick 150ms —— 现场看到的就是这一行。
    const slow = nodeRunner(flowFunc('Run band link'), {
        dx: {
            ready: {whenReady: async () => {}},
            devices: {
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
