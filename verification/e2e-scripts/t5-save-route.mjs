// 界面所用同一条 REST 契约：保存新设备 201 -> route 202。
import {login, saveDevice, saveLink, command, snapshot, section} from './api.mjs';

await login();

section('T5 save(201) -> route(202)');
const sw = await saveDevice({
    id: 'sw-save', name: '保存后即切', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/swave'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}
    }
});
console.log('save', sw.status, 'created', sw.body.created);

const radio = await saveDevice({
    id: 'radio-7', name: 'Radio 7', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '3'}, access: {}
});
const ant = await saveDevice({id: 'ant-30', name: '30m Vertical', type: 'antenna', bands: '30m'});
console.log('radio/ant', radio.status, ant.status);
console.log('link1', (await saveLink({a_device: 'radio-7', a_port: 'out', b_device: 'sw-save', b_port: 'in'})).status);
console.log('link2', (await saveLink({a_device: 'sw-save', a_port: 'ant1', b_device: 'ant-30', b_port: 'in'})).status);

const routed = await command('ant-30', {command: 'route', device_id: 'ant-30'}, 'S3');
console.log('route', routed.status, JSON.stringify(routed.body));
const snap = await snapshot();
const view = snap.body.switches['sw-save'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded, configured: view.configured, protocol: view.protocol, online: view.online}));
