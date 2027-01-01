// 3105822 定向复验：正常设备 1–2 秒内 verified + 绿色；不匹配/静默仍黄字；括号文案一致；回归。
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18840');
await new Promise(resolve => ctl.on('connect', resolve));
const setPorts = (id, value) => ctl.publish('e2e/pv/' + id + '/control', JSON.stringify(value ? {in: value} : {}));

/* ---------- 回归：版本位 ---------- */
const NEW = ['/js/pages/op-page.mjs?v=2.4.46', '/js/main.mjs?v=2.4.46', '/js/i18n.js?v=2.4.36',
    '/css/op.css?v=1.6.12'];
const bodies = {};
for (const url of NEW) bodies[url] = await (await fetch(BASE + url)).text();
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('R1 版本位 main/op-page 2.4.46、i18n 2.4.36、op.css 1.6.12',
    indexHtml.includes('js/main.mjs?v=2.4.46') && indexHtml.includes('js/i18n.js?v=2.4.36')
    && indexHtml.includes('css/op.css?v=1.6.12'), {});
verdict('R2 新版本位后是本次改动',
    bodies['/js/pages/op-page.mjs?v=2.4.46'].includes('antSwitchMismatch')
    && bodies['/js/i18n.js?v=2.4.36'].includes('回读位置仍为 {pos}'), {});

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['radio-f', 'sw-f', 'ant-f1', 'ant-f2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
setPorts('sw-f', 'ant2');
await delay(600);
console.log('radio-f', (await saveDevice({id: 'radio-f', name: 'Radio F', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '7', computer: 'PC-F', model: 'IC-7610'}, access: {}})).status);
console.log('sw-f', (await saveDevice({
    id: 'sw-f', name: 'F 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18840, topic_prefix: 'e2e/pv/sw-f', poll_interval_ms: 500,
            timeout_ms: 900},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 4000}
    }
})).status);
console.log('ant-f1', (await saveDevice({id: 'ant-f1', name: 'F 20m', type: 'antenna', bands: '20m'})).status);
console.log('ant-f2', (await saveDevice({id: 'ant-f2', name: 'F 40m', type: 'antenna', bands: '40m'})).status);
console.log('link radio-f -> sw-f',
    (await saveLink({a_device: 'radio-f', a_port: 'out', b_device: 'sw-f', b_port: 'in'})).status);
console.log('link sw-f:ant1 -> ant-f1',
    (await saveLink({a_device: 'sw-f', a_port: 'ant1', b_device: 'ant-f1', b_port: 'in'})).status);
console.log('link sw-f:ant2 -> ant-f2',
    (await saveLink({a_device: 'sw-f', a_port: 'ant2', b_device: 'ant-f2', b_port: 'in'})).status);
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
const probe = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    const station = document.querySelector('#opStationNote');
    return {text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: note ? note.className : '', opacity: note ? getComputedStyle(note).opacity : null,
        station: station ? station.textContent.replace(/\s+/g, ' ').trim() : '',
        stationCls: station ? station.className : ''};
});
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1600);
await sendFreq(14020, {station: 'PC-F', radioNr: '7', opCall: 'BG7TV'});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(2200);
await page.selectOption('#opSeat', 'S7');
await page.waitForTimeout(2500);

/* 先切到 ant-f2（回读 ant2）建立通路，再点 ant-f1（回读 ant1）制造跳变 */
await page.click('[data-op-ant-route="ant-f2"]');
await page.waitForTimeout(3500);

/* ---------- 1. 正常设备：1–2 秒 verified + 绿色 ---------- */
section('1 正常设备 1–2 秒确认');
setPorts('sw-f', 'ant1');
await delay(1200);
const clickAt = Date.now();
await page.click('[data-op-ant-route="ant-f1"]');
let verifiedAt = null;
let greenAt = null;
let greenText = '';
const track = [];
for (let i = 0; i < 90; i += 1) {
    await delay(100);
    const snap = (await snapshot()).body;
    const sw = (snap.switches || {})['sw-f'] || {};
    const elapsed = Date.now() - clickAt;
    if (!verifiedAt && sw.verified === true) verifiedAt = elapsed;
    const view = await probe();
    if (!greenAt && /已切换到/.test(view.text)) { greenAt = elapsed; greenText = view.text; }
    if (greenAt) track.push({t: elapsed - greenAt, text: view.text.slice(0, 16), opacity: Number(view.opacity)});
    if (verifiedAt && greenAt && elapsed > 8600) break;
}
console.log('确认耗时', JSON.stringify({verifiedAt, greenAt, greenText}));
verdict('1a 点击后 1–2 秒内 verified', verifiedAt !== null && verifiedAt <= 2500, {verifiedAt});
verdict('1b 同步出绿色「已切换到 F 20m」', !!greenAt && /已切换到 F 20m/.test(greenText) && greenAt <= 2500,
    {greenAt, greenText});
const g3 = track.find(item => item.t >= 3000);
const g7 = track.find(item => item.t >= 7000);
verdict('1c 绿色保留约 6 秒后淡出', !!g3 && g3.opacity >= 0.5 && !!g7
    && (g7.opacity <= 0.3 || !/已切换到/.test(track[track.length - 1].text)),
    {g3, last: track[track.length - 1]});

/* ---------- 2 / 3. 不匹配：黄字 + 括号回读位置，无绿色 ---------- */
section('2 / 3 不匹配时黄字与括号文案');
for (let i = 0; i < 60; i += 1) {
    await page.waitForTimeout(200);
    if (!(await probe()).text) break;
}
setPorts('sw-f', 'ant2');
await delay(1200);
await page.click('[data-op-ant-route="ant-f1"]');
let misGreen = false;
const misTrack = [];
for (let i = 0; i < 70; i += 1) {
    await page.waitForTimeout(100);
    const view = await probe();
    if (/已切换到/.test(view.text)) misGreen = true;
    if (i % 10 === 0) misTrack.push({t: i * 100, note: view.text.slice(0, 34), cls: view.cls,
        station: view.station.slice(0, 34)});
}
const last = await probe();
console.log('不匹配曲线', JSON.stringify(misTrack));
console.log('两侧', JSON.stringify({ant: last.text, station: last.station, cls: last.stationCls}));
verdict('2a 不匹配不出绿色', !misGreen, {green: misGreen});
verdict('2b 黄字写明「回读位置仍为 …」', /回读位置仍为/.test(last.text), {note: last.text});
verdict('2c 同周期内保持黄色 pending 样式', /op-antswitch-pending/.test(last.cls), {cls: last.cls});
verdict('3a 电台卡与天线区括号文案一致',
    last.station.replace(/^.*?（/, '').trim() === last.text.replace(/^.*?（/, '').trim()
    && /回读位置仍为/.test(last.station), {ant: last.text, station: last.station});

/* ---------- 4. 回归 ---------- */
section('4 回归');
await page.selectOption('#opSeat', 'S1');
await page.waitForTimeout(2200);
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(2500);
const mismatch = await probe();
verdict('R3 band-mismatch 黄色、不写失败',
    /该波段没有可用天线，未下发/.test(mismatch.text) && /op-antswitch-pending/.test(mismatch.cls)
    && !/指令发送失败/.test(mismatch.text), {note: mismatch.text});
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
await page.waitForTimeout(900);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(2200);
const red = await probe();
verdict('R4 继电器停掉后出现红色失败提示', /指令发送失败/.test(red.text) && /(^|\s)bad(\s|$)/.test(red.cls),
    {note: red.text, cls: red.cls});
const child = spawn('node', ['relay.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
child.unref();
await page.waitForTimeout(2500);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3800);
const ok = await probe();
verdict('R5 成功切换后旧红字不再残留', !/(^|\s)bad(\s|$)/.test(ok.cls) && !/失败/.test(ok.text),
    {note: ok.text, cls: ok.cls});
await sendFreq(27500);
await page.waitForTimeout(3500);
const oob = await page.evaluate(() => {
    const cell = [...document.querySelectorAll('.op-station-meta-cell')]
        .find(item => (item.querySelector('span') || {}).textContent === '天线');
    const b = cell ? cell.querySelector('b') : null;
    return b ? {value: b.textContent, title: b.getAttribute('title') || ''} : null;
});
verdict('R6 表外「天线」为 -- 且给原因', !!oob && oob.value === '--'
    && /当前频率不在已知波段内/.test(oob.title), {oob});
await sendFreq(14020);
await page.waitForTimeout(1500);

await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="radio-f"]', {timeout: 30000});
await page.click('#devNew');
await page.waitForSelector('#devTypeMenu [data-new-type="switch"]', {state: 'visible', timeout: 10000});
await page.click('#devTypeMenu [data-new-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});
await page.selectOption('#devFormEl [name="access_method"]', 'custom');
await page.waitForTimeout(400);
await page.selectOption('#devFormEl [name="custom_protocol"]', 'mqtt');
await page.waitForTimeout(400);
await page.selectOption('#devFormEl [name="custom_preset"]', 'dx-json-switch');
await page.waitForTimeout(700);
const ackBox = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? box.checked : null;
});
verdict('R7 预设默认勾选 ACK', ackBox === true, {checked: ackBox});
await page.click('#devInspectorClose');
const ant70 = await saveDevice({id: 'ant-310-70', name: '70', type: 'antenna', bands: '70cm,2m'});
const bad70 = await saveDevice({id: 'ant-310-bad', name: 'bad', type: 'antenna', bands: '70 centimeters'});
verdict('R8 70cm 保存成功、非法写法仍拒', ant70.status === 201 && bad70.status === 400
    && bad70.body.error === 'invalid-band', {bad: bad70.body.error});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-310-70'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-310-bad'}});

/* 回执不清零 */
for (const id of ['sw-310-val']) await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
await saveDevice({
    id: 'sw-310-val', name: '310 读数', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'}, access: {
        protocol: 'mqtt', connection: {host: '127.0.0.1', port: 18836, topic_prefix: 'e2e/c5/val',
            poll_interval_ms: 600, timeout_ms: 800}, presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'position', label: '口位', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.position'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}}
        ]
    }
});
let before = null;
for (let i = 0; i < 20; i += 1) {
    await delay(600);
    const snap = await snapshot();
    const values = (((snap.body.customs || {})['sw-310-val'] || {}).values) || {};
    if (values.out_count === 4 && values.position === 2) { before = values; break; }
}
await delay(2500);
const after = (((await snapshot()).body.customs || {})['sw-310-val'] || {}).values || {};
verdict('R9 回执帧不清零读数', before !== null && after.out_count === 4 && after.position === 2,
    {before, after});

await page.screenshot({path: EVIDENCE + '/cand11-op.png'});
fs.writeFileSync(EVIDENCE + '/cand11-ui.json', JSON.stringify({results, track, misTrack}, null, 2));
await browser.close();
ctl.end();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
