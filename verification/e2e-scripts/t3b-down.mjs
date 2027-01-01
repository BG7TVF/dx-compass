// broker 不可达（新连接键）→ 502 且不写 commanded。
import {login, saveDevice, saveLink, command, snapshot, section} from './api.mjs';

await login();
section('T3b 新建 sw-down（端口无人监听）');
const sw = await saveDevice({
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
console.log('save', sw.status, sw.body.created);
const radio = await saveDevice({id: 'radio-8', name: 'Radio 8', type: 'radio', bands: '', access_method: 'n1mm', config: {seat: '4'}, access: {}});
console.log('radio', radio.status, JSON.stringify(radio.body).slice(0, 120));
console.log('link', (await saveLink({a_device: 'radio-8', a_port: 'out', b_device: 'sw-down', b_port: 'in'})).status);
console.log('ant80', (await saveDevice({id: 'ant-80', name: '80m', type: 'antenna', bands: '80m'})).status);
console.log('link2', (await saveLink({a_device: 'sw-down', a_port: 'ant1', b_device: 'ant-80', b_port: 'in'})).status);

const started = Date.now();
const routed = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S4');
console.log('route', routed.status, 'elapsed_ms', Date.now() - started, JSON.stringify(routed.body));
const snap = await snapshot();
const view = snap.body.switches['sw-down'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online}));
