// 2aac2b5 复验（浏览器，抽查回归）：
//  1) 画布卡片与属性面板都显示离线
//  2) 回读确认后 OP 不再「已回执·未回读」，设备页写「回读已确认」
//  3) 选中天线底色是强调色（不是 rgb(231,76,60)）
//  4) band-mismatch 4xx → 黄色「该波段没有可用天线，未下发」
//  5) 状态文案不重复（在线 · 在线 / 在线 · 离线）
//  6) ACK + 回读成功 → 绿色「设备已回执，切换成功」
//  7) 回归：版本位、预设 ACK、拖动、删除、表外 --、未绑席位
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, snapshot, section} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

await login();

/* ---------- 7. 版本位 ---------- */
section('7 缓存版本位');
const NEW_FILES = ['/js/main.mjs?v=2.4.43', '/js/pages/op-page.mjs?v=2.4.43',
    '/js/pages/devices-page.mjs?v=2.4.17', '/js/i18n.js?v=2.4.34', '/css/op.css?v=1.6.11'];
const OLD_FILES = ['/js/main.mjs?v=2.4.42', '/js/pages/op-page.mjs?v=2.4.42',
    '/js/pages/devices-page.mjs?v=2.4.16', '/js/i18n.js?v=2.4.33', '/css/op.css?v=1.6.10'];
const bodies = {};
for (const url of NEW_FILES) {
    const res = await fetch(BASE + url);
    bodies[url] = await res.text();
}
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('7a 入口引用新版本位（main 2.4.43 / i18n 2.4.34 / op.css 1.6.11）',
    indexHtml.includes('js/main.mjs?v=2.4.43') && indexHtml.includes('js/i18n.js?v=2.4.34')
    && indexHtml.includes('css/op.css?v=1.6.11'), {});
const mainText = bodies['/js/main.mjs?v=2.4.43'];
verdict('7b main 内 import 提升到 op-page 2.4.43 / devices-page 2.4.17',
    mainText.includes('op-page.mjs?v=2.4.43') && mainText.includes('devices-page.mjs?v=2.4.17')
    && !/from '\.\/pages\/(op|devices)-page\.mjs'/.test(mainText), {});
verdict('7c 新版本位后面是新内容',
    bodies['/js/pages/op-page.mjs?v=2.4.43'].includes('clearStaleAntSwitchNotice')
    && bodies['/js/pages/devices-page.mjs?v=2.4.17'].includes("'dev.custom.offline'")
    && bodies['/js/i18n.js?v=2.4.34'].includes('设备已回执，切换成功')
    && bodies['/css/op.css?v=1.6.11'].includes('.op-bottom-note.good'), {});
const oldBodies = {};
for (const url of OLD_FILES) oldBodies[url] = await (await fetch(BASE + url)).text();
verdict('7d 旧版本位 URL 取不到旧内容',
    oldBodies['/js/pages/op-page.mjs?v=2.4.42'].includes('clearStaleAntSwitchNotice')
    && oldBodies['/js/i18n.js?v=2.4.33'].includes('设备已回执，切换成功')
    && oldBodies['/css/op.css?v=1.6.10'].includes('.op-bottom-note.good'), {});

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['matrix-drag', 'ant-drag', 'ant-del']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('matrix-drag', (await saveDevice({
    id: 'matrix-drag', name: '拖拽矩阵', type: 'matrix', bands: '',
    config: {in_count: '1', out_count: '2', pulse_ms: '100',
        relay_url: 'http://127.0.0.1:18841/out', channels: {'in1:out1': 1, 'in1:out2': 2}},
    access: {}
})).status);
console.log('ant-drag', (await saveDevice({id: 'ant-drag', name: '拖拽天线', type: 'antenna', bands: '12m'})).status);
console.log('ant-del', (await saveDevice({id: 'ant-del', name: '待删天线', type: 'antenna', bands: '30m'})).status);

/* ---------- 浏览器 ---------- */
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
const commandLog = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', message => {
    if (message.type() === 'error') errors.push('console: ' + message.text());
});
page.on('response', async response => {
    if (!/\/api\/devices\/[^/]+\/command/.test(response.url())) return;
    let body = null;
    try { body = await response.json(); } catch (error) { body = null; }
    commandLog.push({device: response.url().split('/').slice(-2)[0], status: response.status(), body});
});
async function menu(view) {
    await page.click('#btnMenu');
    const button = await page.waitForSelector(view, {state: 'visible', timeout: 15000});
    await button.click();
    await page.waitForTimeout(1200);
}
async function toast() {
    return page.evaluate(() => {
        const el = document.querySelector('#toast');
        return el && el.classList.contains('show') ? el.textContent.trim() : null;
    });
}
async function selectNode(id) {
    await page.evaluate(key => {
        const node = document.querySelector('#devNodes [data-node-key="' + key + '"]');
        if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
        if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
    }, id);
    await page.waitForTimeout(1000);
}
async function opProbe() {
    return page.evaluate(() => {
        const note = document.querySelector('#opAntSwitchNote');
        const cells = [...document.querySelectorAll('.op-station-meta-cell')].map(cell => ({
            label: (cell.querySelector('span') || {}).textContent || '',
            value: (cell.querySelector('b') || {}).textContent || '',
            title: (() => { const b = cell.querySelector('b'); return b ? (b.getAttribute('title') || '') : ''; })()
        }));
        const chips = [...document.querySelectorAll('[data-op-ant-route]')].map(button => {
            const style = getComputedStyle(button);
            return {id: button.dataset.opAntRoute, current: button.classList.contains('is-current'),
                pressed: button.getAttribute('aria-pressed'), background: style.backgroundColor};
        });
        const inline = document.querySelector('#opAntSwitch .op-device-result');
        return {note: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            noteClass: note ? note.className : '',
            inline: inline ? inline.textContent.replace(/\s+/g, ' ').trim() : '',
            inlineClass: inline ? inline.className : '', cells, chips};
    });
}

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await page.click('#devZoomReset');
await page.waitForTimeout(1000);

/* ---------- 1. 画布 + 属性面板离线 ---------- */
section('1 断线后画布与属性面板都显示离线');
const cardView = await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-d6-long"]');
    if (!node) return null;
    return {foot: (node.querySelector('.dev-node-foot') || {}).textContent || '',
        text: node.textContent.replace(/\s+/g, ' ').trim()};
});
console.log('sw-d6-long 卡片', JSON.stringify(cardView));
verdict('1a 画布卡片写离线/通信中断，不写在线', !!cardView && /离线|通信中断/.test(cardView.text)
    && !/在线/.test(cardView.foot), {cardView});
await selectNode('sw-d6-long');
const inspector = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('面板', JSON.stringify(inspector.slice(0, 220)));
verdict('1b 属性面板同口径显示离线/通信中断', /离线|通信中断/.test(inspector), {snippet: inspector.slice(0, 180)});

/* ---------- 5. 状态文案不重复 ---------- */
section('5 状态文案不重复');
const head = inspector.split('接入')[0] || inspector;
const dup = /在线\s*[·,，]\s*在线|离线\s*[·,，]\s*离线|在线\s*[·,，]\s*离线|离线\s*[·,，]\s*在线/.test(head);
verdict('5a 不再出现「在线 · 在线」/「在线 · 离线」', !dup, {head: head.slice(0, 120)});

/* ---------- 7. 预设 ACK ---------- */
section('7 预设 ACK 默认勾选');
await page.click('#devNew');
await page.waitForSelector('#devTypeMenu [data-new-type="switch"]', {state: 'visible', timeout: 10000});
await page.click('#devTypeMenu [data-new-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});
await page.selectOption('#devFormEl [name="access_method"]', 'custom');
await page.waitForTimeout(500);
await page.selectOption('#devFormEl [name="custom_protocol"]', 'mqtt');
await page.waitForTimeout(500);
await page.selectOption('#devFormEl [name="custom_preset"]', 'dx-json-switch');
await page.waitForTimeout(800);
const ackBox = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? {checked: box.checked} : null;
});
verdict('7e 新建预设默认勾选 ACK', !!ackBox && ackBox.checked === true, ackBox);
await page.click('#devInspectorClose');
await page.waitForTimeout(600);

/* ---------- 7. 拖动 ---------- */
section('7 拖动端口连线');
await page.evaluate(() => {
    for (const id of ['matrix-drag', 'ant-drag']) {
        const node = document.querySelector('#devNodes [data-node-key="' + id + '"]');
        if (node) node.scrollIntoView({block: 'center', inline: 'center'});
    }
});
await page.waitForTimeout(600);
const rects = await page.evaluate(() => {
    const pick = (device, port) => {
        const el = document.querySelector('#devNodes .dev-rf-port[data-rf-device="' + device + '"][data-rf-port="' + port + '"]');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    };
    return {from: pick('matrix-drag', 'out1'), to: pick('ant-drag', 'in')};
});
let dragOk = false;
if (rects.from && rects.to) {
    await page.mouse.move(rects.from.x, rects.from.y);
    await page.mouse.down();
    await page.mouse.move(rects.to.x, rects.to.y, {steps: 14});
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(1600);
    dragOk = true;
}
const links = ((await snapshot()).body.rf || {}).links || [];
const dragLink = links.find(link => [link.a_device, link.b_device].includes('matrix-drag')
    && [link.a_device, link.b_device].includes('ant-drag'));
verdict('7f 端口拖拽命中并建线', dragOk && !!dragLink, {link: dragLink});

/* ---------- 7. 删除 ---------- */
section('7 删除设备');
await selectNode('ant-del');
await page.click('#devDelete');
await page.waitForTimeout(500);
const modal = await page.evaluate(() => {
    const overlay = document.querySelector('#modalOverlay');
    return {open: overlay ? !overlay.classList.contains('hidden') : false,
        text: (document.querySelector('#modalMsg') || {}).textContent || ''};
});
await page.click('#modalOk');
await page.waitForTimeout(1600);
const delToast = await toast();
const gone = !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del');
verdict('7g 有选择→确认框→toast→设备消失',
    modal.open && /待删天线/.test(modal.text) && gone && !!delToast, {delToast});

/* ---------- OP ---------- */
section('OP：席位 1（20m）');
await sendFreq(14020);
await menu('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(3000);
let view = await opProbe();
verdict('OP-0 席位 1 列出可达天线', view.chips.length >= 2, {ids: view.chips.map(item => item.id)});

/* ---------- 3. 选中底色 ---------- */
section('3 选中天线底色');
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3000);
view = await opProbe();
const current = view.chips.filter(item => item.current);
console.log('当前接通', JSON.stringify(current));
verdict('3a 选中底色是强调色而非 rgb(231,76,60)',
    current.length >= 1 && current.every(item => item.background !== 'rgb(231, 76, 60)')
    && current.some(item => item.id === 'ant-20'), {current});

/* ---------- 6. ACK 成功态 ---------- */
section('6 ACK + 回读成功 → 绿色成功态');
commandLog.length = 0;
await page.click('[data-op-ant-route="ant-d6"]');
await page.waitForTimeout(3000);
view = await opProbe();
const ackResponse = commandLog.find(item => item.device === 'ant-d6');
console.log('ant-d6', JSON.stringify({status: ackResponse && ackResponse.status,
    ack: ackResponse && ackResponse.body && ackResponse.body.ack, note: view.note,
    cls: view.noteClass, inline: view.inline, inlineClass: view.inlineClass}));
verdict('6a 服务端回执带 ack:true', !!ackResponse && ackResponse.body && ackResponse.body.ack === true,
    {ack: ackResponse && ackResponse.body && ackResponse.body.ack});
verdict('6b 界面写「设备已回执，切换成功」',
    /设备已回执，切换成功/.test(view.note) || /设备已回执，切换成功/.test(view.inline),
    {note: view.note, inline: view.inline});
verdict('6c 成功态是绿色（good）',
    /good/.test(view.noteClass) || /good/.test(view.inlineClass),
    {noteClass: view.noteClass, inlineClass: view.inlineClass});

/* ---------- 2. 回读确认后提示消失 ---------- */
section('2 回读确认后不再「已回执·未回读」');
await page.reload({waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3000);
const samples = [];
for (let i = 0; i < 3; i += 1) {
    const now = await opProbe();
    samples.push({note: now.note, cls: now.noteClass});
    await page.waitForTimeout(1500);
}
console.log('采样', JSON.stringify(samples));
verdict('2a OP 不再显示「已回执·未回读」/「未回执」',
    samples.every(item => !/未回读|未回执/.test(item.note)), {samples});
const snap = (await snapshot()).body;
const swVal = (snap.switches || {})['sw-d6-val'] || {};
const seat = (((snap.ownership || {}).by_seat) || {}).S1 || {};
verdict('2b 与设备页同口径（verified=true、unconfirmed=false）',
    swVal.verified === true && (seat.ant_switch || {}).unconfirmed === false,
    {verified: swVal.verified, unconfirmed: (seat.ant_switch || {}).unconfirmed});
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-d6-val"]', {timeout: 30000});
await selectNode('sw-d6-val');
await page.waitForTimeout(1400);
const ctrl = await page.evaluate(() => {
    const box = document.querySelector('#devCtrlStatus');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
verdict('2c 设备页写「回读已确认」', /回读已确认/.test(ctrl), {ctrl: ctrl.slice(0, 140)});

/* ---------- 4. band-mismatch ---------- */
section('4 band-mismatch 黄色提示');
await menu('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(2500);
commandLog.length = 0;
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(3000);
view = await opProbe();
const mismatch = commandLog.find(item => item.status >= 400);
console.log('mismatch', JSON.stringify({status: mismatch && mismatch.status,
    error: mismatch && mismatch.body && mismatch.body.error, note: view.note, cls: view.noteClass}));
verdict('4a 服务端按 band-mismatch 拒绝（4xx）', !!mismatch && mismatch.body
    && mismatch.body.error === 'band-mismatch', {status: mismatch && mismatch.status});
verdict('4b 界面写黄色「该波段没有可用天线，未下发」',
    /该波段没有可用天线，未下发/.test(view.note) && /op-antswitch-pending/.test(view.noteClass)
    && !/(^|\s)bad(\s|$)/.test(view.noteClass), {note: view.note, cls: view.noteClass});
verdict('4c 不再出现「指令发送失败」', !/指令发送失败/.test(view.note), {note: view.note});

/* ---------- 7. 表外 -- ---------- */
section('7 表外频率「天线」--');
await sendFreq(27500);
await page.waitForTimeout(4000);
view = await opProbe();
const antCell = view.cells.find(cell => cell.label === '天线') || null;
console.log('表外', JSON.stringify(antCell));
verdict('7h 表外频率「天线」为 -- 且给原因',
    !!antCell && antCell.value === '--' && /当前频率不在已知波段内/.test(antCell.title), {antCell});
await sendFreq(14020);
await page.waitForTimeout(2500);

/* ---------- 7. 未绑席位 ---------- */
section('7 未绑席位提示');
const devices = ((await snapshot()).body.devices || []);
const radios = devices.filter(device => device.type === 'radio');
const savedSeats = radios.map(radio => ({id: radio.id, seat: String((radio.config || {}).seat || '')}));
for (const radio of radios) {
    await saveDevice({id: radio.id, name: radio.name, type: radio.type,
        bands: Array.isArray(radio.bands) ? radio.bands.join(',') : (radio.bands || ''),
        access_method: radio.access_method, config: Object.assign({}, radio.config || {}, {seat: ''})});
}
await page.reload({waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnOpView');
await page.waitForSelector('#opStationBody', {timeout: 30000});
await page.waitForTimeout(3000);
const unbound = await page.evaluate(() => {
    const host = document.querySelector('#opAntSwitch');
    return {exists: !!host, text: host ? host.textContent.replace(/\s+/g, ' ').trim() : '',
        hidden: host ? !!host.closest('.hidden') : true};
});
console.log('未绑席位', JSON.stringify(unbound));
verdict('7i 未绑席位时天线卡仍显示并说明缺哪一步',
    unbound.exists && !unbound.hidden && /电台还没有绑定席位号/.test(unbound.text)
    && /计算机名/.test(unbound.text), {unbound});
for (const item of savedSeats) {
    if (!item.seat) continue;
    const radio = ((await snapshot()).body.devices || []).find(device => device.id === item.id);
    if (!radio) continue;
    await saveDevice({id: radio.id, name: radio.name, type: radio.type,
        bands: Array.isArray(radio.bands) ? radio.bands.join(',') : (radio.bands || ''),
        access_method: radio.access_method, config: Object.assign({}, radio.config || {}, {seat: item.seat})});
}

console.log('console errors', JSON.stringify(errors.slice(0, 6)));
verdict('X 无模块/脚本错误',
    errors.filter(text => /does not provide an export|Failed to fetch dynamically/.test(text)).length === 0,
    {errors: errors.slice(0, 4)});
await page.screenshot({path: EVIDENCE + '/cand7-ui.png'});
fs.writeFileSync(EVIDENCE + '/cand7-ui.json', JSON.stringify({results, errors}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
