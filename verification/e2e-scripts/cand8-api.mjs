// b9a6dca 发版前复验（API 侧）：
//  5) 回执不清零、离线口径、回读确认贯通
//  4) 静默设备（有发布、无回执）→ band_link.reason=unacked；发布失败 → route-failed
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';
import {sendFreq} from './radioinfo.mjs';

await login();
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
async function waitFor(fn, tries, gapMs) {
    for (let i = 0; i < tries; i += 1) {
        const value = await fn();
        if (value) return value;
        await delay(gapMs);
    }
    return null;
}

/* ---------- 5a. ACK-only 回执不清零 ---------- */
section('5a ACK-only 回执不清零');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-d6-val'}}).catch(() => null);
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'radio-d6'}}).catch(() => null);
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-d6'}}).catch(() => null);
console.log('radio-d6', (await saveDevice({
    id: 'radio-d6', name: 'Radio D6', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
console.log('sw-d6-val', (await saveDevice({
    id: 'sw-d6-val', name: 'D6 读数切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18836, topic_prefix: 'e2e/c5/val', poll_interval_ms: 600,
            timeout_ms: 800},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
    }
})).status);
console.log('link radio-d6 -> sw-d6-val',
    (await saveLink({a_device: 'radio-d6', a_port: 'out', b_device: 'sw-d6-val', b_port: 'in'})).status);
console.log('ant-d6', (await saveDevice({id: 'ant-d6', name: 'D6 20m', type: 'antenna', bands: '20m'})).status);
console.log('link ant1 -> ant-d6',
    (await saveLink({a_device: 'sw-d6-val', a_port: 'ant1', b_device: 'ant-d6', b_port: 'in'})).status);

const valuesBefore = await waitFor(async () => {
    const snap = await snapshot();
    const values = (((snap.body.customs || {})['sw-d6-val'] || {}).values) || {};
    return values.out_count === 4 && values.temperature === 31 ? values : null;
}, 20, 700);
console.log('真读数', JSON.stringify(valuesBefore));
verdict('5a-1 先拿到真读数（出口数 4 / 口位 2 / 温度 31）', !!valuesBefore
    && valuesBefore.out_count === 4 && valuesBefore.position === 2 && valuesBefore.temperature === 31,
    {values: valuesBefore});

const routeD6 = await command('ant-d6', {command: 'route', device_id: 'ant-d6'}, 'S1');
console.log('route', routeD6.status, JSON.stringify({ack: routeD6.body.ack, error: routeD6.body.error || null}));
await delay(3000);
const snapAfter = (await snapshot()).body;
const valuesAfter = (((snapAfter.customs || {})['sw-d6-val'] || {}).values) || {};
const swAfter = (snapAfter.switches || {})['sw-d6-val'] || {};
console.log('回执后', JSON.stringify({values: valuesAfter, sw: {state: swAfter.state, verified: swAfter.verified,
    acked: swAfter.acked}}));
verdict('5a-2 回执帧后读数保留（没有被清零）',
    valuesAfter.out_count === 4 && valuesAfter.position === 2 && valuesAfter.temperature === 31,
    {values: valuesAfter});

/* ---------- 5b. 离线口径（缩短版：30 秒内三处一致） ---------- */
section('5b 停报后三处 offline 一致');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-d6-long'}}).catch(() => null);
console.log('sw-d6-long', (await saveDevice({
    id: 'sw-d6-long', name: 'D6 停报切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18833, topic_prefix: 'e2e/once', poll_interval_ms: 500,
            timeout_ms: 700},
        presence: {mode: 'lwt', stale_ms: 1500},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }]
    }
})).status);
const beforeStop = await waitFor(async () => {
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-d6-long'] || {};
    return status.online === true && !!status.last_report ? status : null;
}, 20, 700);
console.log('在线', JSON.stringify({state: beforeStop && beforeStop.state, online: beforeStop && beforeStop.online}));
const mqtt = (await import('node:module')).createRequire('/workspace/dx-compass-a4emwlpd/')('mqtt');
const stopper = mqtt.connect('mqtt://127.0.0.1:18833');
await new Promise(resolve => stopper.on('connect', resolve));
stopper.publish('e2e/once/stop', '1');
await delay(800);
stopper.end();
const offline = await waitFor(async () => {
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-d6-long'] || {};
    const sw = (snap.body.switches || {})['sw-d6-long'] || {};
    const custom = (snap.body.customs || {})['sw-d6-long'] || {};
    return status.online === false ? {status, sw, custom} : null;
}, 30, 1000);
console.log('离线', JSON.stringify(offline && {status: {state: offline.status.state, online: offline.status.online},
    sw: {online: offline.sw.online, state: offline.sw.state}, custom: {online: offline.custom.online}}));
verdict('5b-1 停报后 status/switch/custom 的 online 一致为 false',
    !!offline && offline.status.online === false && offline.sw.online === false
    && offline.custom.online === false, {status: offline && offline.status.online});
verdict('5b-2 离线状态与原因齐全', !!offline && offline.status.state === 'offline'
    && !!offline.status.error, {state: offline && offline.status.state, error: offline && offline.status.error});

/* ---------- 4. 静默设备 → unacked；发布失败 → route-failed ---------- */
section('4 静默设备：unacked 与 route-failed 分开');
for (const id of ['radio-s', 'mx-silent', 'ant-s20', 'ant-s40']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
console.log('radio-s', (await saveDevice({
    id: 'radio-s', name: 'Radio Silent', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '2', computer: 'PC-B', model: 'IC-7610'}, access: {}
})).status);
console.log('mx-silent', (await saveDevice({
    id: 'mx-silent', name: '静默切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '2'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18837, topic_prefix: 'e2e/silent', timeout_ms: 800},
        fields: [{id: 'selected_out', label: '出口', data_type: 'u8', writable: true}],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}
    }
})).status);
console.log('ant-s20', (await saveDevice({id: 'ant-s20', name: 'Silent 20m', type: 'antenna', bands: '20m'})).status);
console.log('ant-s40', (await saveDevice({id: 'ant-s40', name: 'Silent 40m', type: 'antenna', bands: '40m'})).status);
console.log('link radio-s -> mx-silent',
    (await saveLink({a_device: 'radio-s', a_port: 'out', b_device: 'mx-silent', b_port: 'in'})).status);
console.log('link ant1 -> ant-s20',
    (await saveLink({a_device: 'mx-silent', a_port: 'ant1', b_device: 'ant-s20', b_port: 'in'})).status);
console.log('link ant2 -> ant-s40',
    (await saveLink({a_device: 'mx-silent', a_port: 'ant2', b_device: 'ant-s40', b_port: 'in'})).status);
console.log('band-link S2', JSON.stringify((await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: 'S2', enabled: true, operator: 'BG7TV'}})).body));
await delay(1000);

/* 席位 2 电台报文：先在 20m，再切到 40m，联动会去拨静默切换器 */
await sendFreq(14020, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
await delay(4000);
let lastS2 = (((((await snapshot()).body.band_link || {}).seats) || {}).S2 || {}).last || null;
console.log('S2 last(20m)', JSON.stringify(lastS2));
if (!lastS2 || lastS2.band !== '40m') {
    await sendFreq(7050, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
    lastS2 = await waitFor(async () => {
        const snap = await snapshot();
        const last = (((((snap.body.band_link || {}).seats) || {}).S2 || {}).last) || null;
        return last && last.band === '40m' ? last : null;
    }, 20, 1000);
}
console.log('S2 last', JSON.stringify(lastS2));
verdict('4a 静默设备不算失败：reason=unacked 且带天线', !!lastS2
    && lastS2.reason === 'unacked' && lastS2.antenna_id === 'ant-s40', {last: lastS2});

/* 发布失败：停掉 broker7，再换波段 */
section('4b 真正发布失败仍是 route-failed');
const {execSync} = await import('node:child_process');
try { execSync('pkill -9 -x -f "node broker7.mjs"'); } catch (error) { /* 已停 */ }
await delay(1500);
await sendFreq(14020, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
await delay(1500);
await sendFreq(7050, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
const failed = await waitFor(async () => {
    const snap = await snapshot();
    const last = (((((snap.body.band_link || {}).seats) || {}).S2 || {}).last) || null;
    return last && last.reason === 'route-failed' ? last : null;
}, 25, 1200);
console.log('S2 last(failed)', JSON.stringify(failed));
verdict('4b-1 发布失败记 route-failed 并带错误原因', !!failed && !!failed.error,
    {last: failed});

section('汇总');
const failedItems = results.filter(item => !item.ok);
console.log(JSON.stringify({total: results.length, pass: results.length - failedItems.length,
    fail: failedItems.length, failed: failedItems.map(item => item.name)}));
process.exit(failedItems.length ? 1 : 0);
