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

test('频率联动：事件触发的 150ms 防抖小于 1 秒预算', () => {
    const flow = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flow.json'), 'utf8'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const kick = flow.find(node => node.name === 'Band link kick');
    assert.ok(kick, 'flow.json 需要有 Band link kick 节点');
    assert.match(kick.func, /\}, 150\);/);
    // 事件源：N1MM 解析节点必须连到 kick，kick 再接到 Prepare band link。
    const parse = byId.get('dxc0000000000095');
    assert.ok(parse.wires[0].includes(kick.id), 'N1MM 报文要能触发联动判定');
    assert.deepEqual(kick.wires[0], ['dxdev00000000b1']);
    // 安全网：轮询从 2 秒压到 1 秒。
    assert.equal(byId.get('dxdev00000000b0').repeat, '1');
    // 审计写入不能被 kick 抢走 id：Run band link 仍要落到 Apply band link audit。
    assert.equal(byId.get('dxdev00000000b4').type, 'sqlite');
    assert.deepEqual(byId.get('dxdev00000000b3').wires[0], ['dxdev00000000b4']);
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
