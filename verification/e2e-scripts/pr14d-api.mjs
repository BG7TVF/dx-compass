// PR #14（b60de28）接口级复验：未配 ACK 的语义、三处投影同源、ack_msg_id 两形态、回归。
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

await login();

function pick(snap, id) {
    const sw = (snap.body.switches || {})[id] || {};
    const cu = (snap.body.customs || {})[id] || {};
    const st = (snap.body.status || {})[id] || {};
    return {
        switchView: {state: sw.state, online: sw.online, last_report: sw.last_readback, error: sw.error},
        custom: {online: cu.online, last_report: cu.last_report, last_error: cu.last_error},
        status: {state: st.state, online: st.online, last_report: st.last_report, error: st.error}
    };
}

async function waitValues(id, predicate, timeoutMs = 15000) {
    const started = Date.now();
    let values = {};
    while (Date.now() - started < timeoutMs) {
        const snap = await snapshot();
        values = ((snap.body.customs || {})[id] || {}).values || {};
        if (predicate(values)) return {values, waited: Date.now() - started};
        await delay(600);
    }
    return {values, waited: Date.now() - started};
}

section('1 未配 ACK 的自定义设备：route → 202 + ack:false + warning:unverified');
const routeStart = Date.now();
const routed = await command('ant-70', {command: 'route', device_id: 'ant-70'}, 'S5');
const routeElapsed = Date.now() - routeStart;
console.log('route http', routed.status, 'elapsed_ms', routeElapsed, JSON.stringify(routed.body));
let snap = await snapshot();
let view = snap.body.switches['sw-noack'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded,
    online: view.online, configured: view.configured, protocol: view.protocol}));
console.log('VERDICT 1a route', routed.status === 202 && routed.body.ack === false
    && routed.body.warning === 'unverified' && view.state === 'unverified'
    && view.commanded && view.commanded.in === 'ant1' ? 'PASS'
    : 'FAIL（' + JSON.stringify({body: routed.body, state: view.state, commanded: view.commanded}) + '）');
console.log('VERDICT 1b 未配 ACK 不等待超时', routeElapsed < 1500 ? 'PASS（' + routeElapsed + 'ms）'
    : 'FAIL（' + routeElapsed + 'ms）');

section('1c 未配 ACK 的自定义设备：直连 select');
const selStart = Date.now();
const selected = await command('sw-noack', {command: 'select', port: 'in', outlet: 'ant2'}, 'S5');
const selElapsed = Date.now() - selStart;
console.log('select http', selected.status, 'elapsed_ms', selElapsed, JSON.stringify(selected.body));
snap = await snapshot();
view = snap.body.switches['sw-noack'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded}));
console.log('VERDICT 1c select', selected.status === 202 && selected.body.ack === false
    && selected.body.warning === 'unverified' && view.state === 'unverified'
    && view.commanded && view.commanded.in === 'ant2' ? 'PASS' : 'FAIL');

section('2 三处投影同源（switches / customs / status）');
await delay(5000); // 让轮询跑一两轮
for (const id of ['sw-noack', 'sw-data', 'sw-down']) {
    const snapNow = await snapshot();
    const triple = pick(snapNow, id);
    console.log(id, JSON.stringify(triple));
    const onlineSame = triple.switchView.online === triple.custom.online
        && triple.custom.online === triple.status.online;
    const reportSame = triple.switchView.last_report === triple.custom.last_report
        && triple.custom.last_report === triple.status.last_report;
    const errorSame = (triple.switchView.error || null) === (triple.custom.last_error || null)
        && (triple.custom.last_error || null) === (triple.status.error || null);
    console.log('VERDICT 2 ' + id, onlineSame && reportSame && errorSame ? 'PASS'
        : 'FAIL（online ' + onlineSame + ' / last_report ' + reportSame + ' / error ' + errorSame + '）');
}

section('2b sw-down（broker 不可达）路由失败后三处错误一致');
const downRoute = await command('ant-80', {command: 'route', device_id: 'ant-80'}, 'S6');
console.log('route http', downRoute.status, JSON.stringify(downRoute.body));
await delay(1500);
snap = await snapshot();
const downTriple = pick(snap, 'sw-down');
console.log('sw-down', JSON.stringify(downTriple));
console.log('VERDICT 2b', downRoute.status === 502
    && (downTriple.switchView.error || null) === (downTriple.custom.last_error || null)
    && (downTriple.status.error || null) === (downTriple.custom.last_error || null)
    && downTriple.switchView.online === downTriple.custom.online ? 'PASS' : 'FAIL');
console.log('VERDICT 2c 502 不写 commanded',
    ((snap.body.switches['sw-down'] || {}).commanded === null
        && (snap.body.switches['sw-down'] || {}).state === 'waiting') ? 'PASS' : 'FAIL');

section('3 ack_msg_id：data 形态');
const dataStart = Date.now();
const dataRoute = await command('ant-15', {command: 'route', device_id: 'ant-15'}, 'S2');
console.log('route http', dataRoute.status, 'elapsed_ms', Date.now() - dataStart, JSON.stringify(dataRoute.body));
const dataValues = await waitValues('sw-data', v => v.ports && v.ports.in === 'ant1');
console.log('values', JSON.stringify(dataValues.values));
console.log('VERDICT 3a', dataRoute.status === 202 && dataRoute.body.ack !== false
    && dataValues.values.ports && dataValues.values.ports.in === 'ant1' ? 'PASS' : 'FAIL');

section('3b ack_msg_id：根上形态');
const rootStart = Date.now();
const rootRoute = await command('ant-30', {command: 'route', device_id: 'ant-30'}, 'S3');
console.log('route http', rootRoute.status, 'elapsed_ms', Date.now() - rootStart, JSON.stringify(rootRoute.body));
const rootValues = await waitValues('sw-root', v => v.ports && v.ports.in === 'ant1');
console.log('values', JSON.stringify(rootValues.values));
console.log('VERDICT 3b', rootRoute.status === 202 && rootRoute.body.ack !== false
    && rootValues.values.ports && rootValues.values.ports.in === 'ant1' ? 'PASS' : 'FAIL');
console.log('VERDICT 3c 状态解析 position/switching/out_count',
    rootValues.values.position === 1 && rootValues.values.switching === false
        && rootValues.values.out_count === 5 ? 'PASS' : 'FAIL（' + JSON.stringify(rootValues.values) + '）');

section('4 回归：不回执 202 + unverified + configured/protocol');
const silentStart = Date.now();
const silent = await command('ant-20', {command: 'route', device_id: 'ant-20'}, 'S1');
console.log('route http', silent.status, 'elapsed_ms', Date.now() - silentStart, JSON.stringify(silent.body));
snap = await snapshot();
view = snap.body.switches['sw-ack'];
console.log('VERDICT 4a', silent.status === 202 && silent.body.ack === false
    && silent.body.warning === 'ack-timeout' && view.state === 'unverified'
    && view.commanded && view.commanded.in === 'ant1' ? 'PASS' : 'FAIL');
console.log('VERDICT 4b configured/protocol', view.configured === true && view.protocol === 'mqtt' ? 'PASS' : 'FAIL');

section('4c 保存(201) → route(202)');
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'sw-save2'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'radio-9'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-92'}});
const saved = await saveDevice({
    id: 'sw-save2', name: '保存后即切', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/save2'},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 800}
    }
});
console.log('radio-9', (await saveDevice({id: 'radio-9', name: 'Radio 9', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '9'}, access: {}})).status);
console.log('ant-92', (await saveDevice({id: 'ant-92', name: '92m', type: 'antenna', bands: '30m'})).status);
console.log('links', (await saveLink({a_device: 'radio-9', a_port: 'out', b_device: 'sw-save2', b_port: 'in'})).status,
    (await saveLink({a_device: 'sw-save2', a_port: 'ant1', b_device: 'ant-92', b_port: 'in'})).status);
const savedRoute = await command('ant-92', {command: 'route', device_id: 'ant-92'}, 'S9');
console.log('save http', saved.status, 'created', saved.body.created, 'route', savedRoute.status, JSON.stringify(savedRoute.body));
snap = await snapshot();
view = snap.body.switches['sw-save2'];
console.log('VERDICT 4c', saved.status === 201 && savedRoute.status === 202
    && view.configured === true && view.protocol === 'mqtt' ? 'PASS' : 'FAIL');

section('4d 关闭 ACK 的设备（sw-off）：route 202 且不等超时');
const offStart = Date.now();
const offRoute = await command('ant-91', {command: 'route', device_id: 'ant-91'}, 'S8');
const offElapsed = Date.now() - offStart;
console.log('route http', offRoute.status, 'elapsed_ms', offElapsed, JSON.stringify(offRoute.body));
snap = await snapshot();
view = snap.body.switches['sw-off'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded}));
console.log('VERDICT 4d', offRoute.status === 202 && offElapsed < 3000
    && offRoute.body.ack === false && view.state === 'unverified'
    ? 'PASS（' + offElapsed + 'ms，warning=' + offRoute.body.warning + '）' : 'FAIL');
console.log('NOTE 4d 显式关闭 ACK 的 warning 取值', JSON.stringify(offRoute.body.warning),
    '（本轮 1a 的「未配 ACK」为 unverified；此处为', JSON.stringify(offRoute.body.warning), '）');
