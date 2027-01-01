// PR #14（3a45a3e）回归：不回执 202+unverified、broker 不可达 502、保存→route、configured/protocol，
// 以及「ack:false 关闭后下发不再等超时」的语义。
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

await login();

function accessOf(id, snap) {
    const device = (snap.body.devices || []).find(item => item.id === id);
    return device ? device.access : null;
}

section('R1 不回执设备 route → 202 + ack:false + unverified');
const started = Date.now();
const routed = await command('ant-20', {command: 'route', device_id: 'ant-20'}, 'S1');
console.log('route http', routed.status, 'elapsed_ms', Date.now() - started, JSON.stringify(routed.body));
let snap = await snapshot();
let view = snap.body.switches['sw-ack'];
console.log('switch view', JSON.stringify({state: view.state, online: view.online, commanded: view.commanded,
    configured: view.configured, protocol: view.protocol}));
console.log('VERDICT R1', routed.status === 202 && routed.body.ack === false
    && routed.body.warning === 'ack-timeout' && view.state === 'unverified'
    && view.commanded && view.commanded.in === 'ant1'
    && view.configured === true && view.protocol === 'mqtt' ? 'PASS' : 'FAIL');

section('R2 直连 select（不经 route）');
const selected = await command('sw-ack', {command: 'select', port: 'in', outlet: 'ant2'}, 'S1');
console.log('select http', selected.status, JSON.stringify(selected.body));
snap = await snapshot();
view = snap.body.switches['sw-ack'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded}));
console.log('VERDICT R2', selected.status === 202 && selected.body.ack === false
    && view.state === 'unverified' && view.commanded && view.commanded.in === 'ant2' ? 'PASS' : 'FAIL');

section('R3 broker 不可达 → 502 且不写 commanded');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-down'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-80'}});
const down = await saveDevice({
    id: 'sw-down', name: 'broker down', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '2'},
    access: {
        protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/down'},
        fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"ant":{value}}'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}
    }
});
console.log('sw-down save', down.status);
console.log('radio-6', (await saveDevice({id: 'radio-6', name: 'Radio 6', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '6'}, access: {}})).status);
console.log('ant-80', (await saveDevice({id: 'ant-80', name: '80m', type: 'antenna', bands: '80m'})).status);
console.log('links', (await saveLink({a_device: 'radio-6', a_port: 'out', b_device: 'sw-down', b_port: 'in'})).status,
    (await saveLink({a_device: 'sw-down', a_port: 'ant1', b_device: 'ant-80', b_port: 'in'})).status);
const downStart = Date.now();
const downRoute = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S6');
console.log('route http', downRoute.status, 'elapsed_ms', Date.now() - downStart, JSON.stringify(downRoute.body));
snap = await snapshot();
view = snap.body.switches['sw-down'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online}));
console.log('VERDICT R3', downRoute.status === 502 && downRoute.body.error === 'transport-connect'
    && view.commanded === null && view.state === 'waiting' ? 'PASS' : 'FAIL');

section('R4 保存(201) → route(202)');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-save'}});
const saved = await saveDevice({
    id: 'sw-save', name: '保存后即切', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/save'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}
    }
});
console.log('save http', saved.status, 'created', saved.body.created);
console.log('radio-7', (await saveDevice({id: 'radio-7', name: 'Radio 7', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '7'}, access: {}})).status);
console.log('ant-90', (await saveDevice({id: 'ant-90', name: '90m', type: 'antenna', bands: '30m'})).status);
console.log('links', (await saveLink({a_device: 'radio-7', a_port: 'out', b_device: 'sw-save', b_port: 'in'})).status,
    (await saveLink({a_device: 'sw-save', a_port: 'ant1', b_device: 'ant-90', b_port: 'in'})).status);
const savedRoute = await command('ant-90', {command: 'route', device_id: 'ant-90'}, 'S7');
console.log('route http', savedRoute.status, JSON.stringify(savedRoute.body));
snap = await snapshot();
view = snap.body.switches['sw-save'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded,
    configured: view.configured, protocol: view.protocol}));
console.log('VERDICT R4', saved.status === 201 && savedRoute.status === 202
    && view.configured === true && view.protocol === 'mqtt' ? 'PASS' : 'FAIL');

section('R5 显式关闭 ACK 的设备：route 不再等超时（ack:false 语义）');
const closedSave = await saveDevice({
    id: 'sw-off', name: 'ACK 关闭', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/off'},
        ack: null
    }
});
console.log('save http', closedSave.status, 'ack', JSON.stringify(closedSave.body.device.access.ack));
console.log('radio-8', (await saveDevice({id: 'radio-8', name: 'Radio 8', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '8'}, access: {}})).status);
console.log('ant-91', (await saveDevice({id: 'ant-91', name: '91m', type: 'antenna', bands: '60m'})).status);
console.log('links', (await saveLink({a_device: 'radio-8', a_port: 'out', b_device: 'sw-off', b_port: 'in'})).status,
    (await saveLink({a_device: 'sw-off', a_port: 'ant1', b_device: 'ant-91', b_port: 'in'})).status);
const offStart = Date.now();
const offRoute = await command('ant-91', {command: 'route', device_id: 'ant-91'}, 'S8');
const offElapsed = Date.now() - offStart;
console.log('route http', offRoute.status, 'elapsed_ms', offElapsed, JSON.stringify(offRoute.body));
snap = await snapshot();
view = snap.body.switches['sw-off'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded}));
console.log('VERDICT R5', offRoute.status === 202 && offElapsed < 3000
    && view.state === 'unverified' ? 'PASS（' + offElapsed + 'ms，未等 15s）' : 'FAIL（' + offElapsed + 'ms）');

await delay(200);
