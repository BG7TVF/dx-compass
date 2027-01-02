// 2aac2b5 复验（收尾）：回读真正到达后的 OP / 设备页口径，以及离线设备的文案。
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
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
/* 让假设备回到「先报完整读数、收到命令后才只回 ACK」的初始状态 */
try { execSync('pkill -9 -x -f "node broker6.mjs"'); } catch (error) { /* 已停 */ }
await delay(800);
const child = spawn('node', ['broker6.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
child.unref();
await delay(2500);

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
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(2500);

/* ---------- 2. 回读到达后的 OP 提示 ---------- */
section('2 回读确认后 OP 与设备页口径');
await page.click('[data-op-ant-route="ant-d6"]');
let verifiedView = null;
for (let i = 0; i < 20; i += 1) {
    await delay(800);
    const snap = (await snapshot()).body;
    const sw = (snap.switches || {})['sw-d6-val'] || {};
    const seat = (((snap.ownership || {}).by_seat) || {}).S1 || {};
    if (sw.verified === true) { verifiedView = {sw, ant: seat.ant_switch || {}}; break; }
}
await page.waitForTimeout(1500);
const note = await page.evaluate(() => {
    const el = document.querySelector('#opAntSwitchNote');
    return {text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: el ? el.className : '', hidden: el ? !!el.closest('.hidden') : null};
});
console.log('回读后', JSON.stringify({sw: verifiedView && {state: verifiedView.sw.state,
    verified: verifiedView.sw.verified, acked: verifiedView.sw.acked},
    ant: verifiedView && {unconfirmed: verifiedView.ant.unconfirmed, acked: verifiedView.ant.acked},
    note}));
verdict('2d 回读到达时归属投影 unconfirmed=false、acked=false',
    !!verifiedView && verifiedView.ant.unconfirmed === false && verifiedView.ant.acked === false,
    {ant: verifiedView && verifiedView.ant});
verdict('2e OP 天线面板不再显示「已回执·未回读」',
    !/未回读|未回执/.test(note.text), {note});

await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-d6-val"]', {timeout: 30000});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-d6-val"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1500);
const ctrlVal = await page.evaluate(() => {
    const box = document.querySelector('#devCtrlStatus');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
const footVal = await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-d6-val"]');
    return node ? (node.querySelector('.dev-node-foot') || {}).textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('设备页', JSON.stringify({ctrl: ctrlVal, foot: footVal}));
verdict('2f 设备页写「回读已确认」且不再「已回执·未回读」',
    /回读已确认/.test(ctrlVal) && !/已回执·未回读/.test(ctrlVal), {ctrl: ctrlVal.slice(0, 200)});

/* ---------- 1b / 5. 离线设备的属性面板文案 ---------- */
section('1b / 5 离线设备的面板文案');
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-d6-long"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1500);
const ctrlLong = await page.evaluate(() => {
    const box = document.querySelector('#devCtrlStatus');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
const footLong = await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-d6-long"]');
    return node ? (node.querySelector('.dev-node-foot') || {}).textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('离线设备', JSON.stringify({ctrl: ctrlLong, foot: footLong}));
verdict('1b-1 属性面板写明离线/通信中断', /离线|通信中断/.test(ctrlLong), {ctrl: ctrlLong.slice(0, 180)});
verdict('5a-1 面板不出现「在线 · 离线」这类自相矛盾的并列',
    !/在线\s*[·,，]\s*离线|离线\s*[·,，]\s*在线|在线\s*[·,，]\s*在线|离线\s*[·,，]\s*离线/.test(ctrlLong),
    {ctrl: ctrlLong.slice(0, 180)});
verdict('5a-2 卡片与面板同口径（都写通信中断）',
    /通信中断/.test(footLong) && /通信中断/.test(ctrlLong), {foot: footLong});

fs.writeFileSync(EVIDENCE + '/cand7-final.json', JSON.stringify({results, ctrlVal, ctrlLong, note}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand7-final.png'});
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
