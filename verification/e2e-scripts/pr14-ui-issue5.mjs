// PR #14（3a45a3e）ISSUE-5 界面级：
//  1) 预设默认 ack 15s 的静默设备：点天线后浏览器应拿到 202（客户端 25s > 服务端 15s），
//     不再 ERR_ABORTED，提示为黄色「已发送，设备未回执」。
//  2) 兜底路径：把该设备 ack 超时调到 60s（> 客户端 25s），让浏览器真的中止，
//     界面也必须显示黄色未回执，而不是红色「指令发送失败」。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');
import {login, saveDevice, snapshot} from './api.mjs';

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';

await login();

async function slowAccess(timeoutMs) {
    const snap = await snapshot();
    const access = (snap.body.devices.find(item => item.id === 'sw-slow') || {}).access;
    const res = await saveDevice({
        id: 'sw-slow', name: 'sw-slow', type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'},
        access: {
            protocol: 'mqtt', preset: 'dx-json-switch',
            connection: access.connection,
            ack: timeoutMs === null ? null : {topic: 'heartbeat', match: 'msg_id', timeout_ms: timeoutMs}
        }
    });
    return {status: res.status, ack: res.body.device.access.ack};
}

console.log('前置：sw-slow ack ->', JSON.stringify(await slowAccess(15000)));

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1440, height: 900}})).newPage();
const commands = [];
const failures = [];
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 120)); });
page.on('request', req => {
    if (req.url().includes('/command')) {
        commands.push({url: req.url(), at: Date.now(), status: null});
    }
});
page.on('response', async res => {
    if (res.url().includes('/command')) {
        let body = null;
        try { body = await res.json(); } catch { /* ignore */ }
        const call = commands[commands.length - 1];
        if (call) { call.status = res.status(); call.ack = body && body.ack; call.warning = body && body.warning; }
    }
});
page.on('requestfailed', req => {
    if (req.url().includes('/command')) {
        failures.push({url: req.url(), error: req.failure() && req.failure().errorText});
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
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route="ant-60"]', {timeout: 30000});
console.log('chips', JSON.stringify(await page.$$eval('[data-op-ant-route]', nodes => nodes.map(n => n.dataset.opAntRoute))));

await page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__toasts.push(toast.textContent.trim());
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true});
});

function noteOf() {
    return page.evaluate(() => {
        const note = document.getElementById('opAntSwitchNote');
        const chip = document.querySelector('[data-op-ant-route="ant-60"]');
        return {
            note: note ? {text: note.textContent.trim(), cls: note.className, color: getComputedStyle(note).color} : null,
            chip: chip ? chip.className : null
        };
    });
}

async function clickAndWait(label, maxWaitMs) {
    console.log('\n== ' + label + ' ==');
    const before = commands.length;
    const started = Date.now();
    await page.click('[data-op-ant-route="ant-60"]');
    while (Date.now() - started < maxWaitMs && commands.length === before) {
        await page.waitForTimeout(200);
    }
    // 等到响应或失败落定（浏览器超时是 25s）。
    while (Date.now() - started < maxWaitMs) {
        const call = commands[commands.length - 1];
        const failed = failures.length && failures[failures.length - 1].at > started;
        if ((call && call.status !== null) || failed) break;
        await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1500);
    const state = await noteOf();
    const toastList = await page.evaluate(() => window.__toasts);
    const call = commands[commands.length - 1] || {};
    console.log('elapsed_ms', Date.now() - started);
    console.log('command', JSON.stringify({status: call.status, ack: call.ack, warning: call.warning}));
    console.log('requestfailed', JSON.stringify(failures));
    console.log('note', JSON.stringify(state.note));
    console.log('toasts', JSON.stringify(toastList));
    return {call, state, toastList, elapsed: Date.now() - started};
}

const first = await clickAndWait('S1 预设默认 ack 15s（客户端 25s 应有富余）', 22000);
console.log('VERDICT S1 未被浏览器中止', first.call.status === 202 && failures.length === 0
    ? 'PASS（202，无 ERR_ABORTED）' : 'FAIL（' + JSON.stringify({call: first.call, failures}) + '）');
console.log('VERDICT S1 黄色未回执提示', first.state.note && first.state.note.text === '已发送，设备未回执'
    && first.state.note.color === 'rgb(241, 196, 15)' ? 'PASS' : 'FAIL（' + JSON.stringify(first.state.note) + '）');
console.log('VERDICT S1 不弹红字', first.toastList.length === 0 ? 'PASS' : 'FAIL（' + JSON.stringify(first.toastList) + '）');

console.log('\n前置：把 sw-slow 的 ack 超时调到 60s（大于客户端 25s，制造真实中止）');
console.log(JSON.stringify(await slowAccess(60000)));
await page.waitForTimeout(2500);
const second = await clickAndWait('S2 客户端 25s 中止 → 必须显示黄色未回执', 32000);
const aborted = failures.some(item => item.error && item.error.includes('ABORTED'));
console.log('VERDICT S2 确实被浏览器中止', aborted ? 'PASS（net::ERR_ABORTED）' : 'FAIL（未观察到中止）');
console.log('VERDICT S2 中止后显示黄色未回执', second.state.note && second.state.note.text === '已发送，设备未回执'
    && second.state.note.color === 'rgb(241, 196, 15)' ? 'PASS' : 'FAIL（' + JSON.stringify(second.state.note) + '）');
console.log('VERDICT S2 中止不弹红字', second.toastList.length === 0 ? 'PASS' : 'FAIL（' + JSON.stringify(second.toastList) + '）');

console.log('\n前置：恢复 sw-slow 的 ack 15s');
console.log(JSON.stringify(await slowAccess(15000)));
console.log('errors', JSON.stringify(errors.slice(0, 6)));
await page.screenshot({path: '/tmp/dx-e2e/pr14c-issue5.png'});
await browser.close();
