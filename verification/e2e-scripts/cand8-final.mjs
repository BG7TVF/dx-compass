// b9a6dca 收尾复验：绿色提示寿命与淡出、补刷节奏、席位说法。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, snapshot, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
await login();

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
const snapshotGets = [];
page.on('request', request => {
    if (request.method() === 'GET' && /\/api\/devices$/.test(request.url().split('?')[0])) {
        snapshotGets.push(Date.now());
    }
});
const noteView = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    if (!note) return {text: '', cls: '', opacity: '0'};
    return {text: note.textContent.replace(/\s+/g, ' ').trim(), cls: note.className,
        opacity: getComputedStyle(note).opacity};
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1800);
await sendFreq(14020);

/* ---------- 3. 席位说法 ---------- */
section('3 席位说法');
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="radio-d6"]', {timeout: 30000});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="radio-d6"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1500);
const labels = await page.evaluate(() => [...document.querySelectorAll('#devFormEl label')]
    .map(el => el.textContent.replace(/\s+/g, ' ').trim()));
console.log('设备页标签', JSON.stringify(labels));
verdict('3a 设备属性面板的席位字段叫「所属席位」',
    labels.some(text => /^所属席位/.test(text)), {labels: labels.slice(0, 8)});
verdict('3b 不再写「已配置席位」', !labels.some(text => /已配置席位/.test(text)), {});
const opSource = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.44')).text();
verdict('3c OP 里不再有「已配置席位」这种单独说法',
    !/dev\.seat\.configured/.test(opSource), {});

/* ---------- OP ---------- */
section('OP：席位 1（20m）');
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3000);

/* ---------- 1 / 2. 绿色提示寿命 + 补刷 ---------- */
section('1 / 2 绿色提示与补刷');
snapshotGets.length = 0;
const clickAt = Date.now();
await page.click('[data-op-ant-route="ant-d8"]');
let greenAt = null;
let greenText = '';
let ackedSeen = 0;
const samples = [];
for (let i = 0; i < 80; i += 1) {
    await page.waitForTimeout(100);
    const view = await noteView();
    const elapsed = Date.now() - clickAt;
    if (/已回执·未回读/.test(view.text)) ackedSeen += 1;
    if (!greenAt && /已切换到/.test(view.text)) { greenAt = elapsed; greenText = view.text; }
    if (greenAt) samples.push({t: Date.now() - clickAt, text: view.text.slice(0, 18), opacity: view.opacity});
    if (greenAt && elapsed - greenAt > 8000) break;
}
const gaps = snapshotGets.map(ts => ts - clickAt).filter(t => t >= 0 && t < 1500);
console.log('快照请求（相对点击）', JSON.stringify(gaps));
console.log('绿色出现', greenAt, greenText, '「已回执·未回读」出现次数', ackedSeen);
verdict('1a 绿色「已切换到 D8 20m」出现', !!greenAt && /已切换到 D8 20m/.test(greenText), {greenAt, greenText});
const at3s = samples.find(item => item.t - greenAt >= 3200);
const at6s = samples.find(item => item.t - greenAt >= 6300);
console.log('绿色寿命采样', JSON.stringify({at3s, at6s, last: samples[samples.length - 1]}));
verdict('1b 绿色提示不是一闪就没（出现后 3 秒仍可见）',
    !!at3s && Number(at3s.opacity) >= 0.5, {at3s});
verdict('1c 约 6 秒后淡出（6.3 秒时透明度已降或文本已撤）',
    !!at6s && (Number(at6s.opacity) <= 0.3 || !/已切换到/.test(at6s.text)), {at6s});
verdict('2a 命令后 1.5 秒内有补刷（≥2 次设备快照请求）', gaps.length >= 2, {gaps});
verdict('2b 不再残留「已回执·未回读」（本流程里 0 次或 ≤1 个刷新周期）',
    ackedSeen <= 2, {samples: ackedSeen});

fs.writeFileSync(EVIDENCE + '/cand8-final.json', JSON.stringify({results, samples, gaps, labels}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand8-final.png'});
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
