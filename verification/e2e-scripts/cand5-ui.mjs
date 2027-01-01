// 2bb0c98 delta 复验（浏览器）：
//  3) 红/黄提示 30 秒过期、成功后不残留、有新回读立即撤
//  4) OP 常驻「已回执·未回读」，回读确认后消失
//  5) 未绑席位：天线卡仍显示并提示缺哪一步；设备页文案/下拉说明
//  6) 表外/当前波段无天线时「天线」字段置 -- 并给原因
//  7) 选中用强调色、band-mismatch 黄色、未选中面板删除提示、重叠卡片循环选中
//  8) 回归：预设 ACK 默认、拖动、删除、缓存版本位
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
const RELAY_DIR = '/tmp/dx-e2e/scripts';
fs.mkdirSync(EVIDENCE, {recursive: true});

const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
function startRelay() {
    const child = spawn('node', ['relay.mjs'], {cwd: RELAY_DIR, detached: true, stdio: 'ignore'});
    child.unref();
}
function stopRelay() {
    try {
        execSync('pkill -9 -f "relay.mjs" || true');
        return 'killed';
    } catch (error) { return 'error'; }
}

/* ---------- 8e. 缓存版本位 ---------- */
section('8e 缓存版本位');
const NEW_FILES = ['/js/main.mjs?v=2.4.41', '/js/pages/op-page.mjs?v=2.4.41',
    '/js/pages/devices-page.mjs?v=2.4.16', '/js/i18n.js?v=2.4.32', '/css/op.css?v=1.6.10',
    '/css/devices.css?v=2.1.3'];
const OLD_FILES = ['/js/main.mjs?v=2.4.40', '/js/pages/op-page.mjs?v=2.4.40',
    '/js/pages/devices-page.mjs?v=2.4.15', '/js/i18n.js?v=2.4.31', '/css/op.css?v=1.6.8'];
const newBodies = {};
for (const url of NEW_FILES) {
    const res = await fetch(BASE + url);
    newBodies[url] = await res.text();
    console.log('GET', url, res.status, newBodies[url].length);
}
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('8e-1 入口引用新版本位（main 2.4.41 / i18n 2.4.32 / op.css 1.6.10 / devices.css 2.1.3）',
    indexHtml.includes('js/main.mjs?v=2.4.41') && indexHtml.includes('js/i18n.js?v=2.4.32')
    && indexHtml.includes('css/op.css?v=1.6.10') && indexHtml.includes('css/devices.css?v=2.1.3'), {});
verdict('8e-2 main.mjs 内 page import 提升到 op-page 2.4.41 / devices-page 2.4.16',
    newBodies['/js/main.mjs?v=2.4.41'].includes('op-page.mjs?v=2.4.41')
    && newBodies['/js/main.mjs?v=2.4.41'].includes('devices-page.mjs?v=2.4.16')
    && !/from '\.\/pages\/(op|devices)-page\.mjs'/.test(newBodies['/js/main.mjs?v=2.4.41']), {});
verdict('8e-3 新版本位后面确实是新内容',
    newBodies['/js/pages/op-page.mjs?v=2.4.41'].includes('noticeSuperseded')
    && newBodies['/js/pages/devices-page.mjs?v=2.4.16'].includes('nearestRfPort')
    && newBodies['/js/i18n.js?v=2.4.32'].includes('已回执·未回读')
    && newBodies['/css/op.css?v=1.6.10'].includes('is-current'), {});
const oldBodies = {};
for (const url of OLD_FILES) oldBodies[url] = await (await fetch(BASE + url)).text();
verdict('8e-4 旧版本位 URL 取不到旧内容（服务端返回当前实现）',
    oldBodies['/js/pages/op-page.mjs?v=2.4.40'].includes('noticeSuperseded')
    && oldBodies['/js/pages/devices-page.mjs?v=2.4.15'].includes('nearestRfPort')
    && oldBodies['/js/i18n.js?v=2.4.31'].includes('已回执·未回读')
    && oldBodies['/css/op.css?v=1.6.8'].includes('is-current'), {});

/* ---------- 夹具 ---------- */
section('夹具');
await login();
for (const id of ['matrix-drag', 'ant-drag', 'ant-drag2', 'ant-del', 'ant-ov1', 'ant-ov2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('matrix-drag', (await saveDevice({
    id: 'matrix-drag', name: '拖拽矩阵', type: 'matrix', bands: '',
    config: {in_count: '1', out_count: '2', pulse_ms: '100',
        relay_url: 'http://127.0.0.1:18841/out', channels: {'in1:out1': 1, 'in1:out2': 2}},
    access: {}
})).status);
console.log('ant-drag', (await saveDevice({id: 'ant-drag', name: '拖拽天线', type: 'antenna', bands: '12m'})).status);
console.log('ant-drag2', (await saveDevice({id: 'ant-drag2', name: '拖拽天线2', type: 'antenna', bands: '17m'})).status);
console.log('ant-del', (await saveDevice({id: 'ant-del', name: '待删天线', type: 'antenna', bands: '30m'})).status);
console.log('ant-ov1', (await saveDevice({id: 'ant-ov1', name: '重叠天线一', type: 'antenna', bands: '15m'})).status);
console.log('ant-ov2', (await saveDevice({id: 'ant-ov2', name: '重叠天线二', type: 'antenna', bands: '10m'})).status);
console.log('layouts', (await api('/api/devices', {method: 'POST', body: {action: 'layout', layouts: [
    {id: 'ant-ov1', x: 620, y: 520}, {id: 'ant-ov2', x: 620, y: 520}]}})).status);

/* ---------- 浏览器 ---------- */
const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sidRaw = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sidRaw, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const errors = [];
const commandResponses = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', message => {
    if (message.type() === 'error') errors.push('console: ' + message.text());
});
page.on('response', response => {
    if (/\/api\/devices\/[^/]+\/command/.test(response.url())) {
        commandResponses.push({device: response.url().split('/').slice(-2)[0], status: response.status()});
    }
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
    await page.waitForTimeout(900);
}
async function opPanels() {
    return page.evaluate(() => {
        const note = document.querySelector('#opAntSwitchNote');
        const cells = [...document.querySelectorAll('.op-station-meta > *')].map(cell => ({
            text: cell.textContent.replace(/\s+/g, ' ').trim(),
            title: cell.getAttribute('title') || ''
        }));
        const host = document.querySelector('#opAntSwitch');
        return {
            note: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            noteClass: note ? note.className : '',
            chips: host ? host.textContent.replace(/\s+/g, ' ').trim() : '',
            cells
        };
    });
}
async function antButtons() {
    return page.evaluate(() => [...document.querySelectorAll('[data-op-ant-route]')].map(button => ({
        id: button.dataset.opAntRoute,
        text: button.textContent.trim(),
        current: button.classList.contains('is-current'),
        pressed: button.getAttribute('aria-pressed'),
        cls: button.className
    })));
}

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await page.click('#devZoomReset');
await page.waitForTimeout(800);

/* ---------- 7c. 未选中时属性面板的删除提示 ---------- */
section('7c 未选中时属性面板的删除提示');
const inspectorEmpty = await page.evaluate(() => {
    const box = document.querySelector('#devForm') || document.querySelector('#devFormEl');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('未选中面板', JSON.stringify(inspectorEmpty.slice(0, 200)));
verdict('7c-1 未选中时面板写明删除入口在选中后出现',
    /删除入口在选中设备后出现的属性面板底部/.test(inspectorEmpty), {text: inspectorEmpty.slice(0, 120)});

/* ---------- 7d. 重叠卡片循环选中 ---------- */
section('7d 重叠卡片循环选中');
const ovPoint = await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="ant-ov1"]');
    if (!node) return null;
    node.scrollIntoView({block: 'center', inline: 'center'});
    const rect = node.getBoundingClientRect();
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
});
console.log('重叠点', JSON.stringify(ovPoint));
const picked = [];
for (let i = 0; i < 3; i += 1) {
    await page.mouse.click(ovPoint.x, ovPoint.y);
    await page.waitForTimeout(1000);
    picked.push(await page.evaluate(() => (document.querySelector('#devFormEl') || {dataset: {}}).dataset.devId || ''));
}
console.log('三次点击选中', JSON.stringify(picked));
verdict('7d-1 完全重叠的两张卡再点一次会循环选中下层',
    picked[0] && picked[1] && picked[0] !== picked[1]
    && ['ant-ov1', 'ant-ov2'].includes(picked[0]) && ['ant-ov1', 'ant-ov2'].includes(picked[1])
    && picked[2] === picked[0], {picked});

/* ---------- 8c. 拖动端口连线 ---------- */
section('8c 100% 缩放下端口拖拽');
async function visiblePair(fromDevice, fromPort, toDevice, toPort) {
    await page.evaluate(({a, b}) => {
        for (const id of [a, b]) {
            const node = document.querySelector('#devNodes [data-node-key="' + id + '"]');
            if (node) node.scrollIntoView({block: 'center', inline: 'center'});
        }
    }, {a: fromDevice, b: toDevice});
    await page.waitForTimeout(500);
    const rects = await page.evaluate(({a, pa, b, pb}) => {
        const pick = (device, port) => {
            const el = document.querySelector('#devNodes .dev-rf-port[data-rf-device="' + device + '"][data-rf-port="' + port + '"]');
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
        };
        const wrap = document.querySelector('#devCanvasWrap').getBoundingClientRect();
        return {from: pick(a, pa), to: pick(b, pb),
            wrap: {left: wrap.left, top: wrap.top, right: wrap.right, bottom: wrap.bottom}};
    }, {a: fromDevice, pa: fromPort, b: toDevice, pb: toPort});
    const inside = point => point && point.x > rects.wrap.left && point.x < rects.wrap.right
        && point.y > rects.wrap.top && point.y < rects.wrap.bottom;
    return {rects, ok: inside(rects.from) && inside(rects.to)};
}
const pair = await visiblePair('matrix-drag', 'out1', 'ant-drag', 'in');
if (pair.ok) {
    await page.mouse.move(pair.rects.from.x, pair.rects.from.y);
    await page.mouse.down();
    await page.mouse.move(pair.rects.to.x, pair.rects.to.y, {steps: 14});
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(1500);
}
const linksAfterDrag = ((await snapshot()).body.rf || {}).links || [];
const dragLink = linksAfterDrag.find(link => [link.a_device, link.b_device].includes('matrix-drag')
    && [link.a_device, link.b_device].includes('ant-drag'));
console.log('拖动结果', JSON.stringify({pair: pair.ok, link: dragLink}));
verdict('8c-1 端口拖拽命中并建立连线', pair.ok && !!dragLink, {link: dragLink});
const clip = await page.evaluate(() => {
    const wrap = document.querySelector('#devCanvasWrap').getBoundingClientRect();
    let worst = 0;
    for (const port of document.querySelectorAll('#devNodes .dev-rf-port')) {
        const rect = port.getBoundingClientRect();
        worst = Math.max(worst, rect.right - wrap.right, wrap.left - rect.left);
    }
    const style = getComputedStyle(document.querySelector('#devCanvasWrap'));
    return {worst, padLeft: style.paddingLeft, padRight: style.paddingRight};
});
console.log('裁切', JSON.stringify(clip));
verdict('8c-2 右侧面板不裁切端口热区', clip.worst <= 0 && clip.padLeft === clip.padRight, clip);

/* ---------- 8d. 删除设备 ---------- */
section('8d 删除设备');
await selectNode('ant-del');
await page.click('#devDelete');
await page.waitForTimeout(500);
const modal = await page.evaluate(() => {
    const overlay = document.querySelector('#modalOverlay');
    return {open: overlay ? !overlay.classList.contains('hidden') : false,
        text: (document.querySelector('#modalMsg') || {}).textContent || ''};
});
await page.click('#modalOk');
await page.waitForTimeout(1500);
const delToast = await toast();
const gone = !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del');
console.log('删除', JSON.stringify({modal, delToast, gone}));
verdict('8d-1 有选择→确认框→成功 toast→设备消失',
    modal.open && /待删天线/.test(modal.text) && gone && !!delToast, {modal: modal.text, delToast});

/* ---------- 8a. 新建 dx-json-switch 预设的 ACK 默认 ---------- */
section('8a 新建预设 ACK 默认勾选');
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
console.log('ack', JSON.stringify(ackBox));
verdict('8a-1 预设默认勾选 ACK', !!ackBox && ackBox.checked === true, ackBox);
await page.click('#devInspectorClose');
await page.waitForTimeout(600);

/* ---------- OP ---------- */
section('OP：席位 1 上线（20m）');
await sendFreq(14020);
await menu('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(2500);
let buttons = await antButtons();
console.log('天线按钮', JSON.stringify(buttons.map(item => item.id)));
verdict('OP-0 席位 1 列出可达天线（含 ACK-only 链路上的天线）',
    buttons.length >= 4 && buttons.some(item => item.id === 'ant-20')
    && buttons.some(item => item.id === 'ant-c5'), {ids: buttons.map(item => item.id)});

/* ---------- 3b/6a/7a：成功切换 ---------- */
section('3b / 6a / 7a 成功切换、天线字段、强调色');
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3000);
let panel = await opPanels();
let antField = panel.cells.find(item => /^天线/.test(item.text)) || null;
console.log('成功反馈', JSON.stringify({note: panel.note, cls: panel.noteClass, antField}));
verdict('3b-1 切换成功后没有残留的红字',
    !/bad/.test(panel.noteClass) && !/失败|超时/.test(panel.note), {note: panel.note});
verdict('6a 20m 时「天线」字段显示当前波段上的天线',
    !!antField && /20m Yagi/.test(antField.text), {antField});
buttons = await antButtons();
const currentChip = buttons.filter(item => item.current);
verdict('7a-1 当前接通的按钮带 is-current 描边 + aria-pressed=true',
    currentChip.length === 1 && currentChip[0].id === 'ant-20' && currentChip[0].pressed === 'true'
    && /is-current/.test(currentChip[0].cls), {current: currentChip});
const cssText = newBodies['/css/op.css?v=1.6.10'];
verdict('7a-2 选中用强调色描边而不是红色',
    /\.op-antswitch-btn\.is-current\s*\{[^}]*outline: 2px solid var\(--accent\)/.test(cssText)
    && !/\.op-antswitch-btn\.is-current\s*\{[^}]*background:\s*var\(--red\)/.test(cssText), {});

/* ---------- 7b. band-mismatch 黄色 ---------- */
section('7b band-mismatch 黄色且不写「指令发送失败」');
commandResponses.length = 0;
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(2800);
panel = await opPanels();
console.log('mismatch 反馈', JSON.stringify({note: panel.note, cls: panel.noteClass,
    responses: commandResponses}));
verdict('7b-1 波段拦截是黄色提示且写明未下发',
    /该波段没有可用天线，未下发/.test(panel.note) && /op-antswitch-pending/.test(panel.noteClass)
    && !/(^|\s)bad(\s|$)/.test(panel.noteClass), {note: panel.note, cls: panel.noteClass});
verdict('7b-2 不再写「指令发送失败」', !/指令发送失败/.test(panel.note), {note: panel.note});
verdict('7b-3 服务端按 band-mismatch 拒绝（400）',
    commandResponses.some(item => item.status === 400), {responses: commandResponses});

/* ---------- 3a. 提示 30 秒过期 ---------- */
section('3a 提示 30 秒过期');
const mismatchAt = Date.now();
let expired = null;
for (let i = 0; i < 40; i += 1) {
    await page.waitForTimeout(1000);
    const now = await opPanels();
    if (!now.note) { expired = {elapsed: Date.now() - mismatchAt}; break; }
}
console.log('过期观察', JSON.stringify(expired));
verdict('3a-1 黄/红提示 30 秒后自动撤掉',
    !!expired && expired.elapsed >= 25000 && expired.elapsed <= 42000,
    expired || {note: '未在 40s 内消失'});

/* ---------- 4a. 常驻「已回执·未回读」 ---------- */
section('4a 常驻「已回执·未回读」');
await page.click('[data-op-ant-route="ant-c5"]');
await page.waitForTimeout(2500);
await page.reload({waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {timeout: 30000});
await page.waitForTimeout(3000);
const samples = [];
for (let i = 0; i < 4; i += 1) {
    const view = await opPanels();
    samples.push({note: view.note, cls: view.noteClass});
    await page.waitForTimeout(1600);
}
console.log('常驻提示采样', JSON.stringify(samples));
verdict('4a-1 ACK-only 路线常驻显示「已回执·未回读」',
    samples.every(item => /已回执·未回读/.test(item.note)), {samples});
const ackSwitchView = ((await snapshot()).body.switches || {})['sw-c5-ack'] || {};
verdict('4a-2 服务端口径一致（state=acked、verified=false）',
    ackSwitchView.state === 'acked' && ackSwitchView.verified === false,
    {state: ackSwitchView.state, verified: ackSwitchView.verified});

/* ---------- 夹具：换成可回读的手动矩阵（席位 1） ---------- */
section('夹具：席位 1 换成手动矩阵（写 verified ports）');
for (const id of ['radio-c5', 'sw-c5-ack', 'ant-c5', 'radio-c5m', 'mx-c5', 'ant-c5m']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
console.log('radio-c5m', (await saveDevice({
    id: 'radio-c5m', name: 'Radio C5M', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
console.log('mx-c5', (await saveDevice({
    id: 'mx-c5', name: '手动矩阵', type: 'matrix', bands: '', access_method: 'none',
    config: {in_count: '1', out_count: '2', pulse_ms: '100'}, access: {}
})).status);
console.log('ant-c5m', (await saveDevice({id: 'ant-c5m', name: 'C5M 20m', type: 'antenna', bands: '20m'})).status);
console.log('link radio-c5m -> mx-c5',
    (await saveLink({a_device: 'radio-c5m', a_port: 'out', b_device: 'mx-c5', b_port: 'in1'})).status);
console.log('link mx-c5:out1 -> ant-c5m',
    (await saveLink({a_device: 'mx-c5', a_port: 'out1', b_device: 'ant-c5m', b_port: 'in'})).status);
await page.waitForTimeout(3000);

/* ---------- 3b/3c：失败红字 → 新回读立即撤掉 ---------- */
section('3c 有新回读后旧红字立即撤掉');
console.log('stop relay', stopRelay());
await page.waitForTimeout(800);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3000);
const redPanel = await opPanels();
console.log('失败反馈', JSON.stringify({note: redPanel.note, cls: redPanel.noteClass}));
verdict('3c-1 设备不可达时给出红色失败提示',
    /指令发送失败/.test(redPanel.note) && /(^|\s)bad(\s|$)/.test(redPanel.noteClass),
    {note: redPanel.note, cls: redPanel.noteClass});
startRelay();
await page.waitForTimeout(1200);
/* 用 API 下发一条会写 verified ports 的切换（手动矩阵），界面只靠快照对账 */
const manualRoute = await command('ant-c5m', {command: 'route', device_id: 'ant-c5m'}, 'S1');
console.log('manual route', manualRoute.status, JSON.stringify(manualRoute.body));
let cleared = null;
for (let i = 0; i < 12; i += 1) {
    await page.waitForTimeout(1200);
    const now = await opPanels();
    if (!now.note) { cleared = {note: now.note, cls: now.noteClass}; break; }
}
const mxView = ((await snapshot()).body.switches || {})['mx-c5'] || {};
const seatView = ((((await snapshot()).body.ownership || {}).by_seat) || {}).S1 || {};
console.log('回读后', JSON.stringify({cleared, mx: {state: mxView.state, verified: mxView.verified},
    confirmed: (seatView.ant_switch || {}).confirmed, unconfirmed: (seatView.ant_switch || {}).unconfirmed}));
verdict('3c-2 新的回读确认后旧红字立即撤掉（不用等 30 秒）', !!cleared, {cleared});
verdict('4b 回读确认后不再显示「已回执·未回读」',
    mxView.verified === true && (seatView.ant_switch || {}).unconfirmed === false
    && !/未回读/.test((await opPanels()).note),
    {mxState: mxView.state, unconfirmed: (seatView.ant_switch || {}).unconfirmed});

/* ---------- 6b / 6c：表外与波段不匹配 ---------- */
section('6b / 6c「天线」字段 -- 与原因');
await sendFreq(27500);
await page.waitForTimeout(3500);
panel = await opPanels();
let oobCell = panel.cells.find(item => /^天线/.test(item.text)) || null;
console.log('表外', JSON.stringify({cell: oobCell, band: panel.cells[0]}));
verdict('6b 表外频率时「天线」为 -- 并说明原因',
    !!oobCell && /^天线\s*--/.test(oobCell.text) && /当前频率不在已知波段内/.test(oobCell.title), {oobCell});

await sendFreq(14020);
await page.waitForTimeout(3000);
const select6 = await command('matrix-1', {command: 'select', port: 'in1', outlet: 'out2'}, 'S1');
console.log('select 6m', select6.status, JSON.stringify(select6.body.error || ''));
await page.waitForTimeout(3500);
panel = await opPanels();
let mismatchCell = panel.cells.find(item => /^天线/.test(item.text)) || null;
console.log('波段不匹配', JSON.stringify(mismatchCell));
verdict('6c 当前波段没有覆盖天线时「天线」为 -- 并给原因',
    !!mismatchCell && /^天线\s*--/.test(mismatchCell.text)
    && /该频段没有本席位可达的天线/.test(mismatchCell.title), {mismatchCell});
await command('matrix-1', {command: 'select', port: 'in1', outlet: 'out1'}, 'S1');
await page.waitForTimeout(1500);

/* ---------- 5. 未绑席位 ---------- */
section('5 未绑席位：天线卡仍显示并提示缺哪一步');
const devices = ((await snapshot()).body.devices || []);
const radios = devices.filter(device => device.type === 'radio');
const savedSeats = radios.map(radio => ({id: radio.id, seat: String((radio.config || {}).seat || '')}));
for (const radio of radios) {
    await saveDevice({id: radio.id, name: radio.name, type: radio.type, bands: Array.isArray(radio.bands) ? radio.bands.join(',') : (radio.bands || ''),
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
    const card = host ? host.closest('.op-card, .op-device-card, section') : null;
    return {exists: !!host, text: host ? host.textContent.replace(/\s+/g, ' ').trim() : '',
        hidden: host ? !!host.closest('.hidden') : true,
        cardHidden: card ? !!card.closest('.hidden') : null};
});
console.log('未绑席位天线卡', JSON.stringify(unbound));
verdict('5a 有电台但未填席位号时天线卡仍显示', unbound.exists && !unbound.hidden, {unbound});
verdict('5b 卡内写清缺的那一步（选席位 + 计算机名/型号）',
    /电台还没有绑定席位号/.test(unbound.text) && /计算机名/.test(unbound.text),
    {text: unbound.text.slice(0, 160)});
await page.screenshot({path: EVIDENCE + '/cand5-unbound.png'});
for (const item of savedSeats) {
    if (!item.seat) continue;
    const radio = ((await snapshot()).body.devices || []).find(device => device.id === item.id);
    if (!radio) continue;
    await saveDevice({id: radio.id, name: radio.name, type: radio.type, bands: Array.isArray(radio.bands) ? radio.bands.join(',') : (radio.bands || ''),
        access_method: radio.access_method, config: Object.assign({}, radio.config || {}, {seat: item.seat})});
}
await page.waitForTimeout(1500);

/* ---------- 5c. 设备页文案与下拉说明 ---------- */
section('5c 设备页文案与下拉说明');
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await selectNode('radio-1');
await page.waitForTimeout(1500);
const seatLabels = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl');
    if (!box) return {options: [], notes: ''};
    const select = [...box.querySelectorAll('select')].find(item =>
        [...item.options].some(option => /未绑定|Unbound/.test(option.textContent)));
    return {
        options: select ? [...select.options].map(option => option.textContent.trim()) : [],
        notes: box.textContent.replace(/\s+/g, ' ').trim()
    };
});
console.log('席位下拉', JSON.stringify(seatLabels.options));
verdict('5c-1 席位下拉不再写「自动新建席位 / 自动绑定」',
    seatLabels.options.some(text => /请选定席位号/.test(text))
    && !seatLabels.options.some(text => /自动绑定|自动新建/.test(text)), {options: seatLabels.options});
const formText = seatLabels.notes;
verdict('5c-2 日志软件说明不再承诺自动绑定席位',
    !/自动绑定/.test(formText), {snippet: formText.slice(0, 200)});

console.log('\n浏览器 console error', JSON.stringify(errors.slice(0, 8)));
verdict('X 全站无模块/脚本错误',
    errors.filter(text => /does not provide an export|Failed to fetch dynamically/.test(text)).length === 0,
    {errors: errors.slice(0, 5)});

await page.screenshot({path: EVIDENCE + '/cand5-devices.png'});
fs.writeFileSync(EVIDENCE + '/cand5-ui.json', JSON.stringify({results, errors}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
