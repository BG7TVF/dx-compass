import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
import {login, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

await login();

section('seed second chain: radio-2 (S2) -> sw-ok -> ant-15');
const radio2 = await saveDevice({
    id: 'radio-2', name: 'Radio 2', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '2'}, access: {}
});
console.log('radio-2', radio2.status, JSON.stringify(radio2.body));
const ant15 = await saveDevice({id: 'ant-15', name: '15m Yagi', type: 'antenna', bands: '15m'});
console.log('ant-15', ant15.status, JSON.stringify(ant15.body));
const swok = await saveDevice({
    id: 'sw-ok', name: '1x5 MQTT (ack)', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/swok'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
    }
});
console.log('sw-ok', swok.status, JSON.stringify(swok.body).slice(0, 300));
for (const link of [
    {a_device: 'radio-2', a_port: 'out', b_device: 'sw-ok', b_port: 'in'},
    {a_device: 'sw-ok', a_port: 'ant1', b_device: 'ant-15', b_port: 'in'}
]) {
    const saved = await saveLink(link);
    console.log('link', saved.status, JSON.stringify(saved.body));
}

section('T1 route through silent device (no ACK) => 202 + ack:false');
const started1 = Date.now();
const r1 = await command('ant-20', {command: 'route', device_id: 'ant-20'}, 'S1');
console.log('elapsed_ms', Date.now() - started1);
console.log('http', r1.status, JSON.stringify(r1.body));
let snap = await snapshot();
let view = snap.body.switches['sw-ack'];
console.log('snapshot sw-ack: state=%s online=%s commanded=%s', view.state, view.online, JSON.stringify(view.commanded));
console.log('snapshot sw-ack: configured=%s protocol=%s', view.configured, view.protocol);
console.log('switch selection', JSON.stringify(snap.body.switch_selection || snap.body.selections || null).slice(0, 300));

section('T2 route through acking device => 202 + ack:true (原有成功路径)');
const started2 = Date.now();
const r2 = await command('ant-15', {command: 'route', device_id: 'ant-15'}, 'S2');
console.log('elapsed_ms', Date.now() - started2);
console.log('http', r2.status, JSON.stringify(r2.body));
snap = await snapshot();
view = snap.body.switches['sw-ok'];
console.log('snapshot sw-ok: state=%s online=%s commanded=%s protocol=%s configured=%s',
    view.state, view.online, JSON.stringify(view.commanded), view.protocol, view.configured);

section('T1b direct select on silent switch');
const r3 = await command('sw-ack', {command: 'select', port: 'in', outlet: 'ant2'}, 'S1');
console.log('http', r3.status, JSON.stringify(r3.body));
snap = await snapshot();
view = snap.body.switches['sw-ack'];
console.log('snapshot sw-ack: state=%s commanded=%s', view.state, JSON.stringify(view.commanded));

await delay(200);
