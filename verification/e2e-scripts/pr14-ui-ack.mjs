// PR #14 ISSUE-1 界面级复验：设备页打开一台「已显式关闭 ACK」的预设切换器，
// 什么都不改直接保存，看库里的 ack 是否又被预设填回 15000ms。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
const sqlite3 = require('sqlite3');
import {login, saveDevice, api} from './api.mjs';

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const ID = process.env.DX_E2E_ID || 'sw-pr14';
const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';

function dbAck() {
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
                    ack: parsed.ack
                });
            });
        });
    });
}

await login();
console.log('== 前置：把该切换器设为「已显式关闭 ACK」 ==');
const closed = await saveDevice({
    id: ID, name: 'PR14 预设切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '5'},
    access: {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: 'e2e/pr14'},
        ack: null
    }
});
console.log('close http', closed.status, 'db', JSON.stringify(await dbAck()));

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const saves = [];
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('request', req => {
    if (req.url().endsWith('/api/devices') && req.method() === 'POST') {
        let body = null;
        try { body = JSON.parse(req.postData() || 'null'); } catch { body = null; }
        const access = body && body.device && body.device.access;
        saves.push({action: body && body.action,
            accessHasAck: !!(access && Object.prototype.hasOwnProperty.call(access, 'ack')),
            accessAck: access && access.ack});
    }
});
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        const last = saves[saves.length - 1];
        if (last) { last.status = res.status(); last.error = body && body.error; last.detail = body && body.detail; }
        if (body && body.id_map) console.log('id_map', JSON.stringify(body.id_map));
        if (res.status() >= 400) console.log('save error body', JSON.stringify(body).slice(0, 400));
    }
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);

console.log('== 打开设备页并选中该切换器 ==');
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector(`#devNodes [data-node-key="${ID}"]`, {timeout: 30000});
await page.click(`#devNodes [data-node-key="${ID}"]`);
await page.waitForSelector(`#devFormEl[data-dev-id="${ID}"]`, {timeout: 15000});
const presetValue = await page.$eval('#devFormEl [name="custom_preset"]', el => el.value).catch(() => null);
const ackControls = await page.$$eval('#devFormEl [name*="ack"]', nodes => nodes.map(n => n.name));
console.log('预设选择框', presetValue, '页面上的 ack 控件', JSON.stringify(ackControls));

console.log('== 不做任何修改，直接保存（预期 200/201） ==');
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2500);
console.log('save requests', JSON.stringify(saves));
console.log('errors', JSON.stringify(errors.slice(0, 5)));
console.log('保存后 db', JSON.stringify(await dbAck()));

const after = await dbAck();
const saveStatus = (saves[saves.length - 1] || {}).status;
if (saveStatus === 400) {
    console.log('VERDICT 界面再保存后仍关闭 BLOCKED（界面保存被 400 '
        + (saves[saves.length - 1].error || '') + ' 拦住，ACK 语义无法从界面复验；接口路径见 pr14-issue1 的 I1-c/I1-d）');
} else {
    console.log('VERDICT 界面再保存后仍关闭', after.hasAckKey === false ? 'PASS（仍关闭）'
        : 'FAIL（被预设填回 ' + JSON.stringify(after.ack) + '）');
}

await page.screenshot({path: '/tmp/dx-e2e/pr14-device-save.png'});
await browser.close();
