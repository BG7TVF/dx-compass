// 4523981 delta 复验：未下发过命令的切换器的在线/过期判定。
//  1) 从未下发、心跳刚到 → status.state=unverified、online=true，不再「等待首次上报」
//  2) 有上报但超过 stale 窗口 → offline、online=false，带 last_report/age_ms
//  3) 一次没报过且已配地址 → awaiting
//  4) 回归：switches / customs / status 三处 online、last_report、error 同源；已下发设备 verified 推进不变
import {execSync} from 'node:child_process';
import {login, api, saveDevice, command, snapshot, section, delay} from './api.mjs';

const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}


function view(snap, id) {
    return {
        status: (snap.body.status || {})[id] || null,
        switch: (snap.body.switches || {})[id] || null,
        custom: (snap.body.customs || {})[id] || null
    };
}

await login();
section('夹具清理');
for (const id of ['sw-c4-never', 'sw-c4-stale', 'sw-c4-await', 'sw-c4-route', 'ant-c4']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}

function switchDevice(id, prefix, extra) {
    return Object.assign({
        id, name: id, type: 'switch', bands: '', access_method: 'custom', config: {out_count: '4'},
        access: {
            protocol: 'mqtt',
            connection: {host: '127.0.0.1', port: 18830, topic_prefix: prefix, poll_interval_ms: 1000},
            fields: [
                {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
                {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
                {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
            ],
            commands: [{
                id: 'select', label: '选择', mode: 'set',
                bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
                payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
                topic: 'command'
            }]
        }
    }, extra || {});
}

/* ---------- 1. 从未下发、心跳刚到 ---------- */
section('1 从未下发但心跳刚到');
console.log('create', (await saveDevice(switchDevice('sw-c4-never', 'e2e/hb'))).status);
await delay(4000);
let snap = await snapshot();
let v1 = view(snap, 'sw-c4-never');
console.log('sw-c4-never', JSON.stringify({status: v1.status && {state: v1.status.state, online: v1.status.online,
    last_report: v1.status.last_report, age_ms: v1.status.age_ms},
    switch: v1.switch && {state: v1.switch.state, online: v1.switch.online, verified: v1.switch.verified}}));
verdict('1a 从未下发但心跳刚到：状态是未回读而不是等待首次上报',
    v1.status && v1.status.state === 'unverified' && v1.status.online === true
    && !!v1.status.last_report, {state: v1.status && v1.status.state, online: v1.status && v1.status.online});
verdict('1b 未下发过命令：切换状态仍是尚未回读、acked=false',
    v1.switch && v1.switch.state === 'waiting' && v1.switch.acked === false,
    {state: v1.switch && v1.switch.state, acked: v1.switch && v1.switch.acked});

/* ---------- 2. 有上报但超过 stale 窗口 ---------- */
section('2 有上报但已过期');
// 用 HTTP 状态源：读成功一帧后停掉服务，既有 history（last_report）又真的读不到
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-c4-stale'}});
const httpSwitch = {
    id: 'sw-c4-stale', name: 'sw-c4-stale', type: 'switch', bands: '', access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'http',
        connection: {url: 'http://127.0.0.1:18835', poll_interval_ms: 800, timeout_ms: 800},
        presence: {mode: 'poll', stale_ms: 1500},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {path: '/state', json_path: 'data.state'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {path: '/state', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            path: '/select'
        }]
    }
};
const staleSave = await saveDevice(httpSwitch);
console.log('create stale', staleSave.status, JSON.stringify(staleSave.body.error || ''));
// 等到一次「新鲜」的成功上报（age < 3s），确保 history 是本轮产生的
let firstReport = null;
for (let i = 0; i < 20; i += 1) {
    await delay(800);
    snap = await snapshot();
    const probe = view(snap, 'sw-c4-stale');
    if (probe.status && probe.status.last_report && Number(probe.status.age_ms) < 3000) {
        firstReport = probe.status;
        break;
    }
}
console.log('first report', JSON.stringify(firstReport));
// 停掉 HTTP 状态源：之后每次轮询都读不到
const killServer = (port) => {
    try {
        const out = execSync('pkill -9 -f "broker5.mjs" || true').toString();
        return out.trim() || 'killed';
    } catch (error) { return 'error'; }
};
console.log('kill http source', killServer(18835));
let staleView = null;
for (let i = 0; i < 25; i += 1) {
    await delay(1000);
    snap = await snapshot();
    staleView = view(snap, 'sw-c4-stale');
    if (staleView.status && staleView.status.state === 'offline') break;
}
console.log('sw-c4-stale', JSON.stringify({status: staleView.status && {state: staleView.status.state,
    online: staleView.status.online, last_report: staleView.status.last_report,
    age_ms: staleView.status.age_ms, error: staleView.status.error}}));
verdict('2a 有上报但过期：通信中断且 online=false', staleView.status
    && staleView.status.state === 'offline' && staleView.status.online === false,
    {state: staleView.status && staleView.status.state, online: staleView.status && staleView.status.online});
verdict('2b 仍带 last_report 与 age_ms（上报时间不丢）', !!staleView.status && !!staleView.status.last_report
    && Number.isFinite(staleView.status.age_ms) && staleView.status.age_ms > 1000,
    {last_report: staleView.status && staleView.status.last_report,
        age_ms: staleView.status && staleView.status.age_ms});

/* ---------- 3. 一次没报过且已配地址 ---------- */
section('3 一次没报过');
await delay(2500);
const awaitSave = await saveDevice(switchDevice('sw-c4-await', 'e2e/c4none'));
console.log('create awaiting', awaitSave.status, JSON.stringify(awaitSave.body.error || ''));
let awaitView = null;
for (let i = 0; i < 10; i += 1) {
    await delay(1000);
    snap = await snapshot();
    awaitView = view(snap, 'sw-c4-await');
    if (awaitView.status && awaitView.status.state === 'awaiting' && awaitView.custom
        && awaitView.custom.online === false) break;
}
console.log('sw-c4-await', JSON.stringify({status: awaitView.status && {state: awaitView.status.state,
    online: awaitView.status.online, last_report: awaitView.status.last_report},
    custom: awaitView.custom && {online: awaitView.custom.online,
        last_report: awaitView.custom.last_report || null}}));
verdict('3a 一次没报过且已配地址：等待首次上报且无上报时间', awaitView.status
    && awaitView.status.state === 'awaiting' && awaitView.status.online === false
    && awaitView.status.last_report === null,
    {state: awaitView.status && awaitView.status.state, last_report: awaitView.status && awaitView.status.last_report});

/* ---------- 4. 三处同源 + verified 推进 ---------- */
section('4 回归：switches / customs / status 同源，verified 推进');
// 把这个切换器接到席位 1 的电台后面再下发：验证 online 推进仍生效
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'radio-c4'}});
console.log('radio-c4', (await saveDevice({
    id: 'radio-c4', name: 'Radio c4', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '12', computer: 'PC-C4', model: 'IC-7610'}, access: {}
})).status);
console.log('ant-c4', (await saveDevice({id: 'ant-c4', name: 'c4 天线', type: 'antenna', bands: '20m'})).status);
const routeSave = await saveDevice(switchDevice('sw-c4-route', 'e2e/hb'));
console.log('create route', routeSave.status);
console.log('link radio-c4 -> sw-c4-route', (await api('/api/devices', {method: 'POST', body: {
    action: 'rf-link', link: {a_device: 'radio-c4', a_port: 'out', b_device: 'sw-c4-route', b_port: 'in'}}})).status);
console.log('link sw-c4-route:ant1 -> ant-c4',
    (await api('/api/devices', {method: 'POST', body: {action: 'rf-link', link: {
        a_device: 'sw-c4-route', a_port: 'ant1', b_device: 'ant-c4', b_port: 'in'}}})).status);
await delay(3000);
const routeRes = await command('ant-c4', {command: 'route', device_id: 'ant-c4'}, 'S12');
console.log('route', routeRes.status, JSON.stringify(routeRes.body));
let promoted = null;
for (let i = 0; i < 10; i += 1) {
    await delay(800);
    snap = await snapshot();
    const view4 = view(snap, 'sw-c4-route');
    if (view4.switch && view4.switch.state === 'verified') {
        promoted = view4;
        break;
    }
}
console.log('promoted', promoted ? JSON.stringify({
    switch: {state: promoted.switch.state, online: promoted.switch.online, verified: promoted.switch.verified},
    status: {state: promoted.status.state, online: promoted.status.online, last_report: promoted.status.last_report},
    custom: {online: promoted.custom && promoted.custom.online, last_report: promoted.custom && promoted.custom.last_report}
}) : '未在 8s 内转 verified');
verdict('4a 下发后心跳推进 verified 不受影响', !!promoted && promoted.switch.verified === true
    && promoted.status.state === 'online' && promoted.status.online === true,
    {state: promoted && promoted.switch.state, status: promoted && promoted.status && promoted.status.state});
verdict('4b 三处 online 同源', !!promoted && promoted.switch.online === true
    && promoted.status.online === true && (promoted.custom === null || promoted.custom.online === true),
    {switch: promoted && promoted.switch.online, status: promoted && promoted.status && promoted.status.online,
        custom: promoted && promoted.custom && promoted.custom.online});
verdict('4c last_report 与 error 同源',
    !!promoted && promoted.switch.last_readback === promoted.status.last_report
    && !promoted.status.error && !promoted.switch.error,
    {last_readback: promoted && promoted.switch.last_readback,
        last_report: promoted && promoted.status && promoted.status.last_report,
        errors: [promoted && promoted.switch.error, promoted && promoted.status && promoted.status.error]});

// 顺带确认上轮通过的 ACK 口径没有回退
snap = await snapshot();
const ackOnly = (snap.body.switches || {})['sw-ackonly'];
verdict('4d ACK-only 口径不回归', ackOnly ? ackOnly.state === 'acked' && ackOnly.verified === false : false,
    {state: ackOnly && ackOnly.state, verified: ackOnly && ackOnly.verified});

console.log('\nSUMMARY', JSON.stringify(results.map(item => ({name: item.name, ok: item.ok})), null, 0));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
