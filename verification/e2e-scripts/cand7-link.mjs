// 2aac2b5 复验（浏览器 + i18n）：
//  1) 继电器矩阵停/恢复：红字出现 → 恢复后联动成功 20m→40m，旧红字是否在 12 秒内消失
//  3) 9 种语言不再写「自动新建席位」
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, snapshot, section} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

/* ---------- 3. 9 种语言文案 ---------- */
section('3 席位下拉文案（11 语言）');
const i18n = await (await fetch(BASE + '/js/i18n.js?v=2.4.34')).text();
const assignAuto = (i18n.match(/'dev\.seat\.assignAuto': '[^']*'/g) || []);
console.log('assignAuto 条数', assignAuto.length);
for (const line of assignAuto) console.log('  ' + line);
const forbidden = /自动新建|自动绑定|automatisch anlegen|automatiquement|automáticamente|automaticamente|автоматически|تلقائيًا|자동 생성|自動作成/;
const badLocales = assignAuto.filter(line => forbidden.test(line));
verdict('3a 11 种语言的席位下拉都不再写「自动新建/自动绑定」',
    assignAuto.length === 11 && badLocales.length === 0, {count: assignAuto.length, bad: badLocales});
verdict('3b 9 种外语都指向「OP 不显示 + 选席位号」口径',
    assignAuto.filter(line => /OP|OPに|OP에|OP に/.test(line)).length >= 9,
    {withOp: assignAuto.filter(line => /OP/.test(line)).length});

/* ---------- 1. 停/恢复继电器 → 联动成功清红字 ---------- */
section('1 继电器停/恢复 + 联动成功');
await login();
console.log('band-link on', JSON.stringify((await api('/api/devices', {method: 'POST',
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
const errors = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));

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
console.log('联动勾选', await page.evaluate(() => (document.querySelector('#opBandLink') || {}).checked));

/* 停继电器 → 点天线制造红色失败提示 */
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
await page.waitForTimeout(800);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3000);
const red = await noteView();
console.log('红字', JSON.stringify(red));
verdict('1a 断电后点天线出现红色失败提示', red.bad && /指令发送失败/.test(red.note), red);

/* 恢复继电器 → 换波段触发服务端联动（20m → 40m） */
const child = spawn('node', ['relay.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
child.unref();
await page.waitForTimeout(1500);
const linkAt = Date.now();
await sendFreq(7050);
let linkOk = null;
let clearedAt = null;
const timeline = [];
for (let i = 0; i < 15; i += 1) {
    await page.waitForTimeout(1000);
    const snap = (await snapshot()).body;
    const last = (((snap.band_link || {}).seats || {}).S1 || {}).last || null;
    if (!linkOk && last && ['single-band', 'only', 'preferred', 'already'].includes(last.reason)
        && last.status === 202) linkOk = {last, at: Date.now()};
    const view = await noteView();
    timeline.push({t: Date.now() - linkAt, note: view.note.slice(0, 26), bad: view.bad});
    if (linkOk && !view.bad && clearedAt === null) clearedAt = Date.now();
}
console.log('联动结果', JSON.stringify(linkOk && linkOk.last));
console.log('时间线', JSON.stringify(timeline));
verdict('1b 恢复后联动确实执行（20m→40m，202）', !!linkOk
    && linkOk.last.from === '20m' && linkOk.last.band === '40m', {last: linkOk && linkOk.last});
const delta = linkOk && clearedAt ? clearedAt - linkOk.at : null;
console.log('红字撤除耗时（相对联动成功）', delta);
verdict('1c 联动成功后旧红字在 12 秒内消失', delta !== null && delta <= 12000,
    {deltaMs: delta, finalNote: timeline[timeline.length - 1]});
verdict('1d 撤除后不再残留失败文案',
    !/(^|\s)bad(\s|$)/.test((await noteView()).cls), await noteView());

await sendFreq(14020);
await page.waitForTimeout(1200);
fs.writeFileSync(EVIDENCE + '/cand7-link.json', JSON.stringify({results, timeline, errors}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand7-op.png'});
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
