// PR #14（b60de28）夹具：
//  S1: radio-1 -> sw-ack（预设，静默，ack 1500）-> ant-20 / ant-10
//  S1: radio-5 -> sw-noack（自定义非预设，未配 ACK）-> ant-70            // 本轮 1
//  S2: radio-2 -> sw-data（data.ack_msg_id）-> ant-15 / ant-16
//  S3: radio-3 -> sw-root（根上 ack_msg_id）-> ant-30
//  S6: radio-6 -> sw-down（broker 18839 不可达）-> ant-80
//  S7: radio-7 -> sw-save（保存后即切）-> ant-90
//  S8: radio-8 -> sw-off（ack:false）-> ant-91
import {login, api, saveDevice, saveLink, snapshot, section} from './api.mjs';

await login();

const ALL = ['sw-ack', 'sw-noack', 'sw-data', 'sw-root', 'sw-down', 'sw-save', 'sw-off',
    'radio-1', 'radio-2', 'radio-3', 'radio-5', 'radio-6', 'radio-7', 'radio-8',
    'ant-20', 'ant-10', 'ant-15', 'ant-16', 'ant-30', 'ant-70', 'ant-80', 'ant-90', 'ant-91'];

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
    {id: 'state', label: '状态', data_type: 'string', writable: false, state_topic: 'heartbeat', state_path: 'data.state'},
    {id: 'position', label: '口位', data_type: 'u8', writable: false, state_topic: 'heartbeat', state_path: 'data.position'},
    {id: 'ports', label: '端口', data_type: 'json', writable: false, state_topic: 'heartbeat', state_path: 'data.ports'},
    {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
];
const NOACK_COMMANDS = [{
    id: 'select', label: '选择', mode: 'set',
    bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 5]}}],
    payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
    topic: 'command'
}];

async function chain(seat, radioId, swId, swAccess, antennas) {
    console.log('radio', radioId, (await saveDevice({
        id: radioId, name: 'Radio ' + seat, type: 'radio', bands: '',
        access_method: 'n1mm', config: {seat: String(seat)}, access: {}
    })).status);
    const saved = await saveDevice({
        id: swId, name: swId, type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'}, access: swAccess
    });
    console.log('switch', swId, saved.status, 'ack', JSON.stringify(saved.body.device && saved.body.device.access && saved.body.device.access.ack));
    console.log('link in', (await saveLink({a_device: radioId, a_port: 'out', b_device: swId, b_port: 'in'})).status);
    for (const antenna of antennas) {
        await saveDevice({id: antenna.id, name: antenna.name, type: 'antenna', bands: antenna.bands});
        console.log('link ant', antenna.id,
            (await saveLink({a_device: swId, a_port: antenna.port, b_device: antenna.id, b_port: 'in'})).status);
    }
}

await chain(1, 'radio-1', 'sw-ack', presetAccess('e2e/swack', {
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}
}), [
    {id: 'ant-20', name: '20m Yagi', bands: '20m', port: 'ant1'},
    {id: 'ant-10', name: '40m Dipole', bands: '40m', port: 'ant2'}
]);

await chain(5, 'radio-5', 'sw-noack', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/noack', poll_interval_ms: 1000},
    fields: NOACK_FIELDS, commands: NOACK_COMMANDS
}, [
    {id: 'ant-70', name: '6m', bands: '6m', port: 'ant1'}
]);

await chain(2, 'radio-2', 'sw-data', presetAccess('e2e/ackdata', {
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/ackdata', poll_interval_ms: 1000},
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}), [
    {id: 'ant-15', name: '15m Yagi', bands: '15m', port: 'ant1'},
    {id: 'ant-16', name: '17m Yagi', bands: '17m', port: 'ant2'}
]);

await chain(3, 'radio-3', 'sw-root', presetAccess('e2e/ackroot', {
    connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/ackroot', poll_interval_ms: 1000},
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}), [
    {id: 'ant-30', name: '30m Vertical', bands: '30m', port: 'ant1'}
]);

await chain(6, 'radio-6', 'sw-down', {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/down'},
    fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
    commands: [{
        id: 'select', label: '选择', mode: 'set',
        bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
        payload_template: '{"ant":{value}}'
    }],
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}
}, [{id: 'ant-80', name: '80m', bands: '80m', port: 'ant1'}]);

await chain(7, 'radio-7', 'sw-save', presetAccess('e2e/save', {
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}
}), [{id: 'ant-90', name: '90m', bands: '30m', port: 'ant1'}]);

await chain(8, 'radio-8', 'sw-off', presetAccess('e2e/off', {ack: null}), [
    {id: 'ant-91', name: '91m', bands: '60m', port: 'ant1'}
]);

section('夹具快照');
const snap = await snapshot();
for (const id of ['sw-ack', 'sw-noack', 'sw-data', 'sw-root', 'sw-off', 'sw-down']) {
    const view = snap.body.switches[id];
    console.log(id, JSON.stringify(view && {
        state: view.state, online: view.online, configured: view.configured,
        protocol: view.protocol, commanded: view.commanded
    }));
}
