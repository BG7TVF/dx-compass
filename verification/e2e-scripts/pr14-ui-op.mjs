// PR #14 ISSUE-2 复验：OP 点天线（设备不回执）后，黄色「已发送，设备未回执」是否常驻可见、
// 颜色是否为黄，且经过多次快照重绘（loadDevices）后不消失。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');

const BASE = 'http://127.0.0.1:57581/';
const SHOT = '/tmp/dx-e2e/pr14-op-unacked.png';

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({locale: 'zh-CN', viewport: {width: 1440, height: 900}});
const page = await context.newPage();
const errors = [];
const commands = [];
const bad = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });
page.on('response', async res => {
    if (res.status() >= 400) bad.push({status: res.status(), url: res.url()});
    if (res.url().includes('/command')) {
        let body = '';
        try { body = await res.text(); } catch { /* ignore */ }
        commands.push({status: res.status(), body: body.slice(0, 240)});
    }
});

await page.goto(BASE, {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForFunction(() => document.querySelectorAll('[data-op-ant-route]').length > 0,
    {timeout: 30000});

const chipBefore = await page.$$eval('[data-op-ant-route]', nodes => nodes.map(node => ({
    id: node.dataset.opAntRoute, text: node.textContent.trim(), cls: node.className
})));
console.log('chips before', JSON.stringify(chipBefore));

// 记录 #opAntSwitchNote 的每一次变化，以及红字 toast 的出现。
await page.evaluate(() => {
    window.__note = [];
    window.__inner = [];
    window.__toasts = [];
    const sample = () => {
        const note = document.getElementById('opAntSwitchNote');
        const entry = note ? {
            text: note.textContent.trim(), cls: note.className,
            color: getComputedStyle(note).color
        } : {text: '(missing)', cls: '', color: ''};
        const last = window.__note[window.__note.length - 1];
        if (!last || last.text !== entry.text || last.cls !== entry.cls) {
            window.__note.push(Object.assign({at: Date.now()}, entry));
        }
        const inner = document.querySelector('#opAntSwitch .op-device-result');
        const innerText = inner ? inner.textContent.trim() : '(missing)';
        if (!window.__inner.includes(innerText)) window.__inner.push(innerText);
    };
    sample();
    new MutationObserver(sample).observe(document.body, {
        subtree: true, childList: true, characterData: true, attributes: true
    });
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__toasts.push({text: toast.textContent.trim(), cls: toast.className});
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true});
});

const started = Date.now();
await page.click('[data-op-ant-route="ant-20"]');

// 200ms / 1s / 2.5s / 4s / 6s 各采样一次，观察是否被快照重绘清掉。
const samples = [];
for (const wait of [200, 800, 1500, 1500, 2000]) {
    await page.waitForTimeout(wait);
    const now = await page.evaluate(() => {
        const note = document.getElementById('opAntSwitchNote');
        const inner = document.querySelector('#opAntSwitch .op-device-result');
        const chip = document.querySelector('[data-op-ant-route="ant-20"]');
        return {
            note: note ? {text: note.textContent.trim(), cls: note.className, color: getComputedStyle(note).color} : null,
            inner: inner ? inner.textContent.trim() : null,
            chip: chip ? chip.className : null
        };
    });
    samples.push(Object.assign({at_ms: Date.now() - started}, now));
}
console.log('samples', JSON.stringify(samples, null, 1));
console.log('note timeline', JSON.stringify(await page.evaluate(() => window.__note)));
console.log('inner feedback texts', JSON.stringify(await page.evaluate(() => window.__inner)));
console.log('toasts', JSON.stringify(await page.evaluate(() => window.__toasts)));
console.log('commands', JSON.stringify(commands));
console.log('http >=400', JSON.stringify(bad));
console.log('errors', JSON.stringify(errors.slice(0, 6)));

const last = samples[samples.length - 1];
const expected = '已发送，设备未回执';
const yellow = 'rgb(241, 196, 15)';
console.log('VERDICT 常驻可见(6s 后仍有文本)', last.note && last.note.text === expected ? 'PASS' : 'FAIL (' + JSON.stringify(last.note) + ')');
console.log('VERDICT 颜色为黄', last.note && last.note.color === yellow ? 'PASS' : 'FAIL (' + (last.note && last.note.color) + ')');
console.log('VERDICT 类名含 pending', last.note && /op-antswitch-pending/.test(last.note.cls) ? 'PASS' : 'FAIL (' + (last.note && last.note.cls) + ')');
console.log('VERDICT 不弹红字', (await page.evaluate(() => window.__toasts)).length === 0 ? 'PASS' : 'FAIL');
console.log('VERDICT 天线 chip 未回滚',
    chipBefore.find(item => item.id === 'ant-20') && chipBefore.find(item => item.id === 'ant-20').cls === last.chip
        ? 'PASS' : 'FAIL (' + last.chip + ')');

await page.screenshot({path: SHOT, fullPage: false});
await browser.close();
