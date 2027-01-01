// 第 6 项取证：会心跳、但从未下发过切换命令的切换器，状态口径是否仍自相矛盾。
import {login, api, saveDevice, snapshot, delay} from './api.mjs';

await login();
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-never'}});
const saved = await saveDevice({
    id: 'sw-never', name: '从没切过的切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '2'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/hb', poll_interval_ms: 1000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }]
    }
});
console.log('create', saved.status, JSON.stringify(saved.body.error || ''));
await delay(3500);
const snap = await snapshot();
const status = (snap.body.status || {})['sw-never'] || {};
const view = (snap.body.switches || {})['sw-never'] || {};
console.log('status', JSON.stringify(status));
console.log('switch', JSON.stringify({state: view.state, online: view.online, verified: view.verified,
    acked: view.acked, last_readback: view.last_readback}));
const bad = status.online === true && status.state === 'awaiting';
console.log('VERDICT 6d 心跳已到却仍标「等待首次上报」', bad ? 'FAIL（矛盾仍在）' : 'PASS',
    JSON.stringify({online: status.online, state: status.state, last_report: status.last_report}));
