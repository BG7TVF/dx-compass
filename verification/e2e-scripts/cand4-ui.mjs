// 4523981 浏览器复验：设备卡片不再把「等待首次上报」和「最近上报」摆在一起。
import fs from 'node:fs';
import {chromium} from 'playwright-core';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';

const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', message => {
    if (message.type() === 'error' && /does not provide an export|Failed to fetch dynamically/.test(message.text())) {
        errors.push('console: ' + message.text());
    }
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await page.waitForTimeout(2000);

const foots = await page.evaluate(() => [...document.querySelectorAll('#devNodes [data-node-key]')].map(node => ({
    key: node.dataset.nodeKey,
    text: (node.querySelector('.dev-node-foot') || {}).textContent.replace(/\s+/g, ' ').trim(),
    dot: (node.querySelector('.dev-dot') || {}).className
})));
const conflict = foots.filter(item => /等待/.test(item.text) && /最近上报/.test(item.text));
console.log('卡片数', foots.length, '冲突', JSON.stringify(conflict));
verdict('6a 画布上不再有「等待上报 + 最近上报」并存', conflict.length === 0, {conflict});

const never = foots.find(item => item.key === 'sw-c4-never');
const stale = foots.find(item => item.key === 'sw-c4-stale');
console.log('sw-c4-never', JSON.stringify(never));
console.log('sw-c4-stale', JSON.stringify(stale));
verdict('6b 从未下发但心跳刚到：在线·未回读 + 最近上报', !!never
    && /在线·未回读/.test(never.text) && /最近上报/.test(never.text), {text: never && never.text});
verdict('6c 有上报但过期：通信中断 + 最近上报，不再说等待', !!stale
    && /通信中断/.test(stale.text) && /最近上报/.test(stale.text) && !/等待/.test(stale.text),
    {text: stale && stale.text});

// 属性面板口径：控制区状态行与卡片一致
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-c4-stale"]');
    if (!node) return;
    node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1200);
const panel = await page.evaluate(() => {
    const box = document.querySelector('#devCtrlStatus');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('控制区', panel.slice(0, 200));
verdict('6d 属性面板同口径（通信中断）', /通信中断/.test(panel) && !/等待首次上报/.test(panel),
    {panel: panel.slice(0, 120)});

await page.screenshot({path: EVIDENCE + '/cand4-devices.png'});
fs.writeFileSync(EVIDENCE + '/cand4-ui.json', JSON.stringify({results, foots, errors}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify(results.map(item => ({name: item.name, ok: item.ok})), null, 0));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
