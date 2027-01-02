'use strict';

/**
 * 切换器回执口径（#11 复审第 1、7 项）：
 *   - 设备按 msg_id 回了 ACK，但还没回读口位 → 投影为 acked「已回执·未回读」，
 *     不能因为「没有回读」就停在未回执，也不能冒充 verified（互锁只认 ports）；
 *   - 在线但没回读的设备状态是「未回读」，不是「等待首次上报」。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const storage = require('../lib/storage');
const runtime = require('../lib/devices/runtime.js');
const service = require('../lib/devices/service.js');
const commands = require('../lib/devices/commands.js');
const customPresets = require('../lib/devices/custom/presets/index.js');

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function switchRow() {
    return {
        kind: 'device',
        id: 'sw-1',
        name: 'Antenna switch',
        type: 'switch',
        parent_id: null,
        bands: '',
        install_offset_deg: 0,
        travel_timeout_sec: 0,
        notes: '',
        access_mode: 'auto',
        access_method: 'custom',
        access_json: JSON.stringify({
            protocol: 'mqtt',
            connection: {host: 'broker.local', port: 1883, topic_prefix: 'switch/device/sw-1'}
        }),
        created_ts: '2026-01-01T00:00:00.000Z',
        updated_ts: '2026-01-01T00:00:00.000Z'
    };
}

test('ACK 但未回读：投影为已回执，不冒充回读确认', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {
            state: 'unverified',
            commanded: {in: 'ant3'},
            ports: null,
            online: true,
            acked: true,
            acked_ms: now.getTime()
        },
        last_command_ms: now.getTime(),
        custom: {online: true, values: {}, last_action: 'select'}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].state, 'acked');
    assert.equal(snap.switches['sw-1'].acked, true);
    // 口位仍然只来自设备的状态报文：没有回读就不许当成已确认，互锁口径不松。
    assert.equal(snap.switches['sw-1'].verified, false);
    assert.equal(snap.switches['sw-1'].ports, null);
    // 在线但没回读 = 「未回读」，不是「等待首次上报」。
    assert.equal(snap.status['sw-1'].state, 'unverified');
    assert.equal(snap.status['sw-1'].online, true);
});

test('没配 ACK 也没有回读：停在线·未回读，不退回等待上报', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'unverified', commanded: {in: 'ant2'}, ports: null, online: true},
        last_command_ms: now.getTime(),
        custom: {online: true, values: {}, last_action: 'select'}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].state, 'unverified');
    assert.equal(snap.switches['sw-1'].acked, false);
    assert.equal(snap.status['sw-1'].state, 'unverified');
});

test('命令后只收到心跳、口位没回读：不得升级为已回读（防假成功）', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'unverified', commanded: {in: 'ant1'}, ports: null, online: true},
        last_command_ms: now.getTime(),
        custom: {online: true, values: {}, last_report_ms: now.getTime()}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    /* 心跳只证明「设备在说话」：没有口位回读时不能判成已切换，
     * 否则设备从没 ACK、口位也没动，OP 仍会弹绿色「已切换到 …」。 */
    assert.equal(snap.switches['sw-1'].verified, false);
    assert.equal(snap.switches['sw-1'].state, 'unverified');
    assert.equal(snap.switches['sw-1'].ports, null);
    assert.equal(snap.status['sw-1'].state, 'unverified');
    // 只下发过的通路仍然进「意图」口径，界面能看到操作员要求的是哪一口。
    assert.deepEqual(snap.controls['sw-1'].commanded_ports, {in: 'ant1'});
});

test('命令后回读口位与目标一致：升级为已切换', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'unverified', commanded: {in: 'ant1'}, ports: {in: 'ant1'}, online: true},
        last_command_ms: now.getTime(),
        custom: {online: true, values: {}, last_report_ms: now.getTime()}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].verified, true);
    assert.equal(snap.switches['sw-1'].state, 'verified');
});

test('命令后回读口位仍是旧值：保持未确认，不判成功', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'unverified', commanded: {in: 'ant1'}, ports: {in: 'ant3'}, online: true},
        last_command_ms: now.getTime(),
        custom: {online: true, values: {}, last_report_ms: now.getTime()}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].verified, false);
    assert.equal(snap.switches['sw-1'].state, 'unverified');
    // 口位仍是旧值，界面据此写「回读位置仍为 ant3」，不能弹绿色成功。
    assert.deepEqual(snap.switches['sw-1'].ports, {in: 'ant3'});
});

test('从未下发过命令、心跳刚到的切换器：在线·未回读，不再说等待首次上报', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    // 只上报、没下发：entry 里没有 switch 子状态，走的是早退分支。
    runtime.updateEntry(globalCtx, 'sw-1', {
        last_report_ms: now.getTime(),
        custom: {online: true, values: {}, last_report_ms: now.getTime()}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.status['sw-1'].online, true);
    assert.equal(snap.status['sw-1'].state, 'unverified');
    assert.notEqual(snap.status['sw-1'].state, 'awaiting');
    // 还没下发过任何命令：切换状态仍然是「尚未回读」，不是「已回执」。
    assert.equal(snap.switches['sw-1'].state, 'waiting');
    assert.equal(snap.switches['sw-1'].acked, false);
});

test('有心跳但已超过 stale 窗口：归通信中断，不再显示等待首次上报', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    const stale = now.getTime() - 11000;
    runtime.updateEntry(globalCtx, 'sw-1', {
        last_report_ms: stale,
        custom: {online: false, values: {}, last_report_ms: stale}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.status['sw-1'].state, 'offline');
    assert.equal(snap.status['sw-1'].online, false);
    assert.ok(snap.status['sw-1'].last_report);
});

test('心跳已过期：切换器的旧 online 标记不能让它继续显示在线', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    const stale = now.getTime() - 120000;
    /* broker 断了 120 秒：state.online 是当初下发成功时写的旧标记，没有时间戳，
     * 过去它让画布卡片一直显示「在线」，而属性面板（customs）已经写「离线·数据已过期」。 */
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'verified', ports: {in: 'ant1'}, online: true, last_readback_ms: stale},
        last_command_ms: stale,
        custom: {online: false, stale: true, values: {}, last_report_ms: stale},
        last_report_ms: stale
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.status['sw-1'].online, false);
    assert.equal(snap.switches['sw-1'].online, false);
    assert.equal(snap.status['sw-1'].state, 'offline');
    // 画布卡片与属性面板读的是同一份 status/customs，不能再出现「在线 · 离线」。
    assert.equal(snap.customs['sw-1'].online, false);
});

test('存储层读出的切换器接入配置在这份测试里可用（防止用例走空数据）', () => {
    const device = storage.devices.toDevice(switchRow());
    assert.equal(device.type, 'switch');
    assert.equal(device.access_method, 'custom');
    assert.equal(device.access_json.protocol, 'mqtt');
});

test('commanded.in=ant4 + 回读 ports.in=ant4：1–2 秒内 verified（dx-json 轮询字段）', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    /* dx-json 切换器没有 state.ports 通道，口位在轮询字段里：
     * 命令记录 {in:'ant4'}，设备回报 {in:'ant4'}，必须判成已切换。 */
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'pending', commanded: {in: 'ant4'}, ports: null, acked: true, acked_ms: now.getTime()},
        last_command_ms: now.getTime() - 1500,
        custom: {online: true, values: {position: 4, ports: {in: 'ant4'}}, last_report_ms: now.getTime() - 1200}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].verified, true);
    assert.equal(snap.switches['sw-1'].state, 'verified');
    assert.deepEqual(snap.switches['sw-1'].ports, {in: 'ant4'});
    assert.equal(snap.status['sw-1'].online, true);
});

test('口位字面不同（ant4 / ANT04 / 4）也按同一口比对', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'pending', commanded: {in: 'ant4'}, ports: null},
        last_command_ms: now.getTime() - 1500,
        custom: {online: true, values: {ports: {in: '4'}}, last_report_ms: now.getTime() - 900}
    }, now);

    const snap = service.snapshot(globalCtx, rows, now);
    assert.equal(snap.switches['sw-1'].verified, true);
    assert.equal(snap.switches['sw-1'].state, 'verified');
});

test('命令等待 ACK 期间收到匹配口位：立即判 verified，不等 ACK 超时', async () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'pending', commanded: {in: 'ant4'}, ports: {in: 'ant1'}},
        last_command_ms: now.getTime(),
        custom: {online: true, values: {ports: {in: 'ant1'}}, last_report_ms: now.getTime()}
    }, now);

    /* 命令仍在等 ACK（15 秒）时，设备已经回读成 ant4：应在这个等待窗口里
     * 立即判定，而不是等 ACK 超时、再等下一轮 5 秒轮询。 */
    const started = Date.now();
    setTimeout(() => {
        runtime.updateEntry(globalCtx, 'sw-1', {
            custom: {online: true, values: {position: 4, ports: {in: 'ant4'}}, last_report_ms: Date.now()}
        }, new Date());
    }, 300);
    const ports = await commands.waitSwitchReadback(globalCtx, 'sw-1', {in: 'ant4'}, 4000);
    const elapsed = Date.now() - started;

    assert.deepEqual(ports, {in: 'ant4'});
    assert.ok(elapsed < 2000, '命中应发生在 1–2 秒内，实际 ' + elapsed + 'ms');
    const snap = service.snapshot(globalCtx, rows, new Date());
    assert.equal(snap.switches['sw-1'].verified, true);
    assert.equal(snap.switches['sw-1'].state, 'verified');
});

test('等待窗口内没有匹配口位：返回 null，保持未确认', async () => {
    const globalCtx = makeContext();
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {state: 'pending', commanded: {in: 'ant4'}, ports: null},
        custom: {online: true, values: {ports: {in: 'ant3'}}, last_report_ms: Date.now()}
    }, new Date());
    const ports = await commands.waitSwitchReadback(globalCtx, 'sw-1', {in: 'ant4'}, 400);
    assert.equal(ports, null);
});

/* ---------------- 现场 switch-1 补 ports 读字段的评估 ----------------
 *
 * 现场现象：switch-1 的自定义字段里没有 `ports`，平台拿不到口位，永远是
 * verified=false / ports=null，界面只能显示「已回执·未回读」。
 * 下面三条把「补字段能不能转绿」拆成可复现的事实：预设自带这个字段、
 * 重套预设不会补进已有字段表、字段到位后回读一致即 verified。
 */

test('评估：dx-json-switch 预设自带 ports 读字段（json / data.ports）', () => {
    const preset = customPresets.get('dx-json-switch');
    const field = preset.fields.find(item => item.id === 'ports');
    assert.ok(field, '预设里必须有 ports 字段');
    assert.equal(field.data_type, 'json', '必须是 json，字符串不会被解析成口位对象');
    assert.equal(field.writable, false);
    assert.equal(field.read.state_topic, 'heartbeat');
    assert.equal(field.read.json_path, 'data.ports');
});

test('评估：已有字段表的设备重套预设不会补上 ports（预设只补空缺）', () => {
    const applied = customPresets.apply({preset: 'dx-json-switch', fields: [{id: 'state'}]},
        {deviceId: 'switch-1'});
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.value.fields.map(item => item.id), ['state'],
        '非空字段表原样保留，重套预设补不出 ports');
    const fresh = customPresets.apply({preset: 'dx-json-switch'}, {deviceId: 'switch-1'});
    assert.ok(fresh.value.fields.some(item => item.id === 'ports'), '空字段表会整份灌进去');
});

test('评估：补上 ports 读字段后，回读位置与下发一致即 verified（界面转绿）', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    // 现状：字段表里没有 ports，心跳里只有 state —— 口位无从比对。
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {
            state: 'unverified', commanded: {in: 'ant3'}, ports: null,
            online: true, acked: true, acked_ms: now.getTime()
        },
        last_command_ms: now.getTime(),
        custom: {online: true, values: {state: 'ok'}, last_action: 'select', last_report_ms: now.getTime()}
    }, now);
    const before = service.snapshot(globalCtx, rows, now);
    assert.equal(before.switches['sw-1'].verified, false);
    assert.equal(before.switches['sw-1'].state, 'acked', '现场就是「已回执·未回读」');
    assert.equal(before.switches['sw-1'].ports, null);

    // 补上 ports（json，data.ports）后，心跳带 {in:'ant3'}，与 commanded 一致。
    const later = new Date(now.getTime() + 50);
    runtime.updateEntry(globalCtx, 'sw-1', {
        custom: {online: true, values: {state: 'ok', ports: {in: 'ant3'}}, last_report_ms: later.getTime()}
    }, later);
    const after = service.snapshot(globalCtx, rows, later);
    assert.equal(after.switches['sw-1'].verified, true, '口位一致就该转 verified');
    assert.equal(after.switches['sw-1'].state, 'verified');
    assert.deepEqual(after.switches['sw-1'].ports, {in: 'ant3'});
    assert.equal(after.status['sw-1'].switch_state, 'verified');
    assert.equal(after.status['sw-1'].state, 'online');
});

test('评估：ports 的键必须与下发口位同键（in 对 in，in1 只配矩阵）', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const rows = [switchRow()];
    runtime.updateEntry(globalCtx, 'sw-1', {
        switch: {
            state: 'unverified', commanded: {in: 'ant3'}, ports: null,
            online: true, acked: true, acked_ms: now.getTime()
        },
        last_command_ms: now.getTime(),
        // 键写成 in1：切换器的下发口位是 in，键对不上就不算回读一致。
        custom: {online: true, values: {ports: {in1: 'ant3'}}, last_report_ms: now.getTime() + 50}
    }, now);
    const snap = service.snapshot(globalCtx, rows, new Date(now.getTime() + 50));
    assert.equal(snap.switches['sw-1'].verified, false, '键不一致不能转绿');
});
