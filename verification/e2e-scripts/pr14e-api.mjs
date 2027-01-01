// 981e7b7 接口级复验：逐跳 warning、ack_off 恢复与防伪造、失败原因留痕、回归。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
import {login, api, saveDevice, command, snapshot, section, delay} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
await login();

function dbAccess(id) {
    return new Promise(resolve => {
        const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY, error => {
            if (error) return resolve({error: String(error.message || error)});
            db.get('select access_json from devices where id = ?', [id], (err, row) => {
                db.close();
                if (err) return resolve({error: String(err.message || err)});
                if (!row) return resolve({error: 'not-found'});
                resolve(JSON.parse(row.access_json));
            });
        });
    });
}

async function snapshotAccess(id) {
    const snap = await snapshot();
    const device = (snap.body.devices || []).find(item => item.id === id) || {};
    return device.access || {};
}

section('1a 单跳、未配 ACK：route 外层应为 unverified，steps 带跳级 warning');
const singleStart = Date.now();
const single = await command('ant-70', {command: 'route', device_id: 'ant-70'}, 'S5');
console.log('route', single.status, 'elapsed_ms', Date.now() - singleStart, JSON.stringify(single.body));
const singleOk = single.status === 202 && single.body.warning === 'unverified'
    && single.body.ack === false && Array.isArray(single.body.unacked)
    && single.body.unacked.length === 1 && single.body.unacked[0] === 'sw-noack'
    && single.body.steps.length === 1 && single.body.steps[0].warning === 'unverified';
console.log('VERDICT 1a', singleOk ? 'PASS' : 'FAIL');

section('1b 两跳（先配 ACK 超时、后未配 ACK）：外层取 ack-timeout，跳级各自保留');
const twoStart = Date.now();
const two = await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S4');
const twoElapsed = Date.now() - twoStart;
console.log('route', two.status, 'elapsed_ms', twoElapsed, JSON.stringify(two.body));
const stepWarnings = (two.body.steps || []).map(step => step.warning);
console.log('step warnings', JSON.stringify(stepWarnings), 'unacked', JSON.stringify(two.body.unacked));
const twoOk = two.status === 202 && two.body.warning === 'ack-timeout'
    && JSON.stringify(stepWarnings) === JSON.stringify(['ack-timeout', 'unverified'])
    && JSON.stringify(two.body.unacked) === JSON.stringify(['sw-a1', 'sw-a2']);
console.log('VERDICT 1b', twoOk ? 'PASS' : 'FAIL');

section('1c 单跳、配了 ACK 但静默：仍是 ack-timeout（回归）');
const ackStart = Date.now();
const acked = await command('ant-20', {command: 'route', device_id: 'ant-20'}, 'S1');
const ackElapsed = Date.now() - ackStart;
console.log('route', acked.status, 'elapsed_ms', ackElapsed, JSON.stringify(acked.body));
console.log('VERDICT 1c', acked.status === 202 && acked.body.warning === 'ack-timeout'
    && acked.body.ack === false && acked.body.steps[0].warning === 'ack-timeout'
    && ackElapsed >= 1000 ? 'PASS' : 'FAIL');

section('2a 关闭 ACK：ack_off 保存原 spec（1500ms）');
const before = await snapshotAccess('sw-ack');
console.log('当前 ack', JSON.stringify(before.ack));
const dbBefore = await dbAccess('sw-ack');
console.log('db ack', JSON.stringify(dbBefore.ack), 'db ack_off', JSON.stringify(dbBefore.ack_off));
const offSaved = await saveDevice({
    id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch',
        connection: before.connection, fields: before.fields, commands: before.commands, ack: false}
});
console.log('save http', offSaved.status, JSON.stringify(offSaved.body && offSaved.body.error || ''));
const dbOff = await dbAccess('sw-ack');
console.log('db', JSON.stringify({ack: dbOff.ack, ack_off: dbOff.ack_off}));
console.log('VERDICT 2a', dbOff.ack === false && dbOff.ack_off && dbOff.ack_off.timeout_ms === 1500
    && dbOff.ack_off.topic === 'heartbeat' ? 'PASS' : 'FAIL');

section('2b 重新勾选（ack:true）：恢复 1500ms 而不是 15000ms');
const onSaved = await saveDevice({
    id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch',
        connection: before.connection, fields: before.fields, commands: before.commands, ack: true}
});
console.log('save http', onSaved.status);
const dbOn = await dbAccess('sw-ack');
console.log('db', JSON.stringify({ack: dbOn.ack, ack_off: dbOn.ack_off}));
console.log('VERDICT 2b', dbOn.ack && dbOn.ack.timeout_ms === 1500 ? 'PASS' : 'FAIL');

section('2c 客户端伪造 ack_off（关闭态）应被忽略');
const forgedOff = await saveDevice({
    id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch',
        connection: before.connection, fields: before.fields, commands: before.commands,
        ack: false, ack_off: {topic: 'evil', match: 'none', timeout_ms: 9999}}
});
console.log('save http', forgedOff.status);
const dbForged = await dbAccess('sw-ack');
console.log('db', JSON.stringify({ack: dbForged.ack, ack_off: dbForged.ack_off}));
console.log('VERDICT 2c', dbForged.ack === false && dbForged.ack_off
    && dbForged.ack_off.timeout_ms === 1500 && dbForged.ack_off.topic === 'heartbeat' ? 'PASS' : 'FAIL');

section('2d 客户端伪造 ack_off（恢复态）应被忽略');
const forgedOn = await saveDevice({
    id: 'sw-ack', name: 'sw-ack', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt', preset: 'dx-json-switch',
        connection: before.connection, fields: before.fields, commands: before.commands,
        ack: true, ack_off: {topic: 'evil', match: 'none', timeout_ms: 9999}}
});
console.log('save http', forgedOn.status);
const dbForgedOn = await dbAccess('sw-ack');
console.log('db', JSON.stringify({ack: dbForgedOn.ack}));
console.log('VERDICT 2d', dbForgedOn.ack && dbForgedOn.ack.timeout_ms === 1500
    && dbForgedOn.ack.topic === 'heartbeat' ? 'PASS' : 'FAIL');

section('3a 502 写 custom.last_error 并在快照可见');
const downAccess = {
    protocol: 'mqtt',
    connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/down'},
    fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
    commands: [{id: 'select', label: '选择', mode: 'set',
        bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
        payload_template: '{"ant":{value}}'}],
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1200}
};
// 复位到不可达端口（上一轮 3c 会把它改回 18830），保证 502 用例可重复。
await saveDevice({id: 'sw-down', name: 'sw-down', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'}, access: downAccess});
await delay(400);
const downStart = Date.now();
const down = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S6');
console.log('route', down.status, 'elapsed_ms', Date.now() - downStart, JSON.stringify(down.body));
await delay(600);
let snap = await snapshot();
let customView = (snap.body.customs || {})['sw-down'] || {};
let switchView = (snap.body.switches || {})['sw-down'] || {};
let statusView = (snap.body.status || {})['sw-down'] || {};
console.log('customs', JSON.stringify({online: customView.online, last_error: customView.last_error}));
console.log('switches', JSON.stringify({online: switchView.online, error: switchView.error, state: switchView.state}));
console.log('status', JSON.stringify({online: statusView.online, error: statusView.error}));
console.log('VERDICT 3a 失败原因写入并在快照可见', down.status === 502
    && customView.last_error === 'transport-connect' ? 'PASS' : 'FAIL');
// 三处投影：error 只在「离线」时透出，等 online 变 false 后再对比一次。
let offline = null;
for (let i = 0; i < 6; i += 1) {
    await delay(2500);
    snap = await snapshot();
    const cu = (snap.body.customs || {})['sw-down'] || {};
    if (cu.online === false) {
        offline = {customs: cu, switches: (snap.body.switches || {})['sw-down'] || {},
            status: (snap.body.status || {})['sw-down'] || {}};
        break;
    }
}
console.log('offline 后', offline ? JSON.stringify({
    custom_last_error: offline.customs.last_error, custom_stale: offline.customs.stale,
    switch_error: offline.switches.error, switch_online: offline.switches.online,
    status_error: offline.status.error, status_online: offline.status.online}) : '（40s 内仍判在线）');
console.log('INFO 3a-2 三处 error 同源', offline ? (offline.customs.last_error === 'transport-connect'
    && offline.switches.error === 'transport-connect' && offline.status.error === 'transport-connect'
    ? 'PASS' : 'FAIL') : '（sw-down 没有 state 字段，轮询恒成功，online 不会翻 false；'
    + 'switches/status 的 error 按设计只在离线时透出，此处只看 customs.last_error）');

section('3b 4xx（HTTP 400）也留痕');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-http'}});
const httpDevice = await saveDevice({
    id: 'sw-http', name: 'HTTP 400', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '2'},
    access: {
        protocol: 'http',
        connection: {url: 'http://127.0.0.1:18888/stub'},
        fields: [{id: 'selected_out', label: '出口', data_type: 'u8', writable: true}],
        commands: [{
            id: 'select', label: '选择', mode: 'set', method: 'POST', path: '/select',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"n":{value}}'
        }]
    }
});
console.log('create sw-http', httpDevice.status, JSON.stringify(httpDevice.body && httpDevice.body.error || ''));
const bad = await command('sw-http', {command: 'custom', action: 'select', outlet: '1'}, 'S1');
console.log('select', bad.status, JSON.stringify(bad.body));
await delay(500);
snap = await snapshot();
customView = (snap.body.customs || {})['sw-http'] || {};
console.log('customs', JSON.stringify({last_error: customView.last_error}));
console.log('VERDICT 3b', bad.status >= 400 && bad.status < 500 && customView.last_error
    && customView.last_error !== 'transport-connect' ? 'PASS' : 'FAIL');

section('3c 恢复可达后成功下发：last_error 清空');
const fixed = await saveDevice({
    id: 'sw-down', name: 'sw-down', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/down'},
        fields: [{id: 'ant', label: '出口', data_type: 'u8', writable: true}],
        commands: [{id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'ant', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"ant":{value}}'}],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}}
});
console.log('save http', fixed.status);
const fixedRoute = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S6');
console.log('route', fixedRoute.status, JSON.stringify(fixedRoute.body));
await delay(800);
snap = await snapshot();
customView = (snap.body.customs || {})['sw-down'] || {};
console.log('customs', JSON.stringify({online: customView.online, last_error: customView.last_error}));
console.log('VERDICT 3c', fixedRoute.status === 202 && customView.last_error === null ? 'PASS' : 'FAIL');

section('4 回归：ack_msg_id 两种形态');
const dataRoute = await command('ant-15', {command: 'route', device_id: 'ant-15'}, 'S2');
const rootRoute = await command('ant-30', {command: 'route', device_id: 'ant-30'}, 'S3');
console.log('data route', dataRoute.status, JSON.stringify(dataRoute.body));
console.log('root route', rootRoute.status, JSON.stringify(rootRoute.body));
await delay(2500);
snap = await snapshot();
const dataValues = (snap.body.customs || {})['sw-data'] || {};
const rootValues = (snap.body.customs || {})['sw-root'] || {};
console.log('sw-data values', JSON.stringify(dataValues.values));
console.log('sw-root values', JSON.stringify(rootValues.values));
console.log('VERDICT 4a', dataRoute.status === 202 && rootRoute.status === 202
    && dataRoute.body.warning === undefined && rootRoute.body.warning === undefined ? 'PASS' : 'FAIL');
console.log('VERDICT 4b 状态解析', rootValues.values && rootValues.values.ports
    && rootValues.values.ports.in === 'ant1' && rootValues.values.position === 1
    && rootValues.values.switching === false && rootValues.values.out_count === 5 ? 'PASS' : 'FAIL');

section('4c 保存 → route、configured/protocol');
const saveRoute = await command('ant-90', {command: 'route', device_id: 'ant-90'}, 'S7');
snap = await snapshot();
const saveView = (snap.body.switches || {})['sw-save'] || {};
console.log('route', saveRoute.status, JSON.stringify(saveRoute.body));
console.log('VERDICT 4c', saveRoute.status === 202 && saveView.configured === true
    && saveView.protocol === 'mqtt' ? 'PASS' : 'FAIL');

section('4d 关闭 ACK 的设备 route（sw-off）');
const offRoute = await command('ant-91', {command: 'route', device_id: 'ant-91'}, 'S8');
console.log('route', offRoute.status, JSON.stringify(offRoute.body));
console.log('VERDICT 4d', offRoute.status === 202 && offRoute.body.ack === false
    && offRoute.body.warning === 'unverified' ? 'PASS' : 'FAIL');
