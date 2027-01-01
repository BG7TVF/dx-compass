// 981e7b7 界面复验：ACK 勾选框走 ack_off 恢复原 1500ms（不是预设默认 15000ms）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
const sqlite3 = require('sqlite3');

const DB = process.env.DX_E2E_DB || '/tmp/dx-e2e/app/dxcompass';
const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';

function dbAck(id) {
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

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const saves = [];
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let sent = null;
        try { sent = JSON.parse(res.request().postData() || 'null'); } catch { sent = null; }
        saves.push({status: res.status(), action: sent && sent.action,
            ack: sent && sent.device && sent.device.access ? sent.device.access.ack : undefined,
            ackOff: sent && sent.device && sent.device.access ? sent.device.access.ack_off : undefined});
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
await page.waitForSelector('#devNodes [data-node-key="sw-ack"]', {timeout: 30000});
await page.click('#devNodes [data-node-key="sw-ack"]');
await page.waitForSelector('#devFormEl[data-dev-id="sw-ack"]', {timeout: 15000});

console.log('\n== 初始状态 ==');
console.log('db', JSON.stringify(await dbAck('sw-ack')));
const initial = await page.evaluate(() => ({
    checked: document.querySelector('[name="custom_ack"]').checked,
    spec: document.querySelector('[name="custom_ack_json"]').value
}));
console.log('勾选', initial.checked, '隐藏 spec', initial.spec);
console.log('VERDICT U1', initial.checked && initial.spec.includes('1500') ? 'PASS' : 'FAIL');

console.log('\n== 取消勾选 → 保存 ==');
const before1 = saves.length;
await page.click('[name="custom_ack"]');
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2200);
const dbOff = await dbAck('sw-ack');
console.log('save', JSON.stringify(saves.slice(before1)));
console.log('db', JSON.stringify({ack: dbOff.ack, ack_off: dbOff.ack_off}));
console.log('VERDICT U2', saves[before1] && saves[before1].status === 200 && dbOff.ack === false
    && dbOff.ack_off && dbOff.ack_off.timeout_ms === 1500 ? 'PASS' : 'FAIL');

console.log('\n== 重新打开设备（关闭态）→ 隐藏 spec 仍带 1500 ==');
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForTimeout(800);
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-ack"]', {timeout: 15000});
await page.click('#devNodes [data-node-key="sw-ack"]');
await page.waitForSelector('#devFormEl[data-dev-id="sw-ack"]', {timeout: 15000});
const offState = await page.evaluate(() => ({
    checked: document.querySelector('[name="custom_ack"]').checked,
    spec: document.querySelector('[name="custom_ack_json"]').value
}));
console.log('勾选', offState.checked, '隐藏 spec', offState.spec);
console.log('VERDICT U3 关闭态未勾选且 spec 回填', !offState.checked && offState.spec.includes('1500') ? 'PASS' : 'FAIL');

console.log('\n== 重新勾选 → 保存 ==');
const before2 = saves.length;
await page.click('[name="custom_ack"]');
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2200);
const dbOn = await dbAck('sw-ack');
console.log('save', JSON.stringify(saves.slice(before2)));
console.log('db', JSON.stringify({ack: dbOn.ack}));
console.log('VERDICT U4 恢复 1500ms', saves[before2] && saves[before2].status === 200
    && dbOn.ack && dbOn.ack.timeout_ms === 1500 ? 'PASS' : 'FAIL');

await page.screenshot({path: '/tmp/dx-e2e/pr14e-ui.png'});
await browser.close();
