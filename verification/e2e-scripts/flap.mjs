// MQTT 连接失败缓存复现：broker 恢复后同一连接键是否还能下发。
import {login, saveDevice, saveLink, command, snapshot} from './api.mjs';

const phase = process.argv[2] || '1';
await login();

if (phase === '1') {
    console.log('save sw-flap', (await saveDevice({
        id: 'sw-flap', name: 'flap', type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '2'},
        access: {
            protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18831, topic_prefix: 'e2e/flap'},
            fields: [{id: 'ant', label: 'out', data_type: 'u8', writable: true}],
            commands: [{
                id: 'select', label: 'select', mode: 'set',
                bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
                payload_template: '{"ant":{value}}'
            }],
            ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}
        }
    })).status);
    console.log('radio', (await saveDevice({id: 'radio-9', name: 'Radio 9', type: 'radio', bands: '', access_method: 'n1mm', config: {seat: '5'}, access: {}})).status);
    console.log('ant', (await saveDevice({id: 'ant-90', name: '90m', type: 'antenna', bands: '80m'})).status);
    console.log('link', (await saveLink({a_device: 'radio-9', a_port: 'out', b_device: 'sw-flap', b_port: 'in'})).status);
    console.log('link2', (await saveLink({a_device: 'sw-flap', a_port: 'ant1', b_device: 'ant-90', b_port: 'in'})).status);
}

const started = Date.now();
const res = await command('ant-90', {command: 'route', device_id: 'ant-90'}, 'S5');
console.log('phase', phase, 'route', res.status, 'elapsed_ms', Date.now() - started, JSON.stringify(res.body));
const snap = await snapshot();
const view = snap.body.switches['sw-flap'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online}));
