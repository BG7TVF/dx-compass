// 界面级端到端：设备页新建自定义 MQTT 切换器并保存（201），再在 OP 页点天线（202）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
import {login, saveDevice, saveLink, snapshot, api} from './api.mjs';

const log = (...args) => console.log(...args);
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const saves = [];
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch {}
        saves.push({status: res.status(), action: (res.request().postDataJSON() || {}).action,
            ok: body && body.ok, id: body && body.id_map ? body.id_map : (body && body.device && body.device.id)});
    }
});

await page.goto('http://127.0.0.1:57581/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);

log('== 清理上一轮 UI 用例留下的设备 ==');
await login();
for (const id of ['switch-1', 'radio-3', 'ant-40']) {
    const res = await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
    log('delete', id, res.status, res.body && res.body.error);
}

log('== 登录 ==');
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);

log('== 打开设备页 ==');
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devPalette [data-type="switch"]', {timeout: 15000});
await page.dblclick('#devPalette [data-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});

log('== 填写自定义 MQTT 切换器 ==');
await page.fill('#devFormEl input[name="name"]', 'UI 开关');
await page.selectOption('#devFormEl select[name="access_method"]', 'custom');
await page.waitForTimeout(400);
await page.selectOption('#devFormEl [name="custom_protocol"]', 'mqtt');
await page.waitForTimeout(600);
await page.selectOption('#devFormEl [name="custom_preset"]', 'dx-json-switch');
await page.waitForTimeout(600);
await page.fill('#devFormEl [name="custom_conn_host"]', '127.0.0.1');
await page.fill('#devFormEl [name="custom_conn_port"]', '18830');
await page.fill('#devFormEl [name="custom_conn_topic_prefix"]', 'e2e/ui');
const fields = await page.$$eval('#devFormEl [name^="custom_conn_"]', nodes => nodes.map(n => ({name: n.name, value: n.value})));

log('== 保存（预期 201）==');
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2500);
log('saves', JSON.stringify(saves));
log('conn fields', JSON.stringify(fields));

const batch = saves.filter(item => item.action === 'save-batch').pop();
const newId = batch && batch.id ? Object.values(batch.id_map || batch.id)[0] : null;
log('new device id', newId);

log('== 用 API 补电台/天线/连线（界面拖线不在本用例范围）==');
await login();
const radio = await saveDevice({
    id: 'radio-3', name: 'Radio 3', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1'}, access: {}
});
const ant = await saveDevice({id: 'ant-40', name: '40m Dipole', type: 'antenna', bands: '40m'});
log('radio', radio.status, 'ant', ant.status);
for (const link of [
    {a_device: 'radio-3', a_port: 'out', b_device: newId, b_port: 'in'},
    {a_device: newId, a_port: 'ant1', b_device: 'ant-40', b_port: 'in'}
]) {
    const res = await saveLink(link);
    log('link', res.status, JSON.stringify(res.body).slice(0, 120));
}

log('== OP 点天线（预期 202 + 黄色未回执）==');
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForFunction(id => !!document.querySelector(`[data-op-ant-route="${id}"]`), 'ant-40', {timeout: 30000});
const before = await page.evaluate(() => {
    window.__notes = [];
    const host = document.querySelector('#opAntSwitch');
    new MutationObserver(() => {
        const note = host.querySelector('.op-device-result');
        if (!note) return;
        const entry = {text: note.textContent.trim(), cls: note.className, color: getComputedStyle(note).color};
        if (!window.__notes.length || window.__notes[window.__notes.length - 1].text !== entry.text) window.__notes.push(entry);
    }).observe(host, {subtree: true, childList: true, characterData: true, attributes: true});
    window.__toasts = [];
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__toasts.push(toast.textContent.trim());
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true});
    return document.querySelector(`[data-op-ant-route="ant-40"]`).className;
});
const routeResponses = [];
page.on('response', async res => {
    if (res.url().includes('/command')) {
        let body = null;
        try { body = await res.json(); } catch {}
        routeResponses.push({status: res.status(), ack: body && body.ack, warning: body && body.warning,
            steps: body && body.steps});
    }
});
await page.click('[data-op-ant-route="ant-40"]');
await page.waitForTimeout(5000);
const result = await page.evaluate(() => ({
    notes: window.__notes,
    toasts: window.__toasts,
    persistentNote: (() => {
        const n = document.querySelector('#opAntSwitchNote');
        return n ? {text: n.textContent.trim(), cls: n.className} : null;
    })(),
    chip: document.querySelector('[data-op-ant-route="ant-40"]') ? document.querySelector('[data-op-ant-route="ant-40"]').className : null
}));
log('chip before', before);
log('route responses', JSON.stringify(routeResponses));
log('op result', JSON.stringify(result));
log('errors', JSON.stringify(errors.slice(0, 6)));
await page.screenshot({path: '/tmp/dx-e2e/ui-save-route.png'});
await browser.close();
