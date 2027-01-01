// PR #14（3a45a3e）ISSUE-6 + ISSUE-1b 界面级：
//  在设备页打开「已存在的预设切换器」，什么都不改直接保存，必须 200（不再 400 invalid-command-param），
//  并且保存后 ACK 仍保持原样（关闭的还是关闭、1500ms 的还是 1500ms）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
const sqlite3 = require('sqlite3');
import {login, saveDevice, snapshot} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';

function dbAck(id) {
    return new Promise(resolve => {
        const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY, error => {
            if (error) return resolve({error: String(error.message || error)});
            db.get('select access_json from devices where id = ?', [id], (err, row) => {
                db.close();
                if (err) return resolve({error: String(err.message || err)});
                if (!row) return resolve({error: 'not-found'});
                const parsed = JSON.parse(row.access_json);
                resolve({hasAckKey: Object.prototype.hasOwnProperty.call(parsed, 'ack'), ack: parsed.ack});
            });
        });
    });
}

await login();

console.log('== 前置：确保 sw-pr14b 是「已关闭 ACK」的预设切换器 ==');
const snap = await snapshot();
const access = (snap.body.devices.find(item => item.id === 'sw-pr14b') || {}).access;
const closed = await saveDevice({
    id: 'sw-pr14b', name: 'PR14B 预设切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: access && access.connection ? access.connection
            : {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/pr14b'},
        fields: access && access.fields, commands: access && access.commands,
        ack: null
    }
});
console.log('close http', closed.status, 'db', JSON.stringify(await dbAck('sw-pr14b')));
console.log('sw-ack 前置', JSON.stringify(await dbAck('sw-ack')));

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const saves = [];
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 120)); });
page.on('request', req => {
    if (req.url().endsWith('/api/devices') && req.method() === 'POST') {
        let body = null;
        try { body = JSON.parse(req.postData() || 'null'); } catch { body = null; }
        const device = body && body.device;
        const command = device && device.access && (device.access.commands || [])[0];
        const binding = command && (command.bindings || [])[0];
        saves.push({
            action: body && body.action,
            id: device && device.id,
            accessHasAck: !!(device && device.access && Object.prototype.hasOwnProperty.call(device.access, 'ack')),
            commandPreset: command ? command.preset : undefined,
            clamp: binding && binding.transform ? binding.transform.clamp : null
        });
    }
});
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        const last = saves[saves.length - 1];
        if (last) { last.status = res.status(); last.error = body && body.error; }
        if (res.status() >= 400) console.log('save error body', JSON.stringify(body).slice(0, 300));
    }
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnDevView');

for (const id of ['sw-pr14b', 'sw-ack']) {
    console.log('\n== 打开设备 ' + id + '，不做任何修改直接保存 ==');
    await page.waitForSelector(`#devNodes [data-node-key="${id}"]`, {timeout: 30000});
    await page.click(`#devNodes [data-node-key="${id}"]`);
    await page.waitForSelector(`#devFormEl[data-dev-id="${id}"]`, {timeout: 15000});
    const hidden = await page.evaluate(() => ({
        transforms: !!document.querySelector('#devFormEl [name="cmd_transforms"]'),
        preset: !!document.querySelector('#devFormEl [name="cmd_preset"]'),
        presetValue: (document.querySelector('#devFormEl [name="custom_preset"]') || {}).value || null
    }));
    console.log('隐藏字段', JSON.stringify(hidden));
    const before = saves.length;
    await page.click('#devFormEl button[type="submit"]');
    await page.waitForTimeout(2500);
    console.log('save requests', JSON.stringify(saves.slice(before)));
    console.log('db after', JSON.stringify(await dbAck(id)));
}

console.log('\nerrors', JSON.stringify(errors.slice(0, 5)));
const savesById = {};
for (const item of saves) if (item.action === 'save' && item.id) savesById[item.id] = item;
console.log('VERDICT ISSUE-6 预设切换器保存不再 400',
    savesById['sw-pr14b'] && savesById['sw-pr14b'].status === 200 ? 'PASS' : 'FAIL (' + JSON.stringify(savesById['sw-pr14b']) + ')');
console.log('VERDICT 回传 transform.clamp 与 preset 标记',
    savesById['sw-pr14b'] && savesById['sw-pr14b'].clamp && savesById['sw-pr14b'].commandPreset
        ? 'PASS（clamp=' + JSON.stringify(savesById['sw-pr14b'].clamp) + '）' : 'FAIL');
console.log('VERDICT 界面保存后 ACK 仍关闭',
    (await dbAck('sw-pr14b')).ack === false ? 'PASS' : 'FAIL (' + JSON.stringify(await dbAck('sw-pr14b')) + ')');
console.log('VERDICT 界面保存后 1500ms 的 ACK 未被改写',
    (await dbAck('sw-ack')).ack && (await dbAck('sw-ack')).ack.timeout_ms === 1500 ? 'PASS'
        : 'FAIL (' + JSON.stringify(await dbAck('sw-ack')) + ')');

await page.screenshot({path: '/tmp/dx-e2e/pr14b-device-save.png'});
await browser.close();
