// PR #14（3a45a3e）ISSUE-1b：显式关闭 ACK 持久化为 ack:false，真实保存（POST /api/devices
// action:save）之后再次普通保存（表单不带 ack）仍保持关闭。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const sqlite3 = require('sqlite3');
import {login, api, saveDevice, snapshot, section, delay} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const ID = 'sw-pr14b';

await login();

function dbAccess() {
    return new Promise(resolve => {
        const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY, error => {
            if (error) return resolve({error: String(error.message || error)});
            db.get('select access_json from devices where id = ?', [ID], (err, row) => {
                db.close();
                if (err) return resolve({error: String(err.message || err)});
                if (!row) return resolve({error: 'not-found'});
                const parsed = JSON.parse(row.access_json);
                resolve({
                    hasAckKey: Object.prototype.hasOwnProperty.call(parsed, 'ack'),
                    ack: parsed.ack,
                    ackType: typeof parsed.ack
                });
            });
        });
    });
}

async function state() {
    const snap = await snapshot();
    const device = (snap.body.devices || []).find(item => item.id === ID);
    const db = await dbAccess();
    return {snapshotAck: device && device.access ? device.access.ack : 'missing', db};
}

const CONNECTION = {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/pr14b'};
// 设备页 customAccessValues() 的真实形状：protocol/preset/connection/fields/commands，没有 ack
function form(extra, from) {
    return {
        id: ID, name: 'PR14B 预设切换器', type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'},
        access: Object.assign({
            protocol: 'mqtt', preset: 'dx-json-switch',
            connection: (from && from.connection) || CONNECTION,
            fields: from ? from.fields : undefined,
            commands: from ? from.commands : undefined
        }, extra || {})
    };
}

section('I1b-0 清理上一轮遗留');
console.log('delete', (await api('/api/devices', {method: 'POST', body: {action: 'delete', id: ID}})).status);

section('I1b-a 首次创建（带 ack:null = 现场关闭 ACK）');
const created = await saveDevice(form({ack: null}));
console.log('create http', created.status, 'created', created.body.created,
    'resp ack', JSON.stringify(created.body.device && created.body.device.access && created.body.device.access.ack));
const afterCreate = await state();
console.log('db', JSON.stringify(afterCreate.db));
console.log('VERDICT 关闭状态落库为 false',
    afterCreate.db.ack === false && afterCreate.db.ackType === 'boolean' ? 'PASS'
        : 'FAIL (' + JSON.stringify(afterCreate.db) + ')');

section('I1b-b 第二次：普通保存（表单不带 ack）→ 必须仍关闭');
const snap1 = await snapshot();
const current = (snap1.body.devices.find(item => item.id === ID) || {}).access;
const second = await saveDevice(form({}, current));
console.log('save http', second.status, 'resp ack',
    JSON.stringify(second.body.device && second.body.device.access && second.body.device.access.ack));
const afterSecond = await state();
console.log('db', JSON.stringify(afterSecond.db));
console.log('VERDICT I1b-b', afterSecond.db.ack === false ? 'PASS（仍关闭）'
    : 'FAIL（被填回 ' + JSON.stringify(afterSecond.db.ack) + '）');

section('I1b-c 第三次、第四次：连续普通保存 → 仍关闭');
for (const round of [3, 4]) {
    const snapN = await snapshot();
    const accessN = (snapN.body.devices.find(item => item.id === ID) || {}).access;
    const saved = await saveDevice(form({}, accessN));
    const afterN = await state();
    console.log('round', round, 'http', saved.status, 'ack', JSON.stringify(afterN.db.ack),
        afterN.db.ack === false ? 'PASS' : 'FAIL');
    await delay(200);
}

section('I1b-d 重新显式开启（ack:{...}）→ 再关闭 → 再普通保存');
const snap2 = await snapshot();
const access2 = (snap2.body.devices.find(item => item.id === ID) || {}).access;
const on = await saveDevice(form({ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}}, access2));
console.log('re-enable', on.status, JSON.stringify((await state()).db.ack));
const snap3 = await snapshot();
const access3 = (snap3.body.devices.find(item => item.id === ID) || {}).access;
const off = await saveDevice(form({ack: null}, access3));
console.log('re-disable', off.status, JSON.stringify((await state()).db.ack));
const snap4 = await snapshot();
const access4 = (snap4.body.devices.find(item => item.id === ID) || {}).access;
const plain = await saveDevice(form({}, access4));
const finalState = await state();
console.log('plain save after disable', plain.status, JSON.stringify(finalState.db.ack));
console.log('VERDICT I1b-d', finalState.db.ack === false ? 'PASS' : 'FAIL');
