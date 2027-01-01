// 2bb0c98 delta 复验（API 侧）：
//  1) ACK-only 回执帧不再清状态：out_count/position/temperature 保留上次真读数
//  2) broker 断开后按帧时间 + presence.stale_ms 判离线，last_report 不随轮询刷新
//  4) 设备已按 msg_id 回执、口位未回读：ownership.ant_switch.acked=true
//  5) 未绑席位文案不再写「自动绑定」
//  8) 回归：预设 ACK 默认、70cm 波段
import {createRequire} from 'node:module';
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
const mqtt = require('mqtt');

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';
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

/* ---------- 1. ACK-only 回执帧 ---------- */
section('1 ACK-only 回执帧不清状态');
for (const id of ['sw-c5-val']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
const valSave = await saveDevice({
    id: 'sw-c5-val', name: 'C5 读数切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18836, topic_prefix: 'e2e/c5/val', poll_interval_ms: 600,
            timeout_ms: 800},
        presence: {mode: 'lwt', stale_ms: 5000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'temperature', label: '温度', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.temperature'}},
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
console.log('create sw-c5-val', valSave.status, JSON.stringify(valSave.body.error || ''));

let valuesBefore = null;
for (let i = 0; i < 20; i += 1) {
    await delay(700);
    const snap = await snapshot();
    const custom = (snap.body.customs || {})['sw-c5-val'] || {};
    const values = custom.values || {};
    if (values.out_count === 4 && values.position === 2 && values.temperature === 31) {
        valuesBefore = values;
        break;
    }
}
console.log('values before command', JSON.stringify(valuesBefore));
verdict('1a 真实读数先落地（出口数 4 / 口位 2 / 温度 31）',
    !!valuesBefore && valuesBefore.out_count === 4 && valuesBefore.position === 2
    && valuesBefore.temperature === 31, {values: valuesBefore});

/* 下发一次切换：设备收到后只回 ACK-only 帧 */
const sel = await command('sw-c5-val', {command: 'select', port: 'in', outlet: 'ant3'}, 'S1');
console.log('select', sel.status, JSON.stringify(sel.body));
await delay(3000);
const snapAfter = await snapshot();
const customAfter = (snapAfter.body.customs || {})['sw-c5-val'] || {};
const valuesAfter = customAfter.values || {};
const switchAfter = (snapAfter.body.switches || {})['sw-c5-val'] || {};
const statusAfter = (snapAfter.body.status || {})['sw-c5-val'] || {};
console.log('after ack-only', JSON.stringify({values: valuesAfter, switch: {
    state: switchAfter.state, acked: switchAfter.acked, verified: switchAfter.verified,
    online: switchAfter.online, error: switchAfter.error},
    status: {state: statusAfter.state, online: statusAfter.online, error: statusAfter.error}}));
verdict('1b 回执帧后 out_count/position/temperature 保留上次真读数（没有被清 0）',
    valuesAfter.out_count === 4 && valuesAfter.position === 2 && valuesAfter.temperature === 31,
    {values: valuesAfter});
verdict('1c 回执帧不算错误、不把在线打成离线',
    !customAfter.last_error && customAfter.online === true && statusAfter.online === true,
    {last_error: customAfter.last_error || null, online: customAfter.online, status: statusAfter.state});
verdict('1d 「回读已确认」与读数不再矛盾（verified 时读数非 0）',
    !(switchAfter.verified === true && (valuesAfter.out_count === 0 || valuesAfter.position === 0)),
    {verified: switchAfter.verified, out_count: valuesAfter.out_count, position: valuesAfter.position});
verdict('1e ACK 被记录为 acked（设备确实收到命令）', switchAfter.acked === true,
    {acked: switchAfter.acked, state: switchAfter.state});

/* ---------- 2. broker 断开后按帧时间判离线 ---------- */
section('2 broker 断开：旧帧不续命、last_report 不刷新');
for (const id of ['sw-c5-stale']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
const staleSave = await saveDevice({
    id: 'sw-c5-stale', name: 'C5 停报切换器', type: 'switch', bands: '',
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
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}}
        ]
    }
});
console.log('create sw-c5-stale', staleSave.status, JSON.stringify(staleSave.body.error || ''));

let freshView = null;
for (let i = 0; i < 20; i += 1) {
    await delay(600);
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-c5-stale'] || {};
    if (status.online === true && status.last_report) { freshView = status; break; }
}
console.log('fresh', JSON.stringify({state: freshView && freshView.state, online: freshView && freshView.online,
    last_report: freshView && freshView.last_report}));
verdict('2a 先确认在线且有最近上报', !!freshView && freshView.online === true && !!freshView.last_report,
    {online: freshView && freshView.online});

/* 让假设备彻底停报（broker4 订阅 e2e/once/stop 后不再发帧） */
const stopper = mqtt.connect('mqtt://127.0.0.1:18833');
await new Promise(resolve => stopper.on('connect', resolve));
stopper.publish('e2e/once/stop', '1');
await delay(800);
const stopLog = (await import('node:fs')).readFileSync('/tmp/dx-e2e/broker4.log', 'utf8');
console.log('broker4 log tail', JSON.stringify(stopLog.trim().split('\n').slice(-1)));
stopper.end();

const reports = [];
let offlineView = null;
for (let i = 0; i < 30; i += 1) {
    await delay(700);
    const snap = await snapshot();
    const status = (snap.body.status || {})['sw-c5-stale'] || {};
    reports.push({state: status.state, online: status.online, last_report: status.last_report,
        age_ms: status.age_ms, error: status.error || null});
    if (status.state === 'offline' || status.online === false) {
        offlineView = status;
        break;
    }
}
console.log('after stop', JSON.stringify(reports.slice(-4)));
verdict('2b 停报后按 presence.stale_ms 判离线', !!offlineView && offlineView.state === 'offline'
    && offlineView.online === false, {state: offlineView && offlineView.state});
verdict('2c last_report 固定为最后一帧的时间，不随轮询刷新',
    !!offlineView && offlineView.last_report === freshView.last_report,
    {before: freshView.last_report, after: offlineView && offlineView.last_report});
verdict('2d 离线带原因与 age_ms', !!offlineView && !!offlineView.error
    && Number.isFinite(offlineView.age_ms) && offlineView.age_ms > 1000,
    {error: offlineView && offlineView.error, age_ms: offlineView && offlineView.age_ms});
// 再等两轮，上报时间不能往前跳
await delay(1600);
const snapLater = await snapshot();
const laterStatus = (snapLater.body.status || {})['sw-c5-stale'] || {};
verdict('2e 继续轮询不会给旧帧续命', laterStatus.last_report === freshView.last_report
    && laterStatus.online === false, {last_report: laterStatus.last_report, online: laterStatus.online});

/* ---------- 4. OP：已回执·未回读 ---------- */
section('4 ownership.ant_switch.acked');
for (const id of ['radio-c5', 'sw-c5-ack', 'ant-c5']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('radio-c5', (await saveDevice({
    id: 'radio-c5', name: 'Radio C5', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
const ackSwitch = await saveDevice({
    id: 'sw-c5-ack', name: 'C5 ACK only', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18832, topic_prefix: 'e2e/ackonly'},
        fields: [{id: 'selected_out', label: '出口', data_type: 'u8', writable: true}],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
    }
});
console.log('sw-c5-ack', ackSwitch.status, JSON.stringify(ackSwitch.body.error || ''));
console.log('link radio-c5 -> sw-c5-ack',
    (await saveLink({a_device: 'radio-c5', a_port: 'out', b_device: 'sw-c5-ack', b_port: 'in'})).status);
console.log('ant-c5', (await saveDevice({id: 'ant-c5', name: 'C5 20m antenna', type: 'antenna', bands: '17m'})).status);
console.log('link sw-c5-ack:ant1 -> ant-c5',
    (await saveLink({a_device: 'sw-c5-ack', a_port: 'ant1', b_device: 'ant-c5', b_port: 'in'})).status);

await delay(1000);
const routeC5 = await command('ant-c5', {command: 'route', device_id: 'ant-c5'}, 'S1');
console.log('route ant-c5', routeC5.status, JSON.stringify(routeC5.body));
await delay(1500);
const snapAck = await snapshot();
const seat = (((snapAck.body.ownership || {}).by_seat) || {}).S1 || {};
const antSwitch = seat.ant_switch || {};
const swAck = (snapAck.body.switches || {})['sw-c5-ack'] || {};
console.log('S1 ant_switch', JSON.stringify({routed: antSwitch.routed, confirmed: antSwitch.confirmed,
    unconfirmed: antSwitch.unconfirmed, acked: antSwitch.acked}));
console.log('switches sw-c5-ack', JSON.stringify({state: swAck.state, acked: swAck.acked, verified: swAck.verified}));
verdict('4a 已回执未回读：unconfirmed=true 且 acked=true',
    antSwitch.unconfirmed === true && antSwitch.acked === true,
    {unconfirmed: antSwitch.unconfirmed, acked: antSwitch.acked});
verdict('4b 设备视图同口径（switch.state=acked、verified=false）',
    swAck.state === 'acked' && swAck.acked === true && swAck.verified === false,
    {state: swAck.state, verified: swAck.verified});
verdict('4c route 命令本身没失败（202）', routeC5.status === 202, {status: routeC5.status});

/* ---------- 5. 未绑席位文案 ---------- */
section('5 设备页文案不再写「自动绑定」');
const i18nText = await (await fetch(BASE + '/js/i18n.js?v=2.4.32')).text();
const assignAuto = (i18nText.match(/'dev\.seat\.assignAuto': '([^']*)'/g) || []);
const loggerLive = (i18nText.match(/'dev\.logger\.live': '([^']*)'/g) || []);
const loggerWaiting = (i18nText.match(/'dev\.logger\.waiting': '([^']*)'/g) || []);
console.log('assignAuto', JSON.stringify(assignAuto));
console.log('logger.live', JSON.stringify(loggerLive));
console.log('logger.waiting', JSON.stringify(loggerWaiting));
const joined = [...assignAuto, ...loggerLive, ...loggerWaiting].join(' | ');
verdict('5a 席位下拉/日志文案不再出现「自动绑定 / automatically」',
    assignAuto.length >= 2 && loggerLive.length >= 2 && loggerWaiting.length >= 2
    && !/自动绑定|自动新建席位|bind automatically|binds as soon as/i.test(joined), {joined});
verdict('5b 文案指向「填席位号 + 计算机名/型号匹配」',
    /请选定席位号|pick a seat number/.test(joined) && /计算机名|computer name/.test(joined), {});
const unboundMsg = (i18nText.match(/'op\.antswitch\.unbound': '([^']*)'/g) || []);
console.log('antswitch.unbound', JSON.stringify(unboundMsg));
verdict('5c 未绑席位的天线卡提示写清缺哪一步',
    unboundMsg.length >= 2 && /席位/.test(unboundMsg[0]) && /计算机名|电台型号/.test(unboundMsg[0]),
    {msg: unboundMsg[0]});
const unmatchedMsg = (i18nText.match(/'op\.antswitch\.unmatched': '([^']*)'/g) || []);
verdict('5d 席位已绑但未匹配到实时报文有单独提示', unmatchedMsg.length >= 2,
    {msg: unmatchedMsg[0] || null});

/* ---------- 8. 回归：预设 ACK 默认 / 70cm ---------- */
section('8 回归：预设 ACK 默认、70cm 波段');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-c5-preset'}});
const presetSave = await saveDevice({
    id: 'sw-c5-preset', name: 'C5 preset', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18832, topic_prefix: 'switch/device/sw-c5-preset'},
        preset: 'dx-json-switch'
    }
});
console.log('preset save', presetSave.status, JSON.stringify(presetSave.body.error || ''));
const presetAccess = await dbAccess('sw-c5-preset');
const ackCfg = presetAccess && presetAccess.ack;
console.log('preset ack', JSON.stringify(ackCfg));
verdict('8a 新建 dx-json-switch 预设 ACK 默认开启', presetSave.status === 201
    && !!ackCfg && ackCfg.enabled !== false, {ack: ackCfg});

const ant70 = await saveDevice({id: 'ant-c5-70', name: 'C5 70cm', type: 'antenna', bands: '70cm,2m'});
const snap70 = await snapshot();
const bands70 = ((snap70.body.devices || []).find(d => d.id === 'ant-c5-70') || {}).bands;
const bad70 = await saveDevice({id: 'ant-c5-bad', name: 'bad', type: 'antenna', bands: '70 centimeters'});
console.log('70cm', ant70.status, JSON.stringify(bands70), 'bad', bad70.status, JSON.stringify(bad70.body.error));
verdict('8b 70cm 保存成功、非法写法仍拒', ant70.status === 201 && Array.isArray(bands70)
    && bands70.includes('70cm') && bad70.status === 400 && bad70.body.error === 'invalid-band',
    {bands: bands70, bad: bad70.body.error});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-c5-70'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-c5-bad'}});

/* ---------- 汇总 ---------- */
section('汇总');
const failed = results.filter(item => !item.ok);
console.log(JSON.stringify({total: results.length, pass: results.length - failed.length,
    fail: failed.length, failed: failed.map(item => item.name)}));
process.exit(failed.length ? 1 : 0);
