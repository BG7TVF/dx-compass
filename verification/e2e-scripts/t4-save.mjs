import {login, saveDevice, snapshot, command, section} from './api.mjs';

await login();

function accessOf(id, snap) {
    const device = (snap.body.devices || []).find(item => item.id === id);
    return device ? device.access : null;
}

section('T4a 设备页普通保存（表单不带 ack）：ACK 必须保留');
let snap = await snapshot();
const before = accessOf('sw-ack', snap);
console.log('before ack', JSON.stringify(before.ack));
const saved = await saveDevice({
    id: 'sw-ack', name: '1x5 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    // 设备页 customAccessValues() 的产物：protocol/preset/connection/fields/commands，没有 ack
    access: {
        protocol: before.protocol, preset: before.preset,
        connection: before.connection, fields: before.fields, commands: before.commands
    }
});
console.log('save http', saved.status, 'created', saved.body.created);
snap = await snapshot();
console.log('after  ack', JSON.stringify(accessOf('sw-ack', snap).ack));

section('T4b 显式 ack:null（预设切换器）：预期关闭 ACK');
const nulled = await saveDevice({
    id: 'sw-ack', name: '1x5 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: before.protocol, preset: before.preset,
        connection: before.connection, fields: before.fields, commands: before.commands,
        ack: null
    }
});
console.log('save http', nulled.status);
snap = await snapshot();
console.log('after  ack', JSON.stringify(accessOf('sw-ack', snap).ack));

section('T4c 非预设自定义切换器：ack:null 是否关闭');
const fields = [
    {id: 'ant', label: '出口', data_type: 'u8', writable: true}
];
const commands = [{
    id: 'select', label: '选择', mode: 'set',
    bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 5]}}],
    payload_template: '{"ant":{value}}'
}];
const made = await saveDevice({
    id: 'sw-custom', name: '自定义 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/custom'},
        fields, commands, ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}}
});
console.log('create http', made.status, JSON.stringify(made.body).slice(0, 160));
snap = await snapshot();
console.log('created ack', JSON.stringify(accessOf('sw-custom', snap).ack));
const omitted2 = await saveDevice({
    id: 'sw-custom', name: '自定义 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/custom'},
        fields, commands}
});
console.log('omit save http', omitted2.status);
snap = await snapshot();
console.log('omit  ack', JSON.stringify(accessOf('sw-custom', snap).ack));
const nulled2 = await saveDevice({
    id: 'sw-custom', name: '自定义 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/custom'},
        fields, commands, ack: null}
});
console.log('null save http', nulled2.status);
snap = await snapshot();
console.log('null  ack', JSON.stringify(accessOf('sw-custom', snap).ack));
