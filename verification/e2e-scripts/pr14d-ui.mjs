// PR #14（b60de28）界面级复验：
//  A. 未配 ACK 的自定义设备在 OP 点天线 → 常驻黄色「已发送，设备未回执」，不弹红、不回滚
//  B. 自定义接入区 ACK 勾选：取消 → ack:false 持久化；再保存保持；重新勾选恢复
//  C. 删除设备完成提示
//  D. 画布连线：射频口热区、落空提示（拖到空白处）
//  E. 断 broker 文案指向 MQTT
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
const snap0 = await snapshot();
const ackNow = ((snap0.body.devices.find(item => item.id === 'sw-ack') || {}).access || {}).ack;
console.log('前置 sw-ack ack', JSON.stringify(ackNow));
await saveDevice({id: 'ant-del', name: '待删天线', type: 'antenna', bands: '10m'});
console.log('前置 ant-del 已建');

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const errors = [];
const saves = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 120)); });
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        let sent = null;
        try { sent = JSON.parse(res.request().postData() || 'null'); } catch { sent = null; }
        saves.push({
            status: res.status(),
            action: sent && sent.action,
            id: sent && sent.device && sent.device.id,
            accessHasAck: !!(sent && sent.device && sent.device.access
                && Object.prototype.hasOwnProperty.call(sent.device.access, 'ack')),
            ack: sent && sent.device && sent.device.access ? sent.device.access.ack : undefined,
            error: body && body.error
        });
    }
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);

// ---------- A. OP 黄色未回执（未配 ACK 的自定义设备） ----------
console.log('\n== A. OP 点天线（sw-noack，未配 ACK） ==');
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opSeat', {timeout: 30000});
const seatOptions = await page.$$eval('#opSeat option', nodes => nodes.map(n => ({value: n.value, text: n.textContent.trim()})));
console.log('seats', JSON.stringify(seatOptions));
await page.selectOption('#opSeat', {label: seatOptions.find(o => /5/.test(o.text)) ? seatOptions.find(o => /5/.test(o.text)).text : undefined})
    .catch(async () => { await page.selectOption('#opSeat', '5'); });
await page.waitForTimeout(1500);
await page.waitForSelector('[data-op-ant-route="ant-70"]', {timeout: 30000});
const chipBefore = await page.$eval('[data-op-ant-route="ant-70"]', el => el.className);
await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__toasts.push(toast.textContent.trim());
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true});
});
const commands = [];
page.on('response', async res => {
    if (res.url().includes('/command')) {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        commands.push({status: res.status(), ack: body && body.ack, warning: body && body.warning});
    }
});
await page.click('[data-op-ant-route="ant-70"]');
await page.waitForTimeout(3000);
const opState = await page.evaluate(() => {
    const note = document.getElementById('opAntSwitchNote');
    const chip = document.querySelector('[data-op-ant-route="ant-70"]');
    return {
        note: note ? {text: note.textContent.trim(), color: getComputedStyle(note).color} : null,
        chip: chip ? chip.className : null,
        toasts: window.__toasts
    };
});
console.log('commands', JSON.stringify(commands));
console.log('note', JSON.stringify(opState.note), 'chip', opState.chip, 'toasts', JSON.stringify(opState.toasts));
console.log('VERDICT A1 常驻黄色未回执', opState.note && opState.note.text === '已发送，设备未回执'
    && opState.note.color === 'rgb(241, 196, 15)' ? 'PASS' : 'FAIL');
console.log('VERDICT A2 不弹红/不回滚', opState.toasts.length === 0 && chipBefore === opState.chip ? 'PASS' : 'FAIL');

// ---------- B. ACK 勾选 ----------
console.log('\n== B. 自定义接入区 ACK 勾选 ==');
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-ack"]', {timeout: 30000});
await page.click('#devNodes [data-node-key="sw-ack"]');
await page.waitForSelector('#devFormEl[data-dev-id="sw-ack"]', {timeout: 15000});
const hasBox = await page.$('[name="custom_ack"]');
console.log('勾选框存在', !!hasBox, '初始勾选', hasBox ? await hasBox.isChecked() : null);
console.log('VERDICT B1 有 ACK 勾选框且默认勾选', hasBox && await hasBox.isChecked() ? 'PASS' : 'FAIL');

const before1 = saves.length;
await page.click('[name="custom_ack"]');            // 取消勾选
console.log('取消后勾选态', await page.isChecked('[name="custom_ack"]'));
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2200);
console.log('save', JSON.stringify(saves.slice(before1)));
console.log('db', JSON.stringify(await dbAck('sw-ack')));
console.log('VERDICT B2 取消勾选 → ack:false 持久化',
    (await dbAck('sw-ack')).ack === false && saves[before1] && saves[before1].ack === false ? 'PASS'
        : 'FAIL');

const before2 = saves.length;
await page.click('#devFormEl button[type="submit"]'); // 不改，再存一次
await page.waitForTimeout(2200);
console.log('db after re-save', JSON.stringify(await dbAck('sw-ack')));
console.log('VERDICT B3 再保存仍关闭', (await dbAck('sw-ack')).ack === false ? 'PASS' : 'FAIL');

const before3 = saves.length;
await page.click('[name="custom_ack"]');            // 重新勾选
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2200);
const restored = await dbAck('sw-ack');
console.log('save', JSON.stringify(saves.slice(before3)), 'db', JSON.stringify(restored));
console.log('VERDICT B4 重新勾选可恢复', restored.ack && typeof restored.ack === 'object'
    && restored.ack.topic === 'heartbeat' ? 'PASS（timeout_ms=' + restored.ack.timeout_ms + '）' : 'FAIL');

// ---------- D. 画布连线：热区与落空提示 ----------
console.log('\n== D. 画布连线热区与落空提示 ==');
const hot = await page.evaluate(() => {
    const port = document.querySelector('.dev-rf-port');
    if (!port) return null;
    const rect = port.getBoundingClientRect();
    const after = getComputedStyle(port, '::after');
    return {box: {w: Math.round(rect.width), h: Math.round(rect.height)}, inset: after.inset || after.top,
        afterW: after.width, afterH: after.height, cursor: getComputedStyle(port).cursor};
});
console.log('rf port', JSON.stringify(hot));
console.log('VERDICT D1 热区扩大（::after 外扩）', hot && parseFloat(hot.afterW) > hot.box.w ? 'PASS' : 'FAIL');

const portBox = await page.evaluate(() => {
    const ports = [...document.querySelectorAll('.dev-rf-port')];
    for (const el of ports) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.y > 120 && rect.y < window.innerHeight - 160
            && rect.x > 40 && rect.x < window.innerWidth - 260) {
            return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
                device: el.dataset.rfDevice, port: el.dataset.rfPort,
                host: el.closest('[data-node-key]').dataset.nodeKey};
        }
    }
    return null;
});
console.log('drag from', JSON.stringify(portBox));
if (portBox) {
    await page.evaluate(() => { const toast = document.getElementById('toast'); if (toast) { toast.textContent = ''; toast.classList.remove('show'); } });
    await page.mouse.move(portBox.x, portBox.y);
    await page.mouse.down();
    await page.mouse.move(portBox.x + 60, portBox.y - 40, {steps: 8});
    await page.mouse.move(portBox.x + 90, portBox.y - 60, {steps: 4});
    await page.mouse.up();
    await page.waitForTimeout(600);
}
const dropToast = await page.evaluate(() => {
    const toast = document.getElementById('toast');
    return {text: toast ? toast.textContent.trim() : '', shown: toast ? toast.classList.contains('show') : false};
});
console.log('drop toast', JSON.stringify(dropToast));
console.log('VERDICT D2 落空提示', dropToast.shown && dropToast.text.includes('方形射频口') ? 'PASS' : 'FAIL');

// D3：自连（同一端口松开）也要提示
if (portBox) {
    await page.evaluate(() => { const toast = document.getElementById('toast'); if (toast) { toast.textContent = ''; toast.classList.remove('show'); } });
    await page.mouse.move(portBox.x, portBox.y);
    await page.mouse.down();
    await page.mouse.move(portBox.x + 2, portBox.y + 2, {steps: 4});
    await page.mouse.move(portBox.x, portBox.y, {steps: 2});
    await page.mouse.up();
    await page.waitForTimeout(500);
}
const selfToast = await page.evaluate(() => {
    const toast = document.getElementById('toast');
    return {text: toast ? toast.textContent.trim() : '', shown: toast ? toast.classList.contains('show') : false};
});
console.log('self-drop toast', JSON.stringify(selfToast));
console.log('VERDICT D3 自连提示', selfToast.shown && selfToast.text.includes('方形射频口') ? 'PASS' : 'FAIL');

// ---------- C. 删除设备提示 ----------
console.log('\n== C. 删除设备完成提示 ==');
await page.waitForSelector('#devNodes [data-node-key="ant-del"]', {timeout: 15000});
await page.click('#devNodes [data-node-key="ant-del"]');
await page.waitForSelector('#devFormEl[data-dev-id="ant-del"]', {timeout: 15000});
await page.evaluate(() => { const toast = document.getElementById('toast'); if (toast) { toast.textContent = ''; toast.classList.remove('show'); } });
await page.click('#devDelete');
await page.waitForTimeout(400);
if (await page.$('#modalOk')) {
    const visible = await page.evaluate(() => !document.getElementById('modalOverlay').classList.contains('hidden'));
    if (visible) await page.click('#modalOk');
}
await page.waitForTimeout(1200);
const deleteToast = await page.evaluate(() => {
    const toast = document.getElementById('toast');
    return {text: toast ? toast.textContent.trim() : '', shown: toast ? toast.classList.contains('show') : false};
});
console.log('delete toast', JSON.stringify(deleteToast));
const stillThere = await page.$('#devNodes [data-node-key="ant-del"]');
console.log('VERDICT C 删除完成提示', deleteToast.shown && deleteToast.text.includes('设备已删除') && !stillThere ? 'PASS' : 'FAIL');

// ---------- E. 断 broker 文案 ----------
console.log('\n== E. 断 broker 文案指向 MQTT ==');
const i18nText = await page.evaluate(async () => {
    const res = await fetch('/js/i18n.js');
    return res.text();
});
const match = i18nText.match(/'dev\.error\.transport-connect':\s*'([^']*)'/);
console.log('transport-connect 文案', match && match[1]);
console.log('VERDICT E 文案含 MQTT', match && /MQTT/.test(match[1]) ? 'PASS' : 'FAIL');

console.log('\nerrors', JSON.stringify(errors.slice(0, 6)));
await page.screenshot({path: '/tmp/dx-e2e/pr14d-ui.png'});
await browser.close();
