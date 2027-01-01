// PR #14 ISSUE-1 复验：预设设备的「显式 ack:null 关闭 ACK」是否真的关闭，且后续保存保持关闭。
// 判定口径：快照 access.ack + 数据库 access_json 原文（两者都要没有 ack）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';

await login();

function dbAccessJson(id) {
    return new Promise(resolve => {
        const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY, error => {
            if (error) return resolve({error: String(error.message || error)});
            db.get('select access_json from devices where id = ?', [id], (err, row) => {
                db.close();
                if (err) return resolve({error: String(err.message || err)});
                if (!row) return resolve({error: 'not-found'});
                let parsed = null;
                try { parsed = JSON.parse(row.access_json); } catch { parsed = {raw: row.access_json}; }
                resolve({access_json: parsed, hasAckKey: Object.prototype.hasOwnProperty.call(parsed, 'ack')});
            });
        });
    });
}

async function accessOf(id) {
    const snap = await snapshot();
    const device = (snap.body.devices || []).find(item => item.id === id);
    const db = await dbAccessJson(id);
    return {
        snapshotAck: device ? device.access && device.access.ack : 'device-missing',
        dbHasAckKey: db.hasAckKey,
        dbAck: db.access_json && db.access_json.ack
    };
}

const CONNECTION = {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/pr14'};

section('I1-0 清理上一轮遗留夹具');
for (const id of ['ant-pr14', 'sw-pr14', 'radio-pr14']) {
    const removed = await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
    console.log('delete', id, removed.status);
}
// 设备页 customAccessValues() 的真实产物形状：protocol/preset/connection/fields/commands，**没有 ack**
function formPayload(extra) {
    return {
        id: 'sw-pr14', name: 'PR14 预设切换器', type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'},
        access: Object.assign({protocol: 'mqtt', preset: 'dx-json-switch', connection: CONNECTION}, extra || {})
    };
}

section('I1-a 预设设备首次创建（不带 ack）→ 套预设默认 15000ms');
const created = await saveDevice(formPayload());
console.log('create http', created.status, 'created', created.body.created);
console.log('access', JSON.stringify(await accessOf('sw-pr14')));

section('I1-b 显式 ack:null → 必须关闭');
const nulled = await saveDevice(formPayload({ack: null}));
console.log('save http', nulled.status, JSON.stringify(nulled.body).slice(0, 200));
console.log('access', JSON.stringify(await accessOf('sw-pr14')));

section('I1-c 关闭后再次普通保存（表单不带 ack）→ 必须仍关闭（本轮重点）');
const again = await saveDevice(formPayload());
console.log('save http', again.status);
const afterAgain = await accessOf('sw-pr14');
console.log('access', JSON.stringify(afterAgain));
console.log('VERDICT I1-c', afterAgain.snapshotAck === undefined && afterAgain.dbHasAckKey === false
    ? 'PASS（仍关闭）' : 'FAIL（ACK 被填回：' + JSON.stringify(afterAgain.dbAck) + '）');

section('I1-d 再保存一次（第三次）→ 仍应关闭');
await delay(300);
const third = await saveDevice(formPayload());
console.log('save http', third.status);
const afterThird = await accessOf('sw-pr14');
console.log('access', JSON.stringify(afterThird));
console.log('VERDICT I1-d', afterThird.snapshotAck === undefined && afterThird.dbHasAckKey === false
    ? 'PASS（仍关闭）' : 'FAIL（ACK 被填回：' + JSON.stringify(afterThird.dbAck) + '）');

section('I1-e 重新显式关闭 ACK 后下发命令：不应再等 15s');
console.log('re-null http', (await saveDevice(formPayload({ack: null}))).status,
    'dbHasAckKey', (await accessOf('sw-pr14')).dbHasAckKey);

console.log('radio-pr14', (await saveDevice({
    id: 'radio-pr14', name: 'Radio PR14', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '5'}, access: {}
})).status);
await saveDevice({id: 'ant-pr14', name: 'PR14 天线', type: 'antenna', bands: '20m'});
console.log('link in', (await saveLink({a_device: 'radio-pr14', a_port: 'out', b_device: 'sw-pr14', b_port: 'in'})).status);
console.log('link ant', (await saveLink({a_device: 'sw-pr14', a_port: 'ant1', b_device: 'ant-pr14', b_port: 'in'})).status);
const started = Date.now();
const routed = await command('ant-pr14', {command: 'route', device_id: 'ant-pr14'}, 'S5');
console.log('route http', routed.status, 'elapsed_ms', Date.now() - started, JSON.stringify(routed.body));
const snap = await snapshot();
const view = snap.body.switches['sw-pr14'];
console.log('switch view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online, configured: view.configured, protocol: view.protocol}));
console.log('VERDICT I1-e', Date.now() - started < 3000 ? 'PASS（未等满 15s）' : 'FAIL（仍在等 ACK 超时）');
