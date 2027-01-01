// PR #14 回归：界面保存新切换器（201）→ OP 点该天线（202 + 黄色未回执）。
// 相比上一轮的 ui-save-route.mjs：加了「点击后必须真的看到 POST /command」的重试，
// 避免快照每 2s 重绘时点空导致假失败（产品行为不变）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
import {login, saveDevice, saveLink, api} from './api.mjs';

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';
const log = (...args) => console.log(...args);

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();
const saves = [];
const commandCalls = [];
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 120)); });
page.on('request', req => {
    if (req.url().includes('/command') && req.method() === 'POST') {
        commandCalls.push({url: req.url(), body: (req.postData() || '').slice(0, 120), status: null});
    }
});
page.on('response', async res => {
    if (res.url().endsWith('/api/devices') && res.request().method() === 'POST') {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        saves.push({status: res.status(), action: (JSON.parse(res.request().postData() || 'null') || {}).action,
            id: body && body.id_map ? body.id_map : (body && body.device && body.device.id)});
    }
    if (res.url().includes('/command')) {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        const call = commandCalls[commandCalls.length - 1];
        if (call) { call.status = res.status(); call.ack = body && body.ack; call.warning = body && body.warning; }
    }
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);

log('== 清理上一轮留下的设备 ==');
await login();
for (const id of ['switch-1', 'radio-3', 'ant-40']) {
    const res = await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
    log('delete', id, res.status);
}

log('== 界面登录 + 设备页新建自定义 MQTT 切换器 ==');
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devPalette [data-type="switch"]', {timeout: 15000});
await page.dblclick('#devPalette [data-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});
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
await page.click('#devFormEl button[type="submit"]');
await page.waitForTimeout(2500);
log('saves', JSON.stringify(saves));
const batch = saves.filter(item => item.action === 'save-batch').pop();
const newId = batch && batch.id ? Object.values(batch.id)[0] : null;
log('VERDICT 界面保存 201', batch && batch.status === 201 ? 'PASS' : 'FAIL', 'newId=' + newId);

log('== 用 API 补电台/天线/连线（界面拖线不在本用例范围）==');
await login();
log('radio', (await saveDevice({
    id: 'radio-3', name: 'Radio 3', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1'}, access: {}
})).status,
    'ant', (await saveDevice({id: 'ant-40', name: '40m Dipole', type: 'antenna', bands: '40m'})).status);
for (const link of [
    {a_device: 'radio-3', a_port: 'out', b_device: newId, b_port: 'in'},
    {a_device: newId, a_port: 'ant1', b_device: 'ant-40', b_port: 'in'}
]) {
    log('link', (await saveLink(link)).status);
}

log('== OP 页点天线（预期 202 + 黄色未回执）==');
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route="ant-40"]', {timeout: 30000});
const chipBefore = await page.$eval('[data-op-ant-route="ant-40"]', el => el.className);
await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__toasts.push(toast.textContent.trim());
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true});
});
for (let attempt = 1; attempt <= 3 && !commandCalls.length; attempt++) {
    await page.click('[data-op-ant-route="ant-40"]');
    await page.waitForTimeout(2500);
    log('attempt', attempt, 'command calls', commandCalls.length);
}
// 界面新建的预设切换器带默认 ack 15s：要等满一次 ACK 超时才拿到 202。
for (let waited = 0; waited < 20000 && commandCalls[0] && commandCalls[0].status === null; waited += 500) {
    await page.waitForTimeout(500);
}
await page.waitForTimeout(3000);
const result = await page.evaluate(() => {
    const note = document.getElementById('opAntSwitchNote');
    return {
        note: note ? {text: note.textContent.trim(), cls: note.className, color: getComputedStyle(note).color} : null,
        inner: (document.querySelector('#opAntSwitch .op-device-result') || {}).textContent,
        chip: (document.querySelector('[data-op-ant-route="ant-40"]') || {}).className,
        toasts: window.__toasts
    };
});
log('command calls', JSON.stringify(commandCalls));
log('chip before', chipBefore, 'after', result.chip);
log('note', JSON.stringify(result.note));
log('toasts', JSON.stringify(result.toasts));
log('errors', JSON.stringify(errors.slice(0, 5)));
const call = commandCalls[0] || {};
log('VERDICT route 202', call.status === 202 ? 'PASS' : 'FAIL (' + call.status + ')');
log('VERDICT 未回执 ack:false', call.ack === false && call.warning === 'ack-timeout' ? 'PASS' : 'FAIL');
log('VERDICT 黄色常驻提示', result.note && result.note.text === '已发送，设备未回执'
    && result.note.color === 'rgb(241, 196, 15)' ? 'PASS' : 'FAIL');
log('VERDICT 不弹红字', result.toasts.length === 0 ? 'PASS' : 'FAIL');
log('VERDICT 天线 chip 未回滚', chipBefore === result.chip ? 'PASS' : 'FAIL');

await page.screenshot({path: '/tmp/dx-e2e/pr14-ui-save-route.png'});
await browser.close();
