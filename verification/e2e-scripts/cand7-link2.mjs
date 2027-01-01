// 2aac2b5 复验（浏览器，聚焦）：继电器停/恢复 → 联动 20m→40m → 旧红字何时消失。
// 额外观察：故障仍在时红字会不会被别的心跳提前抹掉（提示「只对这次操作有意义」）。
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, command, snapshot, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

await login();
section('准备：联动开、20m、继电器在线');
console.log('band-link', JSON.stringify((await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}})).body));
try { execSync('pgrep -x node > /dev/null'); } catch (error) { /* ignore */ }
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
const startRelay = () => {
    const child = spawn('node', ['relay.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
    child.unref();
};
startRelay();
await delay(1500);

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
    return {note: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: note ? note.className : '', bad: note ? /(^|\s)bad(\s|$)/.test(note.className) : false};
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await sendFreq(14020);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {timeout: 30000});
await page.waitForTimeout(3000);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(2500);
console.log('联动勾选', await page.evaluate(() => (document.querySelector('#opBandLink') || {}).checked));

/* ---------- 停继电器制造故障 ---------- */
section('1 停继电器 → 红字');
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
await page.waitForTimeout(1000);
await page.click('[data-op-ant-route="ant-20"]');
const redAt = Date.now();
let first = null;
const holdTimeline = [];
for (let i = 0; i < 24; i += 1) {
    await page.waitForTimeout(300);
    const view = await noteView();
    if (!first && view.bad) first = {at: Date.now() - redAt, note: view.note};
    holdTimeline.push({t: Date.now() - redAt, note: view.note.slice(0, 22), bad: view.bad});
}
console.log('红字首现', JSON.stringify(first));
console.log('故障持续 7 秒内的提示', JSON.stringify(holdTimeline.filter((_, i) => i % 4 === 0)));
verdict('1a 故障时出现红色失败提示', !!first, first);
const stillBad = holdTimeline.filter(item => item.t > 3000 && item.bad).length;
verdict('1b 故障未恢复时红字不会被别的心跳提前抹掉（3 秒后仍在）', stillBad > 0,
    {badSamplesAfter3s: stillBad, last: holdTimeline[holdTimeline.length - 1]});

/* ---------- 恢复继电器 → 换波段触发联动 ---------- */
section('1c 恢复继电器 → 联动 20m→40m');
startRelay();
await delay(2500);
const linkAt = Date.now();
for (let i = 0; i < 4; i += 1) {
    await sendFreq(7050);
    await delay(700);
}
let linkOk = null;
let clearedAt = null;
const timeline = [];
for (let i = 0; i < 25; i += 1) {
    await page.waitForTimeout(1000);
    const snap = (await snapshot()).body;
    const last = (((snap.band_link || {}).seats || {}).S1 || {}).last || null;
    if (!linkOk && last && last.band === '40m' && last.status === 202) linkOk = {last, at: Date.now()};
    const view = await noteView();
    timeline.push({t: Date.now() - linkAt, bad: view.bad, note: view.note.slice(0, 24),
        band: last && last.band});
    if (linkOk && !view.bad && clearedAt === null) clearedAt = Date.now();
}
console.log('联动结果', JSON.stringify(linkOk && linkOk.last));
console.log('时间线', JSON.stringify(timeline.filter((_, i) => i % 2 === 0)));
verdict('1c-1 联动确实把波段切到 40m 并下发成功（202）', !!linkOk, {last: linkOk && linkOk.last});
const delta = linkOk && clearedAt ? clearedAt - linkOk.at : null;
console.log('红字撤除耗时（相对联动成功）ms =', delta);
verdict('1c-2 联动成功后旧红字在 12 秒内消失', delta !== null && delta <= 12000, {deltaMs: delta});
const finalView = await noteView();
verdict('1c-3 最终不残留失败文案', !finalView.bad && !/失败/.test(finalView.note), finalView);

await sendFreq(14020);
await delay(1500);
fs.writeFileSync(EVIDENCE + '/cand7-link2.json', JSON.stringify({results, holdTimeline, timeline}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand7-link2.png'});
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
