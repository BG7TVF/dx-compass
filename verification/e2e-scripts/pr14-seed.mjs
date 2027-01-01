// PR #14 复验：S1 主链路夹具（radio-1 -> sw-ack -> ant-20 / ant-10）。
import {login, saveDevice, saveLink, snapshot, section} from './api.mjs';

await login();

section('seed S1 chain: radio-1 -> sw-ack -> ant-20 / ant-10');
const radio = await saveDevice({
    id: 'radio-1', name: 'Radio 1', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1'}, access: {}
});
console.log('radio-1', radio.status, JSON.stringify(radio.body).slice(0, 160));

const sw = await saveDevice({
    id: 'sw-ack', name: '1x5 MQTT', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/swack'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}
    }
});
console.log('sw-ack', sw.status, JSON.stringify(sw.body).slice(0, 200));

console.log('ant-20', (await saveDevice({id: 'ant-20', name: '20m Yagi', type: 'antenna', bands: '20m'})).status);
console.log('ant-10', (await saveDevice({id: 'ant-10', name: '40m Dipole', type: 'antenna', bands: '40m'})).status);

for (const link of [
    {a_device: 'radio-1', a_port: 'out', b_device: 'sw-ack', b_port: 'in'},
    {a_device: 'sw-ack', a_port: 'ant1', b_device: 'ant-20', b_port: 'in'},
    {a_device: 'sw-ack', a_port: 'ant2', b_device: 'ant-10', b_port: 'in'}
]) {
    const saved = await saveLink(link);
    console.log('link', saved.status, JSON.stringify(saved.body).slice(0, 160));
}

const snap = await snapshot();
const view = snap.body.switches['sw-ack'];
console.log('sw-ack view', JSON.stringify({
    state: view.state, online: view.online, configured: view.configured,
    protocol: view.protocol, ack: view.ack, commanded: view.commanded
}));
