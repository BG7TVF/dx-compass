// 夹具（7b7eb6b 轮次沿用 981e7b7 的链路，另加心跳/解码用例设备）
import {login, api, saveDevice, saveLink, snapshot, section} from './api.mjs';

await login();

const ALL = ['sw-ack', 'sw-noack', 'sw-a1', 'sw-a2', 'sw-data', 'sw-root', 'sw-down', 'sw-save', 'sw-off',
    'sw-hb', 'sw-hb2', 'sw-dec',
    'radio-1', 'radio-2', 'radio-3', 'radio-4', 'radio-5', 'radio-6', 'radio-7', 'radio-8',
    'radio-9', 'radio-10', 'radio-11',
    'ant-20', 'ant-10', 'ant-15', 'ant-16', 'ant-30', 'ant-40', 'ant-70', 'ant-80', 'ant-90', 'ant-91',
    'ant-95', 'ant-96', 'ant-97'];

section('清理旧夹具');
for (const id of ALL) await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
console.log('cleaned');

function presetAccess(prefix, extra) {
    return Object.assign({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: prefix}
    }, extra || {});
}

const NOACK_FIELDS = [
    {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
    {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
    {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
    {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
];
const NOACK_COMMANDS = [{
    id: 'select', label: '选择', mode: 'set',
    bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 5]}}],
    payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
    topic: 'command'
}];

async function radio(seat, id) {
    const saved = await saveDevice({
        id, name: 'Radio ' + seat, type: 'radio', bands: '',
        access_method: 'n1mm', config: {seat: String(seat)}, access: {}
    });
    console.log('radio', id, saved.status);
}

async function switching(id, access) {
    const saved = await saveDevice({
        id, name: id, type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'}, access
    });
    console.log('switch', id, saved.status,
        'ack', JSON.stringify(saved.body.device && saved.body.device.access && saved.body.device.access.ack));
}

async function link(a, aPort, b, bPort) {
    const saved = await saveLink({a_device: a, a_port: aPort, b_device: b, b_port: bPort});
    console.log('link', a + ':' + aPort, '->', b + ':' + bPort, saved.status);
}

async function antenna(id, name, bands, parent, port) {
    await saveDevice({id, name, type: 'antenna', bands});
    await link(parent, port, id, 'in');
}

await radio(1, 'radio-1');
await switching('sw-ack', presetAccess('e2e/swack', {ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}}));
await link('radio-1', 'out', 'sw-ack', 'in');
await antenna('ant-20', '20m Yagi', '20m', 'sw-ack', 'ant1');
await antenna('ant-10', '40m Dipole', '40m', 'sw-ack', 'ant2');

await radio(5, 'radio-5');
await switching('sw-noack', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/noack', poll_interval_ms: 1000},
    fields: NOACK_FIELDS, commands: NOACK_COMMANDS
});
await link('radio-5', 'out', 'sw-noack', 'in');
await antenna('ant-70', '6m', '6m', 'sw-noack', 'ant1');

await radio(4, 'radio-4');
await switching('sw-a1', presetAccess('e2e/a1', {ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}}));
await switching('sw-a2', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/a2', poll_interval_ms: 1000},
    fields: NOACK_FIELDS, commands: NOACK_COMMANDS
});
await link('radio-4', 'out', 'sw-a1', 'in');
await link('sw-a1', 'ant1', 'sw-a2', 'in');
await antenna('ant-40', '40m Vertical', '40m', 'sw-a2', 'ant1');

await radio(2, 'radio-2');
await switching('sw-data', presetAccess('e2e/ackdata', {
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/ackdata', poll_interval_ms: 1000},
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}));
await link('radio-2', 'out', 'sw-data', 'in');
await antenna('ant-15', '15m Yagi', '15m', 'sw-data', 'ant1');
await antenna('ant-16', '17m Yagi', '17m', 'sw-data', 'ant2');

await radio(3, 'radio-3');
await switching('sw-root', presetAccess('e2e/ackroot', {
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/ackroot', poll_interval_ms: 1000},
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}));
await link('radio-3', 'out', 'sw-root', 'in');
await antenna('ant-30', '30m Vertical', '30m', 'sw-root', 'ant1');

await radio(6, 'radio-6');
await switching('sw-down', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/down'},
    fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
    commands: [{
        id: 'select', label: '选择', mode: 'set',
        bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
        payload_template: '{"ant":{value}}'
    }],
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}
});
await link('radio-6', 'out', 'sw-down', 'in');
await antenna('ant-80', '80m', '80m', 'sw-down', 'ant1');

await radio(7, 'radio-7');
await switching('sw-save', presetAccess('e2e/save', {ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}}));
await link('radio-7', 'out', 'sw-save', 'in');
await antenna('ant-90', '30m 备用', '30m', 'sw-save', 'ant1');

await radio(8, 'radio-8');
await switching('sw-off', presetAccess('e2e/off', {ack: null}));
await link('radio-8', 'out', 'sw-off', 'in');
await antenna('ant-91', '60m', '60m', 'sw-off', 'ant1');

// ---- 心跳/解码用例：只有心跳、没有 state 字段（无 readback）----
await radio(9, 'radio-9');
await switching('sw-hb', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/hb', poll_interval_ms: 1000},
    fields: [{id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
        {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}],
    commands: NOACK_COMMANDS
});
await link('radio-9', 'out', 'sw-hb', 'in');
await antenna('ant-95', '95m', '10m', 'sw-hb', 'ant1');

// 轮询周期很长：下发之后不会再有新心跳，用来验证「心跳早于下发」仍显示 unverified 但时间正确
await radio(10, 'radio-10');
await switching('sw-hb2', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/hb2', poll_interval_ms: 600000},
    fields: [{id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
        {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}],
    commands: NOACK_COMMANDS
});
await link('radio-10', 'out', 'sw-hb2', 'in');
await antenna('ant-96', '96m', '10m', 'sw-hb2', 'ant1');

// ---- decode 用例：string / enum / json / 缺字段 ----
const DEC_FIELDS = [
    {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
    {id: 'mode', label: '模式', data_type: 'enum', enum: {'0': 'off', '1': 'on'},
        read: {state_topic: 'heartbeat', json_path: 'data.mode'}},
    {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
    {id: 'absent', label: '缺字段', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.not_there'}},
    {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
];
await radio(11, 'radio-11');
await switching('sw-dec', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/dec', poll_interval_ms: 1000},
    fields: DEC_FIELDS, commands: NOACK_COMMANDS
});
await link('radio-11', 'out', 'sw-dec', 'in');
await antenna('ant-97', '97m', '10m', 'sw-dec', 'ant1');

section('夹具快照');
const snap = await snapshot();
for (const id of ['sw-ack', 'sw-noack', 'sw-hb', 'sw-hb2', 'sw-dec']) {
    const view = snap.body.switches[id];
    console.log(id, JSON.stringify(view && {
        state: view.state, online: view.online, last_readback: view.last_readback, age_ms: view.age_ms,
        configured: view.configured, protocol: view.protocol
    }));
}
