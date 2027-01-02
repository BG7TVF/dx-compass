// PR #18 685ea5f：拒绝轮广播是否真到浏览器（WS 帧）+ 黄字 / toast 去重。
// 只观察，不改现场：所有设备都写在隔离实例里。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {BASE, login, api, saveDevice, saveLink, command, delay, section} from './api.mjs';

const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
fs.mkdirSync(OUT, {recursive: true});
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const cmdCount = () => lines(LOG).filter(line => /CMD sw-g /.test(line)).length;

const sendRaw = (freq, computer = 'PC-A') => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>' + computer + '</StationName><ComputerName>' + computer + '</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
        socket.close();
        if (error) reject(error); else resolve();
    });
});

await login();

/* ---------- 夹具：继电器切换器 + 电台 + 天线 ---------- */
section('夹具');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
for (const id of ['ant-20b', 'ant-20c']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
const broker = Number(process.env.PR17_BROKER_PORT || 18845);
const base = {interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
const {createRequire} = await import('node:module');
const require = createRequire(import.meta.url);
const mqttClient = require('mqtt').connect('mqtt://127.0.0.1:' + broker);
await new Promise((resolve, reject) => {
    mqttClient.once('connect', resolve);
    mqttClient.once('error', reject);
});
const cargs = body => new Promise(resolve => mqttClient.publish('e2e/pv/sw-g/control',
    JSON.stringify(body), () => resolve()));
await cargs(Object.assign({in: 'ant1'}, base));
await delay(1200);

/* ---------- 浏览器 + 观测 ---------- */
const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();

/* WS 帧：收到什么记什么，不做过滤后再数，避免「漏采」被当成「没到」。 */
const frames = [];
page.on('websocket', ws => ws.on('framereceived', frame => {
    const raw = String(frame.payload || '');
    let body = null;
    try { body = JSON.parse(raw); } catch { body = null; }
    const data = body && body.payload && typeof body.payload === 'object' ? body.payload : body;
    if (!data || !/band-link|switch-verified/.test(String(data.action || ''))) return;
    frames.push({t: Date.now(), action: data.action, seat: data.seat,
        switch_follow_up: data.switch_follow_up, antenna_id: data.antenna_id,
        last: data.last || null, updated_ts: data.updated_ts || null});
}));

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1200);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
const seatSelect = await page.$('#opSeat');
if (seatSelect && await seatSelect.isVisible()) await page.selectOption('#opSeat', 'S1').catch(() => null);
await page.waitForTimeout(2500);

/* toast 每次绘制都会重设 textContent（1 条 childList 记录），据此数「弹了几次」；
 * #opAntSwitchNote 40ms 采样，看黄字与类名。 */
await page.evaluate(() => {
    window.__toastPaint = [];
    window.__notes = [];
    const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const observer = new MutationObserver(list => {
        const insideToast = node => {
            let el = node && node.nodeType === 3 ? node.parentElement : node;
            if (!el) return false;
            if (el.id === 'opToast') return true;
            return !!(el.closest && el.closest('#opToast'));
        };
        for (const record of list) {
            if (record.type === 'attributes') continue;
            if (!insideToast(record.target)) continue;
            const el = document.getElementById('opToast');
            const value = text(el);
            if (!value) continue;
            window.__toastPaint.push({t: Date.now(), text: value});
        }
    });
    observer.observe(document.body, {childList: true, subtree: true, characterData: true});
    setInterval(() => {
        const el = document.querySelector('#opAntSwitchNote');
        window.__notes.push({t: Date.now(), text: text(el), cls: el ? el.className : ''});
    }, 40);
});

const sample = async since => ({
    frames: frames.filter(item => item.t >= since),
    toasts: (await page.evaluate(() => window.__toastPaint || [])).filter(item => item.t >= since),
    notes: (await page.evaluate(() => window.__notes || [])).filter(item => item.t >= since)
});
const show = item => JSON.stringify(Object.assign({}, item, item.last ? {last: item.last} : {}));

/* ---------- 1. no-antenna ---------- */
section('no-antenna（6m，无天线）');
await sendRaw(50100);
await delay(1500);
const mark1 = Date.now();
const cmd1 = cmdCount();
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(5000);
const first = await sample(mark1);
const mark2 = Date.now();
await sendRaw(50100);   // 同频段重复拒绝
await delay(5000);
const second = await sample(mark2);
const cmd2 = cmdCount();
console.log('帧(首次拒绝) ' + first.frames.length + ' ' + JSON.stringify(first.frames.map(show)));
console.log('帧(重复拒绝) ' + second.frames.length + ' ' + JSON.stringify(second.frames.map(show)));
const warnFirst = first.notes.filter(item => /warn/.test(item.cls) && item.text);
const warnSecond = second.notes.filter(item => /warn/.test(item.cls) && item.text);
console.log('黄字(首次) ' + JSON.stringify(warnFirst.slice(-1)[0] || null));
console.log('黄字(重复) ' + JSON.stringify(warnSecond.slice(-1)[0] || null));
console.log('toast(首次) ' + first.toasts.length + ' ' + JSON.stringify(first.toasts.map(item => item.text)));
console.log('toast(重复) ' + second.toasts.length + ' ' + JSON.stringify(second.toasts.map(item => item.text)));
console.log('downlink cmds ' + cmd1 + ' -> ' + cmd2);

/* ---------- 2. occupied ---------- */
/* 单输入切换器下，第二个席位没法从同一台切换器取天线（rf-port-busy），
 * 这里补一台 3 进 4 出的无源矩阵：S1 与 S2 各占一个输入，第三路接在 sw-g 的
 * ant5 上，让 S1 也能「物理可达」矩阵出口上的天线。 */
section('occupied（20m 天线被 S2 接通）');
for (const id of ['ant-20b', 'ant-20c', 'ant-20m']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
await sendRaw(7020);            // S1 先挪去 40m，别让 20m 的结论变成 already
await delay(3500);
await saveDevice({id: 'radio-g2', name: 'Radio G2', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '2', computer: 'PC-B', model: 'IC-7610'}, access: {}});
await sendRaw(14020, 'PC-B');   // 让 S2 的电台在线：routed_by 只认在线席位
await delay(2000);
await saveDevice({id: 'sw-x', name: '矩阵 X', type: 'matrix', bands: '', access_method: 'none',
    config: {in_count: '3', out_count: '4', pulse_ms: '400'}});
await saveDevice({id: 'ant-20m', name: 'ANT 20m 矩阵', type: 'antenna', bands: '20m'});
await saveDevice({id: 'ant-20', name: 'ANT 20m', type: 'antenna', bands: '17m'});   // 暂时退出 20m 候选池
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-x', b_port: 'in1'});
await saveLink({a_device: 'radio-g2', a_port: 'out', b_device: 'sw-x', b_port: 'in2'});
await saveLink({a_device: 'sw-g', a_port: 'ant5', b_device: 'sw-x', b_port: 'in3'});
await saveLink({a_device: 'sw-x', a_port: 'out1', b_device: 'ant-20m', b_port: 'in'});
await delay(2000);
const routeS2 = await command('ant-20m', {command: 'route', device_id: 'ant-20m'}, 'S2');
console.log('route ant-20m as S2 -> ' + routeS2.status + ' ' +
    JSON.stringify((routeS2.body && (routeS2.body.error || routeS2.body.result)) || ''));
const ownSnap = await api('/api/devices');
const antsNow = (((ownSnap.body || {}).snapshot || {}).antennas) || [];
console.log('antennas ' + JSON.stringify(antsNow.map(item => ({id: item.id, bands: item.bands, routed_by: item.routed_by}))));
await delay(2500);
const mark3 = Date.now();
await sendRaw(10120);     // 30m 把 seen_band 推开（同时一次 no-antenna）
await delay(2500);
await sendRaw(14020);     // 20m：唯一那副 20m 天线已归 S2
await delay(5000);
const occ = await sample(mark3);
console.log('帧(occupied) ' + occ.frames.length + ' ' + JSON.stringify(occ.frames.map(show)));
console.log('黄字(occupied) ' + JSON.stringify((occ.notes.filter(item => /warn/.test(item.cls) &&
    /占用/.test(item.text)).slice(-1)[0]) || null));
console.log('toast(occupied) ' + occ.toasts.length + ' ' + JSON.stringify(occ.toasts.map(item => item.text)));

/* ---------- 3. ambiguous ---------- */
section('ambiguous（20m 三副空闲单频天线、无优先）');
await saveDevice({id: 'ant-20', name: 'ANT 20m', type: 'antenna', bands: '20m'});   // 放回 20m
for (const [id, port] of [['ant-20b', 'out2'], ['ant-20c', 'out3']]) {
    await saveDevice({id, name: 'ANT 20m ' + id.slice(-1), type: 'antenna', bands: '20m'});
    await saveLink({a_device: 'sw-x', a_port: port, b_device: id, b_port: 'in'});
}
await delay(2500);
const mark4 = Date.now();
await sendRaw(10120);     // 30m，无天线
await delay(2500);
await sendRaw(14020);     // 20m：三副空闲单频，裁定不唯一
await delay(5000);
const amb = await sample(mark4);
console.log('帧(ambiguous) ' + amb.frames.length + ' ' + JSON.stringify(amb.frames.map(show)));
console.log('黄字(ambiguous) ' + JSON.stringify((amb.notes.filter(item => /warn/.test(item.cls) &&
    /不唯一|优先|候选/.test(item.text)).slice(-1)[0]) || null));
console.log('toast(ambiguous) ' + amb.toasts.length + ' ' + JSON.stringify(amb.toasts.map(item => item.text)));

await page.screenshot({path: OUT + '/pr18h-ws.png'});
await browser.close();
mqttClient.end();
fs.writeFileSync(OUT + '/pr18h-ws.json', JSON.stringify({noAntenna: {first, second}, occupied: occ, ambiguous: amb,
    cmds: {before: cmd1, after: cmd2}}, null, 1));
console.log('DONE');
