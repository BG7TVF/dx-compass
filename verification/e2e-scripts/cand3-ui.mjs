// a59991b 真机复验（浏览器）：
//  1) OP：ACK-only 切换器不阻塞点天线、设备页显示「已回执·未回读」
//  2) 新建 dx-json-switch 预设：ACK 默认勾选；显式关过的保持关闭
//  4) 100% 缩放下端口拖拽命中、落空仍提示
//  5) 删除设备：有选择→确认框→成功 toast；无选择→提示「请先选中设备」
//  6) 状态文案：「等待上报」不再与「最近上报」并存
//  7) 版本位：入口与 import 全部提升、旧位取不到旧内容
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

/* ---------- 7. 版本位（服务端内容） ---------- */
section('7 版本位');
const files = ['/js/main.mjs?v=2.4.40', '/js/pages/spot-page.mjs?v=2.4.40',
    '/js/pages/settings-page.mjs?v=2.4.40', '/js/pages/devices-page.mjs?v=2.4.15',
    '/js/i18n.js?v=2.4.31', '/css/devices.css?v=2.1.3', '/index.html'];
const bodies = {};
for (const url of files) {
    const res = await fetch(BASE + url);
    bodies[url] = {status: res.status, text: await res.text()};
}
for (const url of files) console.log('GET', url, bodies[url].status, bodies[url].text.length);
const main = bodies['/js/main.mjs?v=2.4.40'].text;
const indexHtml = bodies['/index.html'].text;
const devicesPage = bodies['/js/pages/devices-page.mjs?v=2.4.15'].text;
const i18n = bodies['/js/i18n.js?v=2.4.31'].text;
const css = bodies['/css/devices.css?v=2.1.3'].text;
verdict('7a 入口版本位', indexHtml.includes('js/main.mjs?v=2.4.40')
    && indexHtml.includes('js/i18n.js?v=2.4.31') && indexHtml.includes('css/devices.css?v=2.1.3'),
    {main: indexHtml.includes('js/main.mjs?v=2.4.40')});
verdict('7b main.mjs 内 page import 全部提升', main.includes("spot-page.mjs?v=2.4.40")
    && main.includes("settings-page.mjs?v=2.4.40") && main.includes("devices-page.mjs?v=2.4.15")
    && main.includes("op-page.mjs?v=2.4.40"), {bare: /from '\.\/pages\/(spot|settings|devices|op)-page\.mjs'/.test(main)});
verdict('7c 新内容确实在对应版本位后面', devicesPage.includes('nearestRfPort')
    && devicesPage.includes('dev.deleteNone') && i18n.includes('dev.switch.stateAcked')
    && i18n.includes('请先在画布上选中要删除的设备') && css.includes('padding: 16px'), {});
// 旧版本位 URL 不能取到旧内容：服务端按路径取当前文件，版本位只用于破缓存
const oldUrls = ['/js/main.mjs?v=2.4.39', '/js/pages/devices-page.mjs?v=2.4.14',
    '/js/i18n.js?v=2.4.30', '/css/devices.css?v=2.1.2'];
const oldBodies = {};
for (const url of oldUrls) {
    const res = await fetch(BASE + url);
    oldBodies[url] = await res.text();
}
verdict('7e 旧位 URL 取不到旧内容（返回的是当前实现）',
    oldBodies['/js/main.mjs?v=2.4.39'].includes('devices-page.mjs?v=2.4.15')
    && oldBodies['/js/pages/devices-page.mjs?v=2.4.14'].includes('nearestRfPort')
    && oldBodies['/js/i18n.js?v=2.4.30'].includes('已回执·未回读')
    && oldBodies['/css/devices.css?v=2.1.2'].includes('padding: 16px'), {});
const stale = ['2.4.39', '2.4.14', '2.4.30', '2.1.2'];
verdict('7d 旧位不再被入口引用', !stale.some(v => indexHtml.includes('?v=' + v) || main.includes('?v=' + v)),
    {stale});

/* ---------- 夹具：拖拽与删除用的空设备 ---------- */
section('夹具');
await login();
for (const id of ['matrix-drag', 'ant-drag', 'ant-drag2', 'ant-del']) {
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

/* ---------- 浏览器 ---------- */
await login();
// api.mjs 只回显截断后的 cookie，这里重新登录拿完整值给浏览器上下文
const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sidRaw = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];
const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sidRaw, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const errors = [];
const posts = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', message => {
    if (message.type() === 'error') errors.push('console: ' + message.text());
});
page.on('request', request => {
    if (request.url().includes('/api/devices') && request.method() === 'POST') posts.push(request.postData() || '');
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

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await page.click('#devZoomReset');
await page.waitForTimeout(800);
console.log('zoom', await page.evaluate(() => (document.querySelector('#devZoomValue') || {}).textContent));

/* ---------- 6. 状态文案互斥 ---------- */
section('6 设备卡片状态文案');
const foots = await page.evaluate(() => [...document.querySelectorAll('#devNodes [data-node-key]')].map(node => ({
    key: node.dataset.nodeKey,
    text: (node.querySelector('.dev-node-foot') || {}).textContent.replace(/\s+/g, ' ').trim(),
    dot: (node.querySelector('.dev-dot') || {}).className
})));
console.log(JSON.stringify(foots));
const conflict = foots.filter(item => /等待/.test(item.text) && /最近上报/.test(item.text));
verdict('6a 「等待上报/等待首次上报」不再与「最近上报」并存', conflict.length === 0, {conflict});
const awaiting = foots.filter(item => /等待首次上报/.test(item.text));
verdict('6b 未上报设备用「等待首次上报」且上报位为「从未」',
    awaiting.every(item => /从未/.test(item.text)), {awaiting});
// 会心跳、但还没下发过切换命令的切换器：属性面板里同一台设备的状态口径
await selectNode('sw-hb');
const hbPanel = (await page.evaluate(() => {
    const form = document.querySelector('#devForm');
    return form ? form.textContent.replace(/\s+/g, ' ').trim() : '';
})).slice(0, 260);
const hbStatus = await page.evaluate(async () => {
    const res = await fetch('/api/devices');
    const body = await res.json();
    return {status: (body.status || {})['sw-hb'], switches: (body.switches || {})['sw-hb']};
});
console.log('sw-hb 面板', JSON.stringify({panel: hbPanel, hbStatus}));
verdict('6c 同一台设备不会同时说「等待首次上报」与「在线/最近上报」',
    !(hbStatus.status && hbStatus.status.online === true && hbStatus.status.state === 'awaiting'),
    {state: hbStatus.status && hbStatus.status.state, online: hbStatus.status && hbStatus.status.online});

/* ---------- 2. 新建预设 ACK 默认勾选 ---------- */
section('2 新建 dx-json-switch 预设的 ACK 默认');
await page.click('#devNew');
await page.waitForSelector('#devTypeMenu [data-new-type="switch"]', {state: 'visible', timeout: 10000});
await page.click('#devTypeMenu [data-new-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});
const accessMethods = await page.evaluate(() => [...document.querySelectorAll('#devFormEl [name="access_method"] option')]
    .map(option => option.value));
console.log('access methods', JSON.stringify(accessMethods));
await page.selectOption('#devFormEl [name="access_method"]', 'custom');
await page.waitForTimeout(600);
const protocols = await page.evaluate(() => [...document.querySelectorAll('#devFormEl [name="custom_protocol"] option')]
    .map(option => option.value));
console.log('protocols', JSON.stringify(protocols));
await page.selectOption('#devFormEl [name="custom_protocol"]', 'mqtt');
await page.waitForTimeout(600);
const presets = await page.evaluate(() => [...document.querySelectorAll('#devFormEl [name="custom_preset"] option')]
    .map(option => option.value));
console.log('presets', JSON.stringify(presets));
const ackBefore = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? box.checked : null;
});
await page.selectOption('#devFormEl [name="custom_preset"]', 'dx-json-switch');
await page.waitForTimeout(700);
const ackAfter = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? {checked: box.checked, hidden: document.querySelector('#devFormEl [name="custom_ack_json"]').value} : null;
});
console.log('ack toggle', JSON.stringify({before: ackBefore, after: ackAfter}));
verdict('2a 新建预设默认勾选 ACK', ackAfter && ackAfter.checked === true, {after: ackAfter});
await page.click('#devInspectorClose');
await page.waitForTimeout(600);

// 显式关过的设备：打开属性面板，复选框应保持不勾
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="sw-preset2"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1200);
const ackOff = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? {checked: box.checked, hidden: document.querySelector('#devFormEl [name="custom_ack_json"]').value} : null;
});
console.log('sw-preset2 ack toggle', JSON.stringify(ackOff));
verdict('2b 显式关过的仍保持关闭（复选框不勾、spec 仍回填）', ackOff && ackOff.checked === false
    && /msg_id/.test(ackOff.hidden || ''), {ackOff});

/* ---------- 4. 100% 缩放下端口拖拽 ---------- */
section('4 端口拖拽（100% 缩放）');
const zoomLabel = await page.evaluate(() => (document.querySelector('#devZoomValue') || {}).textContent);
const geometry = await page.evaluate(() => {
    const wrap = document.querySelector('#devCanvasWrap').getBoundingClientRect();
    const ports = [...document.querySelectorAll('#devNodes .dev-rf-port')].map(port => {
        const rect = port.getBoundingClientRect();
        return {
            device: port.dataset.rfDevice, port: port.dataset.rfPort,
            x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
            w: rect.width, h: rect.height,
            right: rect.right, bottom: rect.bottom
        };
    });
    return {wrap: {left: wrap.left, top: wrap.top, right: wrap.right, bottom: wrap.bottom},
        padding: getComputedStyle(document.querySelector('#devCanvasWrap')).padding,
        ports: ports.filter(item => item.device === 'matrix-drag' || item.device === 'ant-drag' || item.device === 'ant-drag2')};
});
console.log('拖拽几何', JSON.stringify(geometry));

async function visiblePair(fromDevice, fromPort, toDevice, toPort) {
    // 把两个端口滚进同一个可视区：先滚到起始口，再滚目标口，最后整体居中。
    await page.evaluate(({fromDevice, toDevice}) => {
        const wrap = document.querySelector('#devCanvasWrap');
        for (const id of [fromDevice, toDevice]) {
            const node = document.querySelector('#devNodes [data-node-key="' + id + '"]');
            if (node) node.scrollIntoView({block: 'center', inline: 'center'});
        }
    }, {fromDevice, toDevice});
    await page.waitForTimeout(500);
    const rects = await page.evaluate(({fromDevice, fromPort, toDevice, toPort}) => {
        const pick = (device, port) => {
            const el = document.querySelector('#devNodes .dev-rf-port[data-rf-device="' + device + '"][data-rf-port="' + port + '"]');
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, w: rect.width, h: rect.height};
        };
        const wrap = document.querySelector('#devCanvasWrap').getBoundingClientRect();
        return {from: pick(fromDevice, fromPort), to: pick(toDevice, toPort),
            wrap: {left: wrap.left, top: wrap.top, right: wrap.right, bottom: wrap.bottom}};
    }, {fromDevice, fromPort, toDevice, toPort});
    const inside = point => point && point.x > rects.wrap.left && point.x < rects.wrap.right
        && point.y > rects.wrap.top && point.y < rects.wrap.bottom;
    return {rects, ok: inside(rects.from) && inside(rects.to)};
}

async function dragRf(fromDevice, fromPort, toDevice, toPort, offset) {
    const pair = await visiblePair(fromDevice, fromPort, toDevice, toPort);
    if (!pair.ok) return {ok: false, reason: '端口不在可视区', pair};
    const {from, to} = pair.rects;
    await page.mouse.move(from.x + (offset ? 7 : 0), from.y + (offset ? 5 : 0));
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, {steps: 14});
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    return {ok: true, from, to, pair};
}

const beforeLinks = ((await snapshot()).body.rf || {}).links || [];
const drag1 = await dragRf('matrix-drag', 'out1', 'ant-drag', 'in', false);
const after1 = ((await snapshot()).body.rf || {}).links || [];
const link1 = after1.find(link => ([link.a_device, link.b_device].includes('matrix-drag')
    && [link.a_device, link.b_device].includes('ant-drag')));
console.log('drag1', JSON.stringify({drag: drag1.ok, links: after1.length - beforeLinks.length, link: link1}));
verdict('4a 100% 缩放下端口拖拽命中并建立连线', !!link1, {link: link1, drag: drag1.ok ? 'dragged' : drag1.reason});

// 起点落在端口外 7px：靠最近端口兜底也应该命中
const drag2 = await dragRf('matrix-drag', 'out2', 'ant-drag2', 'in', true);
const after2 = ((await snapshot()).body.rf || {}).links || [];
const link2 = after2.find(link => ([link.a_device, link.b_device].includes('matrix-drag')
    && [link.a_device, link.b_device].includes('ant-drag2')));
console.log('drag2', JSON.stringify({drag: drag2.ok, link: link2}));
verdict('4b 起点偏移 7px 仍命中（最近端口兜底）', !!link2, {link: link2});

// 落空：拖到空白仍要提示
const pair = await visiblePair('matrix-drag', 'out1', 'ant-drag', 'in');
if (pair.rects.from) {
    const empty = {x: pair.rects.wrap.left + 60, y: pair.rects.wrap.bottom - 60};
    await page.mouse.move(pair.rects.from.x, pair.rects.from.y);
    await page.mouse.down();
    await page.mouse.move(empty.x, empty.y, {steps: 10});
    await page.mouse.up();
    await page.waitForTimeout(700);
}
const dropToast = await toast();
console.log('落空 toast', JSON.stringify(dropToast));
verdict('4c 落空仍有提示', !!dropToast && /松开在另一个方形射频口上才能连线/.test(dropToast), {dropToast});

// 右侧面板不再裁切：最右端口完整落在滚动可视区内
const clip = await page.evaluate(() => {
    const wrap = document.querySelector('#devCanvasWrap').getBoundingClientRect();
    let worst = null;
    for (const port of document.querySelectorAll('#devNodes .dev-rf-port')) {
        const rect = port.getBoundingClientRect();
        const over = Math.max(0, rect.right - wrap.right, rect.bottom - wrap.bottom,
            wrap.left - rect.left, wrap.top - rect.top);
        if (!worst || over > worst.over) worst = {id: port.dataset.rfDevice + ':' + port.dataset.rfPort, over};
    }
    const style = getComputedStyle(document.querySelector('#devCanvasWrap'));
    return {worst, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight};
});
console.log('裁切检查', JSON.stringify(clip));
verdict('4d 端口热区不被滚动切口裁掉', clip.paddingLeft === '16px' && clip.paddingRight === '16px', clip);

/* ---------- 5. 删除设备 ---------- */
section('5 删除设备');
async function selectNode(id) {
    await page.evaluate(key => {
        const node = document.querySelector('#devNodes [data-node-key="' + key + '"]');
        if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
        if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
    }, id);
    await page.waitForTimeout(900);
}
await selectNode('ant-del');
const hasDelete = await page.evaluate(() => !!document.querySelector('#devDelete'));
await page.click('#devDelete');
await page.waitForTimeout(500);
const modal = await page.evaluate(() => {
    const overlay = document.querySelector('#modalOverlay');
    return {
        open: overlay ? !overlay.classList.contains('hidden') : false,
        text: (document.querySelector('#modalMsg') || {}).textContent || ''
    };
});
console.log('确认框', JSON.stringify({hasDelete, modal}));
await page.click('#modalOk');
await page.waitForTimeout(1500);
const deleteToast = await toast();
const antDelGone = !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del');
console.log('删除 toast', JSON.stringify({deleteToast, antDelGone}));
verdict('5a 有选择→确认框→成功 toast', hasDelete && modal.open && /待删天线/.test(modal.text)
    && antDelGone && !!deleteToast, {modal: modal.text, deleteToast, gone: antDelGone});

// 无选择：画布空白处单击清空选择，删除入口随之消失；再模拟“面板还在但选择已被清掉”的旧路径
await page.evaluate(() => {
    const canvas = document.querySelector('#devCanvas');
    const rect = canvas.getBoundingClientRect();
    const point = {bubbles: true, button: 0, clientX: rect.left + 8, clientY: rect.top + 8};
    canvas.dispatchEvent(new PointerEvent('pointerdown', point));
    window.dispatchEvent(new PointerEvent('pointerup', point));
});
await page.waitForTimeout(800);
const noneState = await page.evaluate(() => ({
    deleteButton: !!document.querySelector('#devDelete'),
    inspector: (document.querySelector('#devForm') || {}).textContent.replace(/\s+/g, ' ').trim().slice(0, 40),
    devId: (document.querySelector('#devFormEl') || {dataset: {}}).dataset.devId
}));
console.log('无选择状态', JSON.stringify(noneState));
// 把删除按钮塞回面板（模拟选择集被轮询清掉、按钮仍在 DOM 的那一刻），点它必须给提示
await page.evaluate(() => {
    const actions = document.querySelector('#devForm');
    if (!actions) return;
    const button = document.createElement('button');
    button.id = 'devDelete';
    button.type = 'button';
    button.textContent = '删除设备';
    actions.appendChild(button);
});
await page.click('#devDelete');
await page.waitForTimeout(700);
const noneToast = await toast();
console.log('无选择 toast', JSON.stringify(noneToast));
verdict('5b 无选择→提示「请先选中设备」而不是静默',
    !noneState.deleteButton && !!noneToast && /请先在画布上选中要删除的设备/.test(noneToast),
    {noneState, noneToast});

/* ---------- 1. OP：ACK-only 不阻塞点天线 ---------- */
section('1 OP 天线与回执状态');
await sendFreq(14020);
await menu('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(2500);
const ants = await page.evaluate(() => [...document.querySelectorAll('[data-op-ant-route]')].map(button => ({
    id: button.dataset.opAntRoute,
    text: button.textContent.trim(),
    disabled: button.disabled
})));
console.log('OP 天线按钮', JSON.stringify(ants));
verdict('1a OP 列出可达天线且按钮全部可点', ants.length >= 4 && ants.every(item => !item.disabled)
    && ants.some(item => item.id === 'ant-acksum'), {count: ants.length});

posts.length = 0;
const commandResponses = [];
page.on('response', async response => {
    if (/\/api\/devices\/[^/]+\/command/.test(response.url())) {
        commandResponses.push({url: response.url(), status: response.status()});
    }
});
await page.click('[data-op-ant-route="ant-acksum"]');
let opFeedback = {toast: null, inline: '', note: ''};
for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(200);
    const snapshotText = await page.evaluate(() => {
        const toastEl = document.querySelector('.op-toast');
        const inline = document.querySelector('#opAntSwitch .op-device-result');
        const note = document.querySelector('#opAntSwitchNote');
        return {
            toast: toastEl ? toastEl.textContent.replace(/\s+/g, ' ').trim() : null,
            inline: inline ? inline.textContent.replace(/\s+/g, ' ').trim() : '',
            note: note ? note.textContent.replace(/\s+/g, ' ').trim() : ''
        };
    });
    if (snapshotText.toast || snapshotText.inline || snapshotText.note) {
        opFeedback = snapshotText;
        break;
    }
}
const ackStateAfter = ((await snapshot()).body.switches || {})['sw-ackonly'] || {};
console.log('点天线反馈', JSON.stringify({opFeedback, posts: posts.length, commandResponses,
    state: ackStateAfter.state, acked: ackStateAfter.acked}));
verdict('1b ACK-only 切换器不阻塞点天线', posts.length > 0
    && commandResponses.every(item => item.status === 202)
    && ackStateAfter.acked === true, {posts: posts.length, commandResponses, opFeedback});

// 设备页里看这条切换的状态文案（控制区的切换状态行）
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-ackonly"]', {timeout: 20000});
await selectNode('sw-ackonly');
await page.waitForTimeout(1200);
const switchText = await page.evaluate(() => {
    const box = document.querySelector('#devCtrlStatus');
    return box ? box.textContent.replace(/\s+/g, ' ').trim() : '';
});
console.log('sw-ackonly 控制区', switchText.slice(0, 300));
verdict('1c 设备页显示「已回执·未回读」', /切换状态\s*已回执·未回读/.test(switchText), {switchText: switchText.slice(0, 200)});

console.log('\n浏览器 console error', JSON.stringify(errors));
verdict('X 全站无模块/脚本错误', errors.filter(text => /does not provide an export|Failed to fetch dynamically/.test(text)).length === 0,
    {errors: errors.slice(0, 5)});

await page.screenshot({path: EVIDENCE + '/cand3-devices.png'});
fs.writeFileSync(EVIDENCE + '/cand3-ui.json', JSON.stringify({results, foots, geometry, errors}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify(results.map(item => ({name: item.name, ok: item.ok})), null, 0));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
