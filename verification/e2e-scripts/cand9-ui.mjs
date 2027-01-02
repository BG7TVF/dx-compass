// dee1425 发版前最终复验（浏览器 + API）：
//  1) 静默/无口位设备：保持 unverified，黄字「已发送，设备未回执」，不得绿色假成功
//  2) 口位与目标一致（手动切换器）→ verified + 绿色「已切换到 X」+ 约 6 秒淡出
//  3) 电台卡与天线区同一句未回执文案
//  4) 回归：版本位、未回读 1 秒内消失、席位叫法、band-mismatch、旧红字撤销、表外 --、预设 ACK、70cm、拖动、删除
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, snapshot, section, delay} from './api.mjs';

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
const kill = (file) => { try { execSync('pkill -9 -x -f "node ' + file + '"'); return true; } catch (e) { return false; } };

await login();

/* ---------- 4. 版本位 ---------- */
const NEW = ['/js/main.mjs?v=2.4.45', '/js/pages/op-page.mjs?v=2.4.45', '/js/i18n.js?v=2.4.36',
    '/css/op.css?v=1.6.12', '/js/pages/devices-page.mjs?v=2.4.17'];
const OLD = ['/js/pages/op-page.mjs?v=2.4.44', '/js/i18n.js?v=2.4.35'];
const bodies = {};
for (const url of NEW) bodies[url] = await (await fetch(BASE + url)).text();
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('4a 入口版本位（main 2.4.45 / i18n 2.4.36 / op.css 1.6.12）',
    indexHtml.includes('js/main.mjs?v=2.4.45') && indexHtml.includes('js/i18n.js?v=2.4.36')
    && indexHtml.includes('css/op.css?v=1.6.12'), {});
verdict('4b 新版本位后是本次改动',
    bodies['/js/pages/op-page.mjs?v=2.4.45'].includes('antSwitchMismatch')
    && bodies['/js/i18n.js?v=2.4.36'].includes('回读位置仍为 {pos}')
    && bodies['/js/i18n.js?v=2.4.36'].includes('已发送，设备未回执（命令可能已执行）'), {});
const oldBodies = {};
for (const url of OLD) oldBodies[url] = await (await fetch(BASE + url)).text();
verdict('4c 旧版本位取不到旧内容',
    oldBodies['/js/pages/op-page.mjs?v=2.4.44'].includes('antSwitchMismatch')
    && oldBodies['/js/i18n.js?v=2.4.35'].includes('回读位置仍为 {pos}'), {});

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['sw-d8', 'ant-d8', 'sw-np', 'ant-np', 'mx-ok', 'ant-ok', 'matrix-drag', 'ant-drag', 'ant-del']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
start('broker9.mjs');
await delay(2200);
/* 无口位心跳 + 无 ACK：老实现会因「命令后有心跳」升级成 verified（假成功） */
console.log('radio-d6', (await saveDevice({
    id: 'radio-d6', name: 'Radio D6', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
})).status);
console.log('sw-np', (await saveDevice({
    id: 'sw-np', name: 'NP 无口位切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '2'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18839, topic_prefix: 'e2e/np', poll_interval_ms: 600, timeout_ms: 900},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'out_count', label: '出口数', data_type: 'u8', read: {state_topic: 'heartbeat', json_path: 'data.out_count'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 2]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }]
    }
})).status);
console.log('ant-np', (await saveDevice({id: 'ant-np', name: 'NP 20m', type: 'antenna', bands: '20m'})).status);
console.log('link radio-d6 -> sw-np',
    (await saveLink({a_device: 'radio-d6', a_port: 'out', b_device: 'sw-np', b_port: 'in'})).status);
console.log('link sw-np:ant1 -> ant-np',
    (await saveLink({a_device: 'sw-np', a_port: 'ant1', b_device: 'ant-np', b_port: 'in'})).status);
/* 手动切换器：下发即成 verified（口位与目标一致），用来验绿色成功 */
console.log('mx-ok', (await saveDevice({
    id: 'mx-ok', name: '手动切换器', type: 'matrix', bands: '', access_method: 'none',
    config: {in_count: '1', out_count: '2', pulse_ms: '100'}, access: {}
})).status);
console.log('ant-ok', (await saveDevice({id: 'ant-ok', name: 'OK 20m', type: 'antenna', bands: '20m'})).status);
console.log('radio-ok', (await saveDevice({
    id: 'radio-ok', name: 'Radio OK', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '3', computer: 'PC-C', model: 'IC-7610'}, access: {}
})).status);
console.log('link radio-ok -> mx-ok',
    (await saveLink({a_device: 'radio-ok', a_port: 'out', b_device: 'mx-ok', b_port: 'in1'})).status);
console.log('link mx-ok:out1 -> ant-ok',
    (await saveLink({a_device: 'mx-ok', a_port: 'out1', b_device: 'ant-ok', b_port: 'in'})).status);
console.log('matrix-drag', (await saveDevice({
    id: 'matrix-drag', name: '拖拽矩阵', type: 'matrix', bands: '',
    config: {in_count: '1', out_count: '2', pulse_ms: '100',
        relay_url: 'http://127.0.0.1:18841/out', channels: {'in1:out1': 1, 'in1:out2': 2}}, access: {}
})).status);
console.log('ant-drag', (await saveDevice({id: 'ant-drag', name: '拖拽天线', type: 'antenna', bands: '12m'})).status);
console.log('ant-del', (await saveDevice({id: 'ant-del', name: '待删天线', type: 'antenna', bands: '30m'})).status);
await delay(3000);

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
    const meta = [...document.querySelectorAll('.op-station-meta-cell')]
        .find(cell => (cell.querySelector('span') || {}).textContent === '天线');
    const b = meta ? meta.querySelector('b') : null;
    return {
        antNote: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        antCls: note ? note.className : '',
        antOpacity: note ? getComputedStyle(note).opacity : null,
        stationNote: station ? station.textContent.replace(/\s+/g, ' ').trim() : '',
        stationCls: station ? station.className : '',
        antField: b ? {value: b.textContent, title: b.getAttribute('title') || ''} : null
    };
});
async function menu(view) {
    await page.click('#btnMenu');
    const button = await page.waitForSelector(view, {state: 'visible', timeout: 15000});
    await button.click();
    await page.waitForTimeout(1200);
}

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1800);
await sendFreq(14020);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3000);

/* ---------- 1. 无口位心跳：不得假成功 ---------- */
section('1 无口位心跳不得判成功');
await page.click('[data-op-ant-route="ant-np"]');
const npTrack = [];
let npGreen = false;
for (let i = 0; i < 120; i += 1) {
    await page.waitForTimeout(100);
    const view = await probe();
    if (/已切换到/.test(view.antNote)) npGreen = true;
    if (i % 10 === 0) npTrack.push({t: i * 100, note: view.antNote.slice(0, 30), cls: view.antCls});
}
const swNp = ((await snapshot()).body.switches || {})['sw-np'] || {};
const seatNp = ((((await snapshot()).body.ownership || {}).by_seat) || {}).S1 || {};
console.log('无口位结果', JSON.stringify({sw: {state: swNp.state, verified: swNp.verified,
    acked: swNp.acked, ports: swNp.ports || null}, ant: {unconfirmed: (seatNp.ant_switch || {}).unconfirmed,
    confirmed: (seatNp.ant_switch || {}).confirmed}}));
console.log('提示曲线', JSON.stringify(npTrack));
verdict('1a 命令后只有心跳/无口位：仍是 unverified', swNp.verified === false
    && ['unverified', 'acked'].includes(swNp.state), {state: swNp.state, verified: swNp.verified});
verdict('1b 归属投影仍是未回读（unconfirmed=true）',
    (seatNp.ant_switch || {}).unconfirmed === true, {unconfirmed: (seatNp.ant_switch || {}).unconfirmed});
verdict('1c 12 秒内没有出现绿色「已切换到 …」', !npGreen, {green: npGreen});
const npNote = await probe();
verdict('1d 提示是黄色「已发送，设备未回执（命令可能已执行）」',
    /已发送，设备未回执（命令可能已执行）/.test(npNote.antNote)
    && /op-antswitch-pending/.test(npNote.antCls), {note: npNote.antNote, cls: npNote.antCls});

/* ---------- 3. 电台卡与天线区同一句 ---------- */
section('3 电台卡与天线区同句');
const card = await probe();
console.log('两侧文案', JSON.stringify({ant: card.antNote, station: card.stationNote,
    stationCls: card.stationCls}));
verdict('3a 电台卡写同一句未回执黄字',
    card.stationNote === card.antNote && /op-station-note warn/.test(card.stationCls),
    {station: card.stationNote, cls: card.stationCls});
verdict('3b 不再写「切换命令下发失败」', !/切换命令下发失败/.test(card.stationNote), {});

/* ---------- 2. 口位一致 → verified + 绿色 ---------- */
section('2 口位一致 → 绿色成功');
await sendFreq(14020, {station: 'PC-C', radioNr: '3', opCall: 'BG7TV'});
await delay(2500);
await page.selectOption('#opSeat', 'S3');
await page.waitForTimeout(3000);
await page.click('[data-op-ant-route="ant-ok"]');
let green = null;
const greenTrack = [];
for (let i = 0; i < 200; i += 1) {
    await page.waitForTimeout(100);
    const view = await probe();
    if (!green && /已切换到/.test(view.antNote)) green = {at: Date.now(), text: view.antNote, cls: view.antCls};
    if (green) greenTrack.push({t: Date.now() - green.at, text: view.antNote.slice(0, 18),
        opacity: Number(view.antOpacity)});
    if (green && Date.now() - green.at > 8000) break;
}
const swOk = ((await snapshot()).body.switches || {})['mx-ok'] || {};
console.log('绿色', JSON.stringify(green), '开关', JSON.stringify({state: swOk.state, verified: swOk.verified}));
verdict('2a 口位与目标一致时 verified=true 且出绿色「已切换到 …」',
    swOk.verified === true && !!green && /已切换到/.test(green.text),
    {verified: swOk.verified, green: green && green.text});
const g3 = greenTrack.find(item => item.t >= 3000);
const g7 = greenTrack.find(item => item.t >= 7000);
verdict('2b 绿色提示 3 秒仍可见、7 秒时已淡出',
    !!g3 && g3.opacity >= 0.5 && !!g7 && (g7.opacity <= 0.3 || !/已切换到/.test(g7.text)), {g3, g7});

/* ---------- 4. 未回读 1 秒内消失（成功后无残留） ---------- */
await page.selectOption('#opSeat', 'S1');
await page.waitForTimeout(2500);
const ackedSamples = greenTrack.filter(item => /已回执·未回读/.test(item.text)).length;
verdict('4d 成功后不再残留「已回执·未回读」', ackedSamples === 0, {ackedSamples});

/* ---------- 4. band-mismatch ---------- */
section('4 band-mismatch 黄色');
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(3000);
const mismatch = await probe();
verdict('4e band-mismatch 走黄色提示、不写失败',
    /该波段没有可用天线，未下发/.test(mismatch.antNote) && /op-antswitch-pending/.test(mismatch.antCls)
    && !/指令发送失败/.test(mismatch.antNote), {note: mismatch.antNote});

/* ---------- 4. 旧红字撤销 ---------- */
section('4 旧红字撤销');
kill('relay.mjs');
await page.waitForTimeout(900);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(2600);
const red = await probe();
verdict('4f 继电器停掉后出现红色失败提示', /指令发送失败/.test(red.antNote) && /(^|\s)bad(\s|$)/.test(red.antCls),
    {note: red.antNote});
start('relay.mjs');
await page.waitForTimeout(2600);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(4000);
const ok2 = await probe();
verdict('4g 成功切换后旧红字不再残留', !/(^|\s)bad(\s|$)/.test(ok2.antCls) && !/失败/.test(ok2.antNote),
    {note: ok2.antNote, cls: ok2.antCls});

/* ---------- 4. 表外 -- ---------- */
await sendFreq(27500);
await page.waitForTimeout(4000);
const oob = await probe();
verdict('4h 表外频率「天线」为 -- 且给原因',
    !!oob.antField && oob.antField.value === '--' && /当前频率不在已知波段内/.test(oob.antField.title),
    {field: oob.antField});
await sendFreq(14020);
await page.waitForTimeout(2000);

/* ---------- 4. 席位叫法 ---------- */
section('4 席位叫法');
await menu('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="radio-d6"]', {timeout: 30000});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="radio-d6"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1500);
const labels = await page.evaluate(() => [...document.querySelectorAll('#devFormEl label')]
    .map(el => el.textContent.replace(/\s+/g, ' ').trim()));
verdict('4i 设备属性面板叫「所属席位」、不写「已配置席位」',
    labels.some(text => /^所属席位/.test(text)) && !labels.some(text => /已配置席位/.test(text)),
    {labels: labels.slice(0, 10)});

/* ---------- 4. 预设 ACK / 拖动 / 删除 ---------- */
section('4 预设 ACK、拖动、删除');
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
verdict('4j 预设默认勾选 ACK', ackBox === true, {checked: ackBox});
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
verdict('4k 端口拖拽建线', dragged && links.some(link =>
    [link.a_device, link.b_device].includes('matrix-drag') && [link.a_device, link.b_device].includes('ant-drag')), {});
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
verdict('4l 删除设备（确认框→消失）',
    !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del'), {});

await page.screenshot({path: EVIDENCE + '/cand9-op.png'});
fs.writeFileSync(EVIDENCE + '/cand9-ui.json', JSON.stringify({results, npTrack, greenTrack}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
