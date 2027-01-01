// d95dd01 delta 复验（API 侧）：
//  1) broker 断开 120 秒后 status.online / switches.online / customs.online 三处一致为 false
//  2) 回读确认后归属投影不再「未回读」（verifiedSwitches 贯通）
//  6) 有 ACK 的成功回执带 ack:true（界面据此走绿色成功态）
//  7) 回归：预设 ACK 默认、70cm
import {createRequire} from 'node:module';
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
const mqtt = require('mqtt');

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
await login();

const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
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

/* ---------- 1. broker 断开 120 秒后三处口径一致 ---------- */
section('1 broker 断开 120 秒后的在线口径');
for (const id of ['sw-d6-long']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
const longSave = await saveDevice({
    id: 'sw-d6-long', name: 'D6 停报切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18833, topic_prefix: 'e2e/once', poll_interval_ms: 500,
            timeout_ms: 700},
        presence: {mode: 'lwt', stale_ms: 1500},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }]
    }
});
console.log('create sw-d6-long', longSave.status, JSON.stringify(longSave.body.error || ''));

let onlineView = null;
for (let i = 0; i < 20; i += 1) {
    await delay(700);
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-d6-long'] || {};
    const sw = (snap.body.switches || {})['sw-d6-long'] || {};
    const custom = (snap.body.customs || {})['sw-d6-long'] || {};
    if (status.online === true && sw.online === true && custom.online === true && sw.verified === true) {
        onlineView = {status, sw, custom};
        break;
    }
}
console.log('在线时', JSON.stringify({status: onlineView && {state: onlineView.status.state, online: onlineView.status.online,
    last_report: onlineView.status.last_report}, sw: onlineView && {state: onlineView.sw.state,
    online: onlineView.sw.online, verified: onlineView.sw.verified},
    custom: onlineView && {online: onlineView.custom.online}}));
verdict('1a 停报前三处都是在线、状态回读已确认', !!onlineView
    && onlineView.status.online === true && onlineView.sw.online === true
    && onlineView.custom.online === true && onlineView.sw.verified === true,
    {status: onlineView && onlineView.status.state});

/* 再下发一次命令，把 state.online=true 这个「旧标记」置上（修复前它会永远为真） */
const selLong = await command('sw-d6-long', {command: 'select', port: 'in', outlet: 'ant2'}, 'S1');
console.log('select', selLong.status, JSON.stringify({ack: selLong.body.ack, state: selLong.body.state}));

/* 让假设备彻底停报 */
const stopper = mqtt.connect('mqtt://127.0.0.1:18833');
await new Promise(resolve => stopper.on('connect', resolve));
stopper.publish('e2e/once/stop', '1');
await delay(1000);
stopper.end();
const stopAt = Date.now();
console.log('停报时刻', new Date(stopAt).toISOString());

let offlineView = null;
for (let i = 0; i < 40; i += 1) {
    await delay(1000);
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-d6-long'] || {};
    if (status.online === false) { offlineView = {status, at: Date.now()}; break; }
}
console.log('转离线', JSON.stringify({state: offlineView && offlineView.status.state,
    last_report: offlineView && offlineView.status.last_report,
    after_ms: offlineView && offlineView.at - stopAt}));
verdict('1b 停报后转离线（不再靠 state.online 旧标记假装在线）',
    !!offlineView && offlineView.status.online === false && offlineView.status.state === 'offline',
    {state: offlineView && offlineView.status.state});

/* 等到停报后满 120 秒，再确认三处仍然一致为 false */
while (Date.now() - stopAt < 122000) {
    await delay(2000);
}
const snap120 = await snapshot();
const status120 = (snap120.body.status || {})['sw-d6-long'] || {};
const sw120 = (snap120.body.switches || {})['sw-d6-long'] || {};
const custom120 = (snap120.body.customs || {})['sw-d6-long'] || {};
console.log('120 秒后', JSON.stringify({
    status: {state: status120.state, online: status120.online, last_report: status120.last_report,
        age_ms: status120.age_ms, error: status120.error || null},
    switch: {state: sw120.state, online: sw120.online, verified: sw120.verified, last_readback: sw120.last_readback},
    custom: {online: custom120.online, stale: custom120.stale, last_error: custom120.last_error || null}}));
verdict('1c 断开 120 秒后 status.online=false', status120.online === false, {state: status120.state});
verdict('1d 同一时刻 switches.online=false 且状态是离线',
    sw120.online === false && ['offline', 'unknown'].includes(sw120.state), {state: sw120.state});
verdict('1e 同一时刻 customs.online=false', custom120.online === false, {online: custom120.online});
verdict('1f 三处口径一致（不再出现 online 与 state 互斥的组合）',
    status120.online === sw120.online && sw120.online === custom120.online
    && !(status120.online === false && status120.state === 'online'), {
        status: status120.online, switch: sw120.online, custom: custom120.online,
        statusState: status120.state});
verdict('1g 离线仍带最后上报时间与 age_ms（读数不丢）',
    !!status120.last_report && Number.isFinite(status120.age_ms) && status120.age_ms > 110000,
    {last_report: status120.last_report, age_ms: status120.age_ms});

/* ---------- 2 / 6. 回读确认贯通 + ACK 成功回执 ---------- */
section('2 / 6 回读确认后归属投影与设备视图一致');
for (const id of ['radio-d6', 'sw-d6-val', 'ant-d6']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('radio-d6', (await saveDevice({
    id: 'radio-d6', name: 'Radio D6', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
const valSave = await saveDevice({
    id: 'sw-d6-val', name: 'D6 读数切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18836, topic_prefix: 'e2e/c5/val', poll_interval_ms: 600,
            timeout_ms: 800},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
    }
});
console.log('sw-d6-val', valSave.status, JSON.stringify(valSave.body.error || ''));
console.log('link radio-d6 -> sw-d6-val',
    (await saveLink({a_device: 'radio-d6', a_port: 'out', b_device: 'sw-d6-val', b_port: 'in'})).status);
console.log('ant-d6', (await saveDevice({id: 'ant-d6', name: 'D6 20m', type: 'antenna', bands: '20m'})).status);
console.log('link sw-d6-val:ant1 -> ant-d6',
    (await saveLink({a_device: 'sw-d6-val', a_port: 'ant1', b_device: 'ant-d6', b_port: 'in'})).status);
await delay(3000);

const routeD6 = await command('ant-d6', {command: 'route', device_id: 'ant-d6'}, 'S1');
console.log('route ant-d6', routeD6.status, JSON.stringify({ack: routeD6.body.ack, error: routeD6.body.error || null,
    steps: routeD6.body.steps}));
verdict('6a 有 ACK 的切换在响应里带 ack:true', routeD6.status === 202 && routeD6.body.ack === true,
    {ack: routeD6.body.ack});

let readbackView = null;
for (let i = 0; i < 20; i += 1) {
    await delay(800);
    const snap = await snapshot();
    const sw = (snap.body.switches || {})['sw-d6-val'] || {};
    const seat = ((((snap.body.ownership || {}).by_seat) || {}).S1) || {};
    const ant = seat.ant_switch || {};
    if (sw.verified === true) {
        readbackView = {sw, ant};
        break;
    }
}
console.log('回读确认后', JSON.stringify({switch: readbackView && {
    state: readbackView.sw.state, verified: readbackView.sw.verified, acked: readbackView.sw.acked,
    online: readbackView.sw.online}, ant: readbackView && {
    routed: readbackView.ant.routed, confirmed: readbackView.ant.confirmed,
    unconfirmed: readbackView.ant.unconfirmed, acked: readbackView.ant.acked}}));
verdict('2a 设备视图写「回读已确认」（verified=true）',
    !!readbackView && readbackView.sw.verified === true, {verified: readbackView && readbackView.sw.verified});
verdict('2b 同一时刻归属投影不再是「未回读」（unconfirmed=false）',
    !!readbackView && readbackView.ant.unconfirmed === false, {unconfirmed: readbackView && readbackView.ant.unconfirmed});
verdict('2c 同一时刻「已回执·未回读」也随之为 false',
    !!readbackView && readbackView.ant.acked === false, {acked: readbackView && readbackView.ant.acked});
verdict('2d 回读后状态与回执不再矛盾（acked=false 时 state 不是 acked）',
    !!readbackView && !(readbackView.sw.acked === false && readbackView.sw.state === 'acked'),
    {state: readbackView && readbackView.sw.state, acked: readbackView && readbackView.sw.acked});

/* ---------- 7. 回归 ---------- */
section('7 回归：预设 ACK 默认、70cm');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-d6-preset'}});
const preset = await saveDevice({
    id: 'sw-d6-preset', name: 'D6 preset', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18832, topic_prefix: 'switch/device/sw-d6-preset'},
        preset: 'dx-json-switch'
    }
});
const presetAccess = await dbAccess('sw-d6-preset');
console.log('preset', preset.status, JSON.stringify(presetAccess && presetAccess.ack));
verdict('7a 新建 dx-json-switch 预设默认开启 ACK', preset.status === 201
    && !!(presetAccess && presetAccess.ack), {ack: presetAccess && presetAccess.ack});
const ant70 = await saveDevice({id: 'ant-d6-70', name: 'D6 70cm', type: 'antenna', bands: '70cm,2m'});
const snap70 = await snapshot();
const bands70 = ((snap70.body.devices || []).find(d => d.id === 'ant-d6-70') || {}).bands;
const bad70 = await saveDevice({id: 'ant-d6-bad', name: 'bad', type: 'antenna', bands: '70 centimeters'});
verdict('7b 70cm 保存成功、非法写法仍拒', ant70.status === 201 && Array.isArray(bands70)
    && bands70.includes('70cm') && bad70.status === 400 && bad70.body.error === 'invalid-band',
    {bands: bands70, bad: bad70.body.error});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-d6-70'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-d6-bad'}});

section('汇总');
const failed = results.filter(item => !item.ok);
console.log(JSON.stringify({total: results.length, pass: results.length - failed.length,
    fail: failed.length, failed: failed.map(item => item.name)}));
process.exit(failed.length ? 1 : 0);
