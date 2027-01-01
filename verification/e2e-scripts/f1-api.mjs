// 7b7eb6b 复验：心跳作为回读证据、decode string 分支、回归。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
await login();

function dbAccess(id) {
    return new Promise(resolve => {
        const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY, error => {
            if (error) return resolve({error: String(error.message || error)});
            db.get('select access_json from devices where id = ?', [id], (err, row) => {
                db.close();
                if (err || !row) return resolve({error: String(err || 'not-found')});
                resolve(JSON.parse(row.access_json));
            });
        });
    });
}

async function view(id) {
    const snap = await snapshot();
    return {
        switches: (snap.body.switches || {})[id] || {},
        customs: (snap.body.customs || {})[id] || {},
        status: (snap.body.status || {})[id] || {}
    };
}

section('1a 只有心跳、没有 state 字段：last_readback / age_ms 不再为空');
await delay(4000);
let v = await view('sw-hb');
console.log('switches', JSON.stringify({state: v.switches.state, online: v.switches.online,
    last_readback: v.switches.last_readback, age_ms: v.switches.age_ms}));
console.log('status', JSON.stringify({state: v.status.state, last_report: v.status.last_report, online: v.status.online}));
console.log('VERDICT 1a', v.switches.last_readback !== null && v.switches.last_readback !== undefined
    && Number.isFinite(v.switches.age_ms) && v.switches.age_ms < 10000
    && v.status.last_report ? 'PASS' : 'FAIL');

section('1b 心跳晚于下发：state=verified、status.state=online');
const routeHb = await command('ant-95', {command: 'route', device_id: 'ant-95'}, 'S9');
console.log('route', routeHb.status, JSON.stringify(routeHb.body));
const routeAt = Date.now();
let promoted = null;
for (let i = 0; i < 8; i += 1) {
    await delay(800);
    v = await view('sw-hb');
    if (v.switches.state === 'verified') {
        promoted = {waited: Date.now() - routeAt, switches: v.switches, status: v.status};
        break;
    }
}
console.log('promoted', promoted ? JSON.stringify({waited_ms: promoted.waited,
    state: promoted.switches.state, verified: promoted.switches.verified,
    last_readback: promoted.switches.last_readback,
    status_state: promoted.status.state, status_online: promoted.status.online}) : '未在 6.4s 内转 verified');
console.log('VERDICT 1b', promoted && promoted.switches.verified === true
    && promoted.status.state === 'online' && promoted.status.online === true ? 'PASS' : 'FAIL');

section('1c 心跳早于下发：仍 unverified，但上报时间正确');
const before = await view('sw-hb2');
console.log('before', JSON.stringify({state: before.switches.state, last_readback: before.switches.last_readback}));
const routeHb2 = await command('ant-96', {command: 'route', device_id: 'ant-96'}, 'S10');
console.log('route', routeHb2.status, JSON.stringify(routeHb2.body));
await delay(3000);
const after = await view('sw-hb2');
console.log('after', JSON.stringify({state: after.switches.state, verified: after.switches.verified,
    last_readback: after.switches.last_readback, age_ms: after.switches.age_ms,
    status_state: after.status.state}));
console.log('VERDICT 1c', after.switches.state === 'unverified' && after.switches.verified === false
    && after.switches.last_readback && before.switches.last_readback
    && after.switches.last_readback === before.switches.last_readback ? 'PASS' : 'FAIL');

section('2 decode：string 原样、enum 映射、json 原样、缺字段不失败');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-dec'}});
const dec = await saveDevice({
    id: 'sw-dec', name: 'sw-dec', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/dec', poll_interval_ms: 1000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'mode', label: '模式', data_type: 'enum', enum: {'0': 'off', '1': 'on'},
                read: {state_topic: 'heartbeat', json_path: 'data.mode'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'absent', label: '缺字段', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.not_there'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 5]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }]
    }
});
console.log('create sw-dec', dec.status, JSON.stringify(dec.body && dec.body.error || ''));
await saveLink({a_device: 'radio-11', a_port: 'out', b_device: 'sw-dec', b_port: 'in'});
await saveDevice({id: 'ant-97', name: '97m', type: 'antenna', bands: '10m'});
await saveLink({a_device: 'sw-dec', a_port: 'ant1', b_device: 'ant-97', b_port: 'in'});
let values = {};
for (let i = 0; i < 10; i += 1) {
    await delay(800);
    const snap = await snapshot();
    values = ((snap.body.customs || {})['sw-dec'] || {}).values || {};
    if (values.state !== undefined && values.ports) break;
}
console.log('values', JSON.stringify(values));
console.log('VERDICT 2a string 不被兜成 0', values.state === 'ok' ? 'PASS' : 'FAIL');
console.log('VERDICT 2b enum 映射', values.mode === 'on' ? 'PASS' : 'FAIL');
console.log('VERDICT 2c json 原样', values.ports && typeof values.ports === 'object'
    && values.ports.in === 'ant5' ? 'PASS' : 'FAIL');
console.log('VERDICT 2d 缺字段不失败', values.absent === undefined || values.absent === null ? 'PASS' : 'FAIL');

section('3a 回归：route 逐跳 warning');
const single = await command('ant-70', {command: 'route', device_id: 'ant-70'}, 'S5');
const two = await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S4');
console.log('single', single.status, JSON.stringify(single.body));
console.log('two', two.status, JSON.stringify(two.body));
console.log('VERDICT 3a', single.body.warning === 'unverified'
    && two.body.warning === 'ack-timeout'
    && JSON.stringify((two.body.steps || []).map(s => s.warning)) === JSON.stringify(['ack-timeout', 'unverified'])
    && JSON.stringify(two.body.unacked) === JSON.stringify(['sw-a1', 'sw-a2']) ? 'PASS' : 'FAIL');

section('3b 回归：ack_msg_id 两种形态 + 状态解析');
const dataRoute = await command('ant-15', {command: 'route', device_id: 'ant-15'}, 'S2');
const rootRoute = await command('ant-30', {command: 'route', device_id: 'ant-30'}, 'S3');
console.log('data', dataRoute.status, JSON.stringify(dataRoute.body));
console.log('root', rootRoute.status, JSON.stringify(rootRoute.body));
await delay(2500);
let snap = await snapshot();
const rootValues = ((snap.body.customs || {})['sw-root'] || {}).values || {};
console.log('sw-root values', JSON.stringify(rootValues));
console.log('VERDICT 3b', dataRoute.status === 202 && rootRoute.status === 202
    && dataRoute.body.warning === undefined && rootRoute.body.warning === undefined
    && rootValues.ports && rootValues.ports.in === 'ant1' && rootValues.position === 1
    && rootValues.switching === false && rootValues.out_count === 5 ? 'PASS' : 'FAIL');

section('3c 回归：ACK 勾选 ack_off 往返');
const before3 = ((await snapshot()).body.devices.find(d => d.id === 'sw-ack') || {}).access || {};
await saveDevice({id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch', connection: before3.connection,
        fields: before3.fields, commands: before3.commands, ack: false}});
const dbOff = await dbAccess('sw-ack');
await saveDevice({id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch', connection: before3.connection,
        fields: before3.fields, commands: before3.commands, ack: true, ack_off: {timeout_ms: 9999}}});
const dbOn = await dbAccess('sw-ack');
console.log('off', JSON.stringify({ack: dbOff.ack, ack_off: dbOff.ack_off}));
console.log('on', JSON.stringify({ack: dbOn.ack}));
console.log('VERDICT 3c', dbOff.ack === false && dbOff.ack_off && dbOff.ack_off.timeout_ms === 1500
    && dbOn.ack && dbOn.ack.timeout_ms === 1500 ? 'PASS' : 'FAIL');

section('3d 回归：502 写 last_error');
await saveDevice({id: 'sw-down', name: 'sw-down', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/down'},
        fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
        commands: [{id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"ant":{value}}'}],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}}});
await delay(400);
const down = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S6');
await delay(600);
snap = await snapshot();
const downCustom = (snap.body.customs || {})['sw-down'] || {};
console.log('route', down.status, JSON.stringify(down.body));
console.log('last_error', JSON.stringify(downCustom.last_error));
console.log('VERDICT 3d', down.status === 502 && downCustom.last_error === 'transport-connect' ? 'PASS' : 'FAIL');

section('3e 回归：保存 → route、configured/protocol');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-save9'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'radio-12'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-98'}});
const made = await saveDevice({id: 'sw-save9', name: '保存后即切', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/save2'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}}});
await saveDevice({id: 'radio-12', name: 'Radio 12', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '12'}, access: {}});
await saveDevice({id: 'ant-98', name: '98m', type: 'antenna', bands: '10m'});
await saveLink({a_device: 'radio-12', a_port: 'out', b_device: 'sw-save9', b_port: 'in'});
await saveLink({a_device: 'sw-save9', a_port: 'ant1', b_device: 'ant-98', b_port: 'in'});
const savedRoute = await command('ant-98', {command: 'route', device_id: 'ant-98'}, 'S12');
snap = await snapshot();
const saveView = (snap.body.switches || {})['sw-save9'] || {};
console.log('save', made.status, 'route', savedRoute.status, JSON.stringify(savedRoute.body));
console.log('VERDICT 3e', made.status === 201 && savedRoute.status === 202
    && saveView.configured === true && saveView.protocol === 'mqtt' ? 'PASS' : 'FAIL');
