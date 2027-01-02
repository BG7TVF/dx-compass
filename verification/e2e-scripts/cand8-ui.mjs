// b9a6dca 发版前复验（浏览器）：
//  1) 回读确认后绿色「已切换到 {天线名}」，约 6 秒淡出
//  2) 「已回执·未回读」在同一刷新周期内消失（350/700ms 补刷）
//  3) 设备属性面板与 OP 统一叫「所属席位」
//  4) 静默设备：电台卡黄色「已发送，设备未回执（命令可能已执行）」
//  5) 回归：版本位、band-mismatch 黄色、旧红字撤销、表外 --、预设 ACK、拖动、删除
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, snapshot, delay, section} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const start = (file) => {
    const child = spawn('node', [file], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
    child.unref();
};
const kill = (pattern) => {
    try { execSync('pkill -9 -x -f "node ' + pattern + '"'); return true; } catch (error) { return false; }
};

await login();

/* ---------- 5. 版本位 ---------- */
const NEW = ['/js/main.mjs?v=2.4.44', '/js/pages/op-page.mjs?v=2.4.44', '/js/i18n.js?v=2.4.35',
    '/css/op.css?v=1.6.12', '/js/pages/devices-page.mjs?v=2.4.17'];
const OLD = ['/js/pages/op-page.mjs?v=2.4.43', '/js/i18n.js?v=2.4.34', '/css/op.css?v=1.6.11'];
const bodies = {};
for (const url of NEW) bodies[url] = await (await fetch(BASE + url)).text();
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('5a 入口版本位（main 2.4.44 / i18n 2.4.35 / op.css 1.6.12）',
    indexHtml.includes('js/main.mjs?v=2.4.44') && indexHtml.includes('js/i18n.js?v=2.4.35')
    && indexHtml.includes('css/op.css?v=1.6.12'), {});
verdict('5b 新版本位后是本次改动',
    bodies['/js/pages/op-page.mjs?v=2.4.44'].includes('scheduleDeviceFollowUp')
    && bodies['/js/i18n.js?v=2.4.35'].includes('已切换到 {name}')
    && bodies['/css/op.css?v=1.6.12'].includes('op-note-fade'), {});
const oldBodies = {};
for (const url of OLD) oldBodies[url] = await (await fetch(BASE + url)).text();
verdict('5c 旧版本位取不到旧内容',
    oldBodies['/js/pages/op-page.mjs?v=2.4.43'].includes('scheduleDeviceFollowUp')
    && oldBodies['/js/i18n.js?v=2.4.34'].includes('已切换到 {name}')
    && oldBodies['/css/op.css?v=1.6.11'].includes('op-note-fade'), {});

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['sw-d6-val', 'ant-d6', 'sw-d8', 'ant-d8', 'matrix-drag', 'ant-drag', 'ant-del']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
start('broker8.mjs');
await delay(2000);
console.log('sw-d8', (await saveDevice({
    id: 'sw-d8', name: 'D8 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '2'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18838, topic_prefix: 'e2e/rb', poll_interval_ms: 600, timeout_ms: 900},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
    }
})).status);
console.log('ant-d8', (await saveDevice({id: 'ant-d8', name: 'D8 20m', type: 'antenna', bands: '20m'})).status);
console.log('link radio-d6 -> sw-d8',
    (await saveLink({a_device: 'radio-d6', a_port: 'out', b_device: 'sw-d8', b_port: 'in'})).status);
console.log('link sw-d8:ant1 -> ant-d8',
    (await saveLink({a_device: 'sw-d8', a_port: 'ant1', b_device: 'ant-d8', b_port: 'in'})).status);
console.log('matrix-drag', (await saveDevice({
    id: 'matrix-drag', name: '拖拽矩阵', type: 'matrix', bands: '',
    config: {in_count: '1', out_count: '2', pulse_ms: '100',
        relay_url: 'http://127.0.0.1:18841/out', channels: {'in1:out1': 1, 'in1:out2': 2}}, access: {}
})).status);
console.log('ant-drag', (await saveDevice({id: 'ant-drag', name: '拖拽天线', type: 'antenna', bands: '12m'})).status);
console.log('ant-del', (await saveDevice({id: 'ant-del', name: '待删天线', type: 'antenna', bands: '30m'})).status);
await delay(2500);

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
const noteView = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    if (!note) return {text: '', cls: '', opacity: null};
    const style = getComputedStyle(note);
    return {text: note.textContent.replace(/\s+/g, ' ').trim(), cls: note.className,
        opacity: style.opacity, animation: style.animationName, color: style.color};
});
async function menu(view) {
    await page.click('#btnMenu');
    const button = await page.waitForSelector(view, {state: 'visible', timeout: 15000});
    await button.click();
    await page.waitForTimeout(1200);
}

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2000);
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key]', {timeout: 30000});
await page.click('#devZoomReset');
await page.waitForTimeout(900);

/* ---------- 3. 所属席位 ---------- */
section('3 席位说法统一');
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="radio-d6"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1400);
const formLabels = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl');
    return box ? [...box.querySelectorAll('label, .dev-field-label, span')]
        .map(el => el.textContent.trim()).filter(Boolean) : [];
});
console.log('设备页字段标签', JSON.stringify(formLabels.slice(0, 20)));
verdict('3a 设备属性面板写「所属席位」', formLabels.includes('所属席位'), {labels: formLabels.slice(0, 12)});
verdict('3b 不再写「已配置席位」', !formLabels.some(text => /已配置席位/.test(text)), {});
const opSeatLabel = await page.evaluate(async () => {
    const text = await (await fetch('/js/i18n.js?v=2.4.35')).text();
    return (text.match(/'dev\.form\.seat': '[^']*'/g) || []).slice(0, 1);
});
verdict('3c OP 侧标签同样是「所属席位」', opSeatLabel.some(line => /所属席位/.test(line)), {opSeatLabel});

/* ---------- 5. 预设 ACK / 拖动 / 删除 ---------- */
section('5 回归：预设 ACK、拖动、删除');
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
    return box ? box.checked : null;
});
verdict('5d 预设默认勾选 ACK', ackBox === true, {checked: ackBox});
await page.click('#devInspectorClose');
await page.waitForTimeout(500);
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
let dragged = false;
if (rects.from && rects.to) {
    await page.mouse.move(rects.from.x, rects.from.y);
    await page.mouse.down();
    await page.mouse.move(rects.to.x, rects.to.y, {steps: 14});
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    dragged = true;
}
const links = ((await snapshot()).body.rf || {}).links || [];
verdict('5e 端口拖拽建线', dragged && links.some(link =>
    [link.a_device, link.b_device].includes('matrix-drag') && [link.a_device, link.b_device].includes('ant-drag')),
    {links: links.length});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="ant-del"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(900);
await page.click('#devDelete');
await page.waitForTimeout(500);
await page.click('#modalOk');
await page.waitForTimeout(1500);
const deleted = !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del');
verdict('5f 删除设备（确认框→设备消失）', deleted, {});

/* ---------- OP：20m ---------- */
section('OP：席位 1（20m）');
await sendFreq(14020);
await menu('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3000);
const chips = await page.evaluate(() => [...document.querySelectorAll('[data-op-ant-route]')]
    .map(item => item.dataset.opAntRoute));
console.log('天线', JSON.stringify(chips));

/* ---------- 1 / 2. 绿色「已切换到 X」+ 已回执提示快速消失 ---------- */
section('1 / 2 回读确认后的绿色提示');
const before = await noteView();
console.log('点击前', JSON.stringify(before));
const t0 = Date.now();
await page.click('[data-op-ant-route="ant-d8"]');
const track = [];
let ackSeenAt = null;
let greenAt = null;
let greenText = '';
for (let i = 0; i < 70; i += 1) {
    await page.waitForTimeout(100);
    const view = await noteView();
    const elapsed = Date.now() - t0;
    track.push({t: elapsed, text: view.text.slice(0, 26), cls: view.cls, opacity: view.opacity});
    if (!ackSeenAt && /已回执·未回读/.test(view.text)) ackSeenAt = elapsed;
    if (!greenAt && /已切换到/.test(view.text)) { greenAt = elapsed; greenText = view.text; }
    if (greenAt && elapsed > 7200) break;
}
console.log('时间线（抽样）', JSON.stringify(track.filter((_, i) => i % 7 === 0)));
console.log('ackSeenAt', ackSeenAt, 'greenAt', greenAt, 'text', greenText);
verdict('1a 回读确认后出现绿色「已切换到 X」', !!greenAt && /已切换到 D8 20m/.test(greenText),
    {greenAt, greenText});
const greenSamples = track.filter(item => /已切换到/.test(item.text));
const goodCls = greenSamples.some(item => /good/.test(item.cls));
const stillVisibleAt4s = greenSamples.filter(item => item.t >= 3800 && item.t <= 4600 && Number(item.opacity) > 0.2);
console.log('绿色样本', JSON.stringify({count: greenSamples.length, goodCls,
    at4s: stillVisibleAt4s.slice(0, 2)}));
verdict('1b 提示是绿色 good 态且不是一闪就没（4 秒时仍可见）',
    goodCls && stillVisibleAt4s.length > 0, {at4s: stillVisibleAt4s.slice(0, 2)});
const atEnd = track[track.length - 1];
verdict('1c 约 6 秒后淡出/撤掉', !!atEnd && atEnd.t >= 6000
    && (!/已切换到/.test(atEnd.text) || Number(atEnd.opacity) < 0.3), {end: atEnd});
verdict('2a 「已回执·未回读」在同一刷新周期内消失（≤2 秒）',
    ackSeenAt !== null && greenAt !== null && (greenAt - ackSeenAt) <= 2000,
    {ackSeenAt, greenAt, gap: ackSeenAt !== null && greenAt !== null ? greenAt - ackSeenAt : null});

/* ---------- 5. band-mismatch 黄色 ---------- */
section('5 band-mismatch 黄色');
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(3000);
const mismatch = await noteView();
verdict('5g band-mismatch 走黄色提示、不写失败',
    /该波段没有可用天线，未下发/.test(mismatch.text) && /op-antswitch-pending/.test(mismatch.cls)
    && !/指令发送失败/.test(mismatch.text), {note: mismatch.text, cls: mismatch.cls});

/* ---------- 5. 表外 -- ---------- */
section('5 表外「天线」--');
await sendFreq(27500);
await page.waitForTimeout(4000);
const antCell = await page.evaluate(() => {
    const cell = [...document.querySelectorAll('.op-station-meta-cell')]
        .find(item => (item.querySelector('span') || {}).textContent === '天线');
    if (!cell) return null;
    const b = cell.querySelector('b');
    return {value: b ? b.textContent : '', title: b ? (b.getAttribute('title') || '') : ''};
});
verdict('5h 表外频率「天线」为 -- 且给原因',
    !!antCell && antCell.value === '--' && /当前频率不在已知波段内/.test(antCell.title), {antCell});
await sendFreq(14020);
await page.waitForTimeout(2000);

/* ---------- 5. 旧红字撤销 ---------- */
section('5 旧红字撤销');
kill('relay.mjs');
await page.waitForTimeout(800);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(2500);
const red = await noteView();
verdict('5i 继电器停掉后出现红色失败提示', /指令发送失败/.test(red.text) && /(^|\s)bad(\s|$)/.test(red.cls),
    {note: red.text, cls: red.cls});
start('relay.mjs');
await page.waitForTimeout(2500);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(4000);
const afterOk = await noteView();
verdict('5j 成功切换后旧红字不再残留', !/(^|\s)bad(\s|$)/.test(afterOk.cls) && !/失败/.test(afterOk.text),
    {note: afterOk.text, cls: afterOk.cls});

/* ---------- 4. 静默设备：电台卡黄色未回执 ---------- */
section('4 静默设备未回执');
start('broker7.mjs');
await delay(2000);
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S2', enabled: true, operator: 'BG7TV'}});
await sendFreq(14020, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
await page.waitForTimeout(2500);
await sendFreq(7050, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
let lastS2 = null;
for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(1000);
    const snap = (await snapshot()).body;
    lastS2 = (((((snap.band_link || {}).seats) || {}).S2 || {}).last) || null;
    if (lastS2 && lastS2.reason === 'unacked') break;
}
console.log('S2 last', JSON.stringify(lastS2));
const seatOptions = await page.evaluate(() => [...document.querySelectorAll('#opSeat option')]
    .map(option => option.value));
if (seatOptions.includes('S2')) {
    await page.selectOption('#opSeat', 'S2');
    await page.waitForTimeout(3000);
}
const card = await page.evaluate(() => {
    const notes = [...document.querySelectorAll('.op-station-note, .op-device-result, .op-bottom-note')]
        .map(el => ({text: el.textContent.replace(/\s+/g, ' ').trim(), cls: el.className}));
    const body = document.querySelector('#opStationBody');
    return {notes, body: body ? body.textContent.replace(/\s+/g, ' ').trim().slice(0, 400) : ''};
});
console.log('席位 2 卡片', JSON.stringify({notes: card.notes, body: card.body.slice(0, 240)}));
verdict('4a 联动结果为 unacked', !!lastS2 && lastS2.reason === 'unacked', {last: lastS2});
verdict('4b 电台卡写「已发送，设备未回执（命令可能已执行）」',
    card.notes.some(item => /已发送，设备未回执（命令可能已执行）/.test(item.text))
    || /已发送，设备未回执/.test(card.body), {notes: card.notes});
verdict('4c 不再写「切换命令下发失败」', !/切换命令下发失败/.test(card.body)
    && !card.notes.some(item => /切换命令下发失败/.test(item.text)), {body: card.body.slice(0, 200)});
await page.screenshot({path: EVIDENCE + '/cand8-op.png'});
fs.writeFileSync(EVIDENCE + '/cand8-ui.json', JSON.stringify({results, track, lastS2, card}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
