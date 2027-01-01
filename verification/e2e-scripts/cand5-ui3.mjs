// 2bb0c98 delta 复验（浏览器，第三轮）：联动切换成功后旧红字是否立即消失。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, command, snapshot, section} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

await login();
section('联动开关');
console.log('on', JSON.stringify((await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}})).body));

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
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await sendFreq(14020);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {timeout: 30000});
await page.waitForTimeout(3000);
const linkChecked = await page.evaluate(() => (document.querySelector('#opBandLink') || {}).checked);
console.log('联动勾选', linkChecked);

/* 先制造一条红色失败提示：继电器停掉后点天线 */
await page.evaluate(() => null);
const {execSync, spawn} = await import('node:child_process');
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
await page.waitForTimeout(800);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3000);
const redView = await page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    return {note: note.textContent.replace(/\s+/g, ' ').trim(), cls: note.className};
});
console.log('红字', JSON.stringify(redView));
const child = spawn('node', ['relay.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
child.unref();
await page.waitForTimeout(1500);

/* 换波段触发服务端联动：20m -> 6m */
const linkAt = Date.now();
await sendFreq(7050);
const timeline = [];
let linkResult = null;
for (let i = 0; i < 12; i += 1) {
    await page.waitForTimeout(1000);
    const snap = (await snapshot()).body;
    linkResult = (snap.band_link || {}).seats || {};
    const view = await page.evaluate(() => {
        const note = document.querySelector('#opAntSwitchNote');
        return {note: note.textContent.replace(/\s+/g, ' ').trim(), cls: note.className};
    });
    timeline.push({t: Date.now() - linkAt, note: view.note.slice(0, 26), cls: view.cls,
        band: (linkResult.S1 || {}).last || null});
}
console.log('联动结果', JSON.stringify(linkResult.S1 || null));
console.log('时间线', JSON.stringify(timeline.map(item => ({t: item.t, note: item.note, bad: /(^|\s)bad(\s|$)/.test(item.cls)}))));
const last = timeline[timeline.length - 1];
const reason = ((linkResult.S1 || {}).last || {}).reason || '';
verdict('联动确实执行', ['single-band', 'only', 'preferred', 'already'].includes(reason), {reason});
verdict('联动成功后旧红字立即撤掉（不等 30 秒）', !/(^|\s)bad(\s|$)/.test(last.cls),
    {note: last.note, cls: last.cls, elapsed: last.t});
await sendFreq(14020);
await page.waitForTimeout(1500);
fs.writeFileSync(EVIDENCE + '/cand5-ui3.json', JSON.stringify({results, timeline, linkResult}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length, pass: results.filter(i => i.ok).length,
    fail: results.filter(i => !i.ok).length}));
