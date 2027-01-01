// a59991b delta 的 API 侧复验：
//  1) 席位绑定后 ant_switch.reachable 按拓扑出天线、route 不再 rf-graph-missing
//  2) ACK-only（无心跳回读）→ switches.state=acked、status.state=unverified、route 202 不被阻塞
//  3) 70cm 波段保存成功、非法写法仍拒
//  4) 新建 dx-json-switch 预设：ack 落库 + 下发报文带 msg_id
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';
import {sendFreq} from './radioinfo.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const BROKER_LOG = '/tmp/dx-e2e/broker3.log';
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

/* ---------- 夹具：席位 1 的第二条链路（ACK-only 切换器） ---------- */
section('A 夹具：绑定席位 1 的电台 + ACK-only 切换器 + 天线');
for (const id of ['radio-ack', 'sw-ackonly', 'ant-acksum', 'ant-preset', 'sw-preset2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('radio-ack', (await saveDevice({
    id: 'radio-ack', name: 'Radio ACK', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
const ackOnly = await saveDevice({
    id: 'sw-ackonly', name: 'ACK only switch', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18832, topic_prefix: 'e2e/ackonly'},
        // 没有 read 字段：设备永不回读口位，只回 ACK。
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
console.log('sw-ackonly', ackOnly.status, JSON.stringify(ackOnly.body.error || ''));
console.log('link radio-ack:out -> sw-ackonly:in',
    (await saveLink({a_device: 'radio-ack', a_port: 'out', b_device: 'sw-ackonly', b_port: 'in'})).status);
console.log('ant-acksum', (await saveDevice({id: 'ant-acksum', name: 'ACK 天线', type: 'antenna', bands: '20m'})).status);
console.log('link sw-ackonly:ant1 -> ant-acksum:in',
    (await saveLink({a_device: 'sw-ackonly', a_port: 'ant1', b_device: 'ant-acksum', b_port: 'in'})).status);

/* ---------- 1. 可达天线按拓扑出、route 不再 rf-graph-missing ---------- */
section('1 席位 1 的 ant_switch.reachable / route');
await delay(1200);
let snap = await snapshot();
const seatView = ((snap.body.ownership || {}).by_seat || {}).S1 || {};
console.log('S1.source', seatView.source, 'radios', JSON.stringify(seatView.radios));
console.log('S1.ant_switch', JSON.stringify(seatView.ant_switch));
const reachable = (seatView.ant_switch || {}).reachable || [];
verdict('1a ant_switch 有投影且按拓扑出天线', !!seatView.ant_switch
    && reachable.includes('ant-acksum') && reachable.includes('ant-20')
    && reachable.includes('ant-6') && reachable.includes('ant-40x'), {reachable});

const routeTopo = await command('ant-20', {command: 'route', device_id: 'ant-20'}, 'S1');
console.log('route ant-20', routeTopo.status, JSON.stringify(routeTopo.body));
verdict('1b route 不再 rf-graph-missing', routeTopo.status === 202
    && routeTopo.body.error !== 'rf-graph-missing', {status: routeTopo.status, error: routeTopo.body.error || null});

/* ---------- 2. ACK-only：状态口径 + 不阻塞 ---------- */
section('2 ACK-only（无回读）切换器');
const routeAck = await command('ant-acksum', {command: 'route', device_id: 'ant-acksum'}, 'S1');
console.log('route ant-acksum', routeAck.status, JSON.stringify(routeAck.body));
await delay(1500);
snap = await snapshot();
const sw = (snap.body.switches || {})['sw-ackonly'] || {};
const st = (snap.body.status || {})['sw-ackonly'] || {};
console.log('switch view', JSON.stringify({state: sw.state, acked: sw.acked, verified: sw.verified,
    ports: sw.ports, online: sw.online, configured: sw.configured}));
console.log('status view', JSON.stringify({state: st.state, online: st.online, last_report: st.last_report}));
verdict('2a 命令 202 且 ACK 被记录（不阻塞）', routeAck.status === 202 && routeAck.body.ok === true
    && !routeAck.body.error, {status: routeAck.status, error: routeAck.body.error || null});
verdict('2b 投影为已回执·未回读（acked=true、verified=false、ports=null）',
    sw.state === 'acked' && sw.acked === true && sw.verified === false && sw.ports === null,
    {state: sw.state, verified: sw.verified, ports: sw.ports});
verdict('2c 状态文案不再“等待上报”与“在线”并存', st.state === 'unverified' && st.online === true,
    {state: st.state, online: st.online});

/* ---------- 3. 70cm 波段 ---------- */
section('3 70cm 波段保存与非法写法');
const ok70 = await saveDevice({id: 'ant-70cm', name: '70cm vertical', type: 'antenna', bands: '70cm,2m'});
console.log('70cm', ok70.status, JSON.stringify(ok70.body.error || ok70.body.device && ok70.body.device.bands));
const saved70 = await snapshot();
const bands70 = ((saved70.body.devices || []).find(d => d.id === 'ant-70cm') || {}).bands;
verdict('3a 70cm 保存成功', ok70.status === 201 && Array.isArray(bands70)
    && bands70.includes('70cm') && bands70.includes('2m'), {bands: bands70});
const bad1 = await saveDevice({id: 'ant-bad1', name: 'bad', type: 'antenna', bands: '70 centimeters'});
const bad2 = await saveDevice({id: 'ant-bad2', name: 'bad', type: 'antenna', bands: '70c'});
console.log('bad', bad1.status, JSON.stringify(bad1.body.error), bad2.status, JSON.stringify(bad2.body.error));
verdict('3b 非法写法仍拒', bad1.status === 400 && bad1.body.error === 'invalid-band'
    && bad2.status === 400 && bad2.body.error === 'invalid-band', {a: bad1.body.error, b: bad2.body.error});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-70cm'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-bad1'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-bad2'}});

/* ---------- 4. 新建 dx-json-switch 预设：ack 落库 + 报文带 msg_id ---------- */
section('4 dx-json-switch 预设的 ACK 默认与 msg_id');
const presetSave = await saveDevice({
    id: 'sw-preset2', name: 'preset switch', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        // 只填 broker 地址：topic_prefix 交给预设展开成 switch/device/<id>
        connection: {host: '127.0.0.1', port: 18832},
        ack: true
    }
});
console.log('create preset', presetSave.status, JSON.stringify(presetSave.body.error || ''));
const presetAccess = await dbAccess('sw-preset2');
console.log('db access', JSON.stringify({preset: presetAccess.preset, ack: presetAccess.ack,
    fields: (presetAccess.fields || []).length, commands: (presetAccess.commands || []).length}));
verdict('4a 预设保存后 ack 默认写入（heartbeat+msg_id）', presetSave.status === 201
    && presetAccess.ack && presetAccess.ack.match === 'msg_id' && presetAccess.ack.topic === 'heartbeat',
    {ack: presetAccess.ack});

// 预设切换器串到席位 1 已有链路后面（电台只有一个 out 口，一端口只能一条连线）
console.log('link sw-ackonly:ant2 -> sw-preset2:in',
    (await saveLink({a_device: 'sw-ackonly', a_port: 'ant2', b_device: 'sw-preset2', b_port: 'in'})).status);
const presetAntenna = await saveDevice({id: 'ant-preset', name: 'Preset 天线', type: 'antenna', bands: '20m'});
console.log('ant-preset', presetAntenna.status, JSON.stringify(presetAntenna.body.error || ''));
// 电台频率决定 route 的波段校验，先钉到 20m
await sendFreq(14020);
await delay(800);
console.log('link sw-preset2:ant1 -> ant-preset:in',
    (await saveLink({a_device: 'sw-preset2', a_port: 'ant1', b_device: 'ant-preset', b_port: 'in'})).status);
fs.writeFileSync(BROKER_LOG, '');
const routePreset = await command('ant-preset', {command: 'route', device_id: 'ant-preset'}, 'S1');
await delay(1200);
const brokerLines = fs.readFileSync(BROKER_LOG, 'utf8').trim().split('\n').filter(Boolean);
console.log('route ant-preset', routePreset.status, JSON.stringify(routePreset.body));
console.log('broker3 log', JSON.stringify(brokerLines));
const commandLines = brokerLines.filter(line => line.includes('switch/device/sw-preset2/'));
verdict('4b 下发报文带 msg_id', routePreset.status === 202 && commandLines.length > 0
    && commandLines.every(line => /"msg_id":"[^"]+"/.test(line)), {lines: commandLines});

/* ---------- 5. 显式关过的 ACK 保持关闭 ---------- */
section('5 显式关闭 ACK 不被打回默认');
const offSave = await saveDevice({
    id: 'sw-preset2', name: 'preset switch', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18832},
        ack: false
    }
});
const offAccess = await dbAccess('sw-preset2');
console.log('after off', offSave.status, JSON.stringify({ack: offAccess.ack, ack_off: offAccess.ack_off}));
verdict('5a ack:false 落库且原 spec 存 ack_off', (offSave.status === 200 || offSave.status === 201)
    && offAccess.ack === false && offAccess.ack_off && offAccess.ack_off.match === 'msg_id',
    {ack: offAccess.ack, ack_off: offAccess.ack_off});

console.log('\nSUMMARY', JSON.stringify(results.map(item => ({name: item.name, ok: item.ok})), null, 0));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
