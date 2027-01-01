// b9a6dca 收尾复验 2：绿色提示的实际寿命/淡出曲线（按绿色出现时刻对齐采样）。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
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
const noteView = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    if (!note) return {text: '', cls: '', opacity: '0', animation: 'none'};
    const style = getComputedStyle(note);
    return {text: note.textContent.replace(/\s+/g, ' ').trim(), cls: note.className,
        opacity: style.opacity, animation: style.animationName};
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1800);
await sendFreq(14020);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3000);

section('1 绿色提示寿命');
await page.click('[data-op-ant-route="ant-d8"]');
let green = null;
const trace = [];
for (let i = 0; i < 220; i += 1) {
    await page.waitForTimeout(100);
    const view = await noteView();
    if (!green && /已切换到/.test(view.text)) green = {at: Date.now(), ...view};
    if (green) trace.push({t: Date.now() - green.at, text: view.text.slice(0, 16),
        cls: view.cls, opacity: Number(view.opacity), animation: view.animation});
    if (green && Date.now() - green.at > 8200) break;
}
console.log('绿色', JSON.stringify(green && {text: green.text, cls: green.cls, animation: green.animation}));
console.log('寿命曲线', JSON.stringify(trace.filter((_, i) => i % 8 === 0)));
verdict('1a 出现绿色「已切换到 X」', !!green && /已切换到/.test(green.text), {green: green && green.text});
verdict('1b 绿色态带 good class 与淡出动画',
    !!green && /good/.test(green.cls) && /op-note-fade/.test(green.animation),
    {cls: green && green.cls, animation: green && green.animation});
const at3 = trace.find(item => item.t >= 3000);
const at5 = trace.find(item => item.t >= 5000);
const at7 = trace.find(item => item.t >= 7000);
console.log('关键点', JSON.stringify({at3, at5, at7}));
verdict('1c 前 3 秒仍清晰可见', !!at3 && at3.opacity >= 0.9, {at3});
verdict('1d 6 秒后开始淡出（7 秒时透明度明显下降或已撤）',
    !!at7 && (at7.opacity <= 0.3 || !/已切换到/.test(at7.text)), {at7});
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
fs.writeFileSync('/tmp/dx-e2e/evidence/cand8-final2.json', JSON.stringify({results, trace, green}, null, 2));
await browser.close();
