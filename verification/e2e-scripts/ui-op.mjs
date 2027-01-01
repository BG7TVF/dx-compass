// 浏览器级验证：OP 页点天线 -> 设备不回执 -> 黄色「已发送，设备未回执」，不弹红、不回滚。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');

const BASE = 'http://127.0.0.1:57581/';
const SHOT = '/tmp/dx-e2e/op-unacked.png';

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({locale: 'zh-CN', viewport: {width: 1440, height: 900}});
const page = await context.newPage();
const errors = [];
const commands = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', msg => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });
page.on('response', async res => {
    if (res.url().includes('/command')) {
        let body = '';
        try { body = await res.text(); } catch {}
        commands.push({status: res.status(), url: res.url(), body: body.slice(0, 300)});
    }
});

await page.goto(BASE, {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForFunction(() => document.querySelectorAll('[data-op-ant-route]').length > 0,
    {timeout: 30000});

// 在点击前装一个 MutationObserver，记录反馈行的每一次变化（快照刷新会很快把它清掉）。
await page.evaluate(() => {
    window.__opNotes = [];
    const host = document.querySelector('#opAntSwitch');
    const record = () => {
        const note = host.querySelector('.op-device-result');
        if (!note) return;
        const entry = {text: note.textContent.trim(), cls: note.className,
            color: getComputedStyle(note).color, at: Date.now()};
        const last = window.__opNotes[window.__opNotes.length - 1];
        if (!last || last.text !== entry.text || last.cls !== entry.cls) window.__opNotes.push(entry);
    };
    new MutationObserver(record).observe(host, {subtree: true, childList: true, characterData: true, attributes: true});
    window.__opToastSeen = [];
    new MutationObserver(() => {
        const toast = document.getElementById('opToast');
        if (toast && !toast.classList.contains('hidden') && toast.textContent.trim()) {
            window.__opToastSeen.push({text: toast.textContent.trim(), cls: toast.className});
        }
    }).observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true});
});

const chipBefore = await page.$$eval('[data-op-ant-route]', nodes => nodes.map(node => ({
    id: node.dataset.opAntRoute, text: node.textContent.trim(), cls: node.className
})));
console.log('chips before', JSON.stringify(chipBefore));

const started = Date.now();
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(4000);

const notes = await page.evaluate(() => window.__opNotes);
const toasts = await page.evaluate(() => window.__opToastSeen);
const chipAfter = await page.$$eval('[data-op-ant-route]', nodes => nodes.map(node => ({
    id: node.dataset.opAntRoute, text: node.textContent.trim(), cls: node.className
})));
console.log('elapsed_ms', Date.now() - started);
console.log('note timeline', JSON.stringify(notes));
console.log('toasts', JSON.stringify(toasts));
console.log('chips after', JSON.stringify(chipAfter));
console.log('commands', JSON.stringify(commands));
console.log('errors', JSON.stringify(errors.slice(0, 6)));

await page.screenshot({path: SHOT, fullPage: false});
await browser.close();
