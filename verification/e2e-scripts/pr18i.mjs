// PR #18 484ddc8：拒绝提示只弹一次（双通道各一帧）+ 版本位 2.4.56 + 绿字回归。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {BASE, login, api, saveDevice, saveLink, command, delay, section} from './api.mjs';

const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const BROKER = Number(process.env.PR17_BROKER_PORT || 18845);
fs.mkdirSync(OUT, {recursive: true});
const verdicts = [];
const note = (name, ok, detail) => {
    verdicts.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
};
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const cmdLines = () => lines(LOG).filter(line => /CMD sw-g /.test(line));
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

/* ---------- 夹具 ---------- */
section('夹具');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
for (const id of ['ant-20b', 'ant-20c', 'ant-20m']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}});
await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '6'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: BROKER, topic_prefix: 'e2e/pv/sw-g',
            poll_interval_ms: 400, timeout_ms: 900},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 6]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}', topic: 'command'}],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 4000}
    }});
for (const [id, band, port] of [['ant-20', '20m', 'ant1'], ['ant-40', '40m', 'ant2'],
    ['ant-15', '15m', 'ant3'], ['ant-2m', '2m', 'ant4']]) {
    await saveDevice({id, name: 'ANT ' + band, type: 'antenna', bands: band});
}
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, port] of [['ant-20', 'ant1'], ['ant-40', 'ant2'], ['ant-15', 'ant3'], ['ant-2m', 'ant4']]) {
    await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
}
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});

const {createRequire} = await import('node:module');
const require = createRequire(import.meta.url);
const mqttClient = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => {
    mqttClient.once('connect', resolve);
    mqttClient.once('error', reject);
});
const cargs = body => new Promise(resolve => mqttClient.publish('e2e/pv/sw-g/control',
    JSON.stringify(body), () => resolve()));
const base = {interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
await cargs(Object.assign({in: 'ant1'}, base));
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
await sendRaw(14020);
await delay(2000);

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

/* 每收到一条与联动相关的 WS 帧记一条；toast 只在 #opToast 内部发生 DOM 变更时计数
 * （每次 opToast 都会重设 textContent，正好一条 childList 记录）。 */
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

const perf = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(item => item.name).filter(name => /main\.mjs|op-page\.mjs|link-notice/.test(name)));
console.log('PERF', JSON.stringify(perf));

await page.evaluate(() => {
    window.__toastPaint = [];
    window.__notes = [];
    const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const insideToast = node => {
        const el = node && node.nodeType === 3 ? node.parentElement : node;
        if (!el) return false;
        if (el.id === 'opToast') return true;
        return !!(el.closest && el.closest('#opToast'));
    };
    new MutationObserver(list => {
        for (const record of list) {
            if (record.type === 'attributes' || !insideToast(record.target)) continue;
            const value = text(document.getElementById('opToast'));
            if (value) window.__toastPaint.push({t: Date.now(), text: value});
        }
    }).observe(document.body, {childList: true, subtree: true, characterData: true});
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

/* ---------- 1. no-antenna：一次拒绝 = 1 toast ---------- */
section('no-antenna（6m，无天线）');
await sendRaw(50100);
await delay(1200);
const mark1 = Date.now();
const cmd1 = cmdLines().length;
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(5000);
const first = await sample(mark1);
const mark2 = Date.now();
await sendRaw(50100);
await delay(5000);
const second = await sample(mark2);
const cmd2 = cmdLines().length;
const tick1 = first.frames.filter(item => item.action === 'band-link-tick');
const yellow1 = first.notes.filter(item => /warn/.test(item.cls) && item.text);
console.log('帧(首次) ' + tick1.length + ' ' + JSON.stringify(tick1.map(item => ({t: item.t, seat: item.seat,
    follow: item.switch_follow_up, last: item.last}))));
console.log('帧(重复) ' + second.frames.length);
console.log('黄字 ' + JSON.stringify(yellow1.slice(-1)[0] || null));
console.log('toast ' + first.toasts.length + ' ' + JSON.stringify(first.toasts.map(item => item.text)));
console.log('toast(重复) ' + second.toasts.length + JSON.stringify(second.toasts.map(item => item.text)));
console.log('cmds ' + cmd1 + ' -> ' + cmd2);
note('1a 一次拒绝 → 两条通道各一帧（共 2 帧）', tick1.length === 2 &&
    tick1.every(item => item.seat === 'S1' && item.last && item.last.reason === 'no-antenna' && item.last.band === '6m'),
    {frames: tick1.length, last: tick1[0] && tick1[0].last});
note('1b 一次拒绝 → #opToast 只弹 1 次', first.toasts.length === 1, {toasts: first.toasts.length});
note('1c 黄字仍在且文案不变（warn）', yellow1.length > 0 && /该频段没有本席位可达的天线/.test(yellow1.slice(-1)[0].text),
    {text: yellow1.length ? yellow1.slice(-1)[0].text : '', cls: yellow1.length ? yellow1.slice(-1)[0].cls : ''});
note('1d 间隔 5s 再拒同一结论 → 0 帧 0 toast', second.frames.length === 0 && second.toasts.length === 0,
    {frames: second.frames.length, toasts: second.toasts.length});
note('1e 拒绝不下发', cmd1 === cmd2, {cmd: cmd2 - cmd1});

/* ---------- 2. 绿字仍与 verified 同步 ---------- */
section('绿字与 verified');
const runs = [];
for (const [freq, target, name] of [[7020, 'ant2', 'ANT 40m'], [144200, 'ant4', 'ANT 2m'], [21020, 'ant3', 'ANT 15m']]) {
    await cargs(Object.assign({in: target === 'ant2' ? 'ant3' : 'ant1'}, base));
    await delay(1000);
    await page.evaluate(() => { window.__greenMark = Date.now(); });
    const mark = cmdLines().length;
    const t0 = Date.now();
    await sendRaw(freq);
    let cmdAt = null;
    for (let index = 0; index < 150; index += 1) {
        const found = cmdLines();
        if (found.length > mark) { cmdAt = Number(found[mark].split(' ')[0]); break; }
        await delay(10);
    }
    let verifiedAt = null;
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === target) { verifiedAt = Date.now(); break; }
        await delay(40);
    }
    await delay(1600);
    const notes = (await page.evaluate(() => window.__notes || []))
        .filter(item => /good/.test(item.cls) && /已切换/.test(item.text) && item.text.includes(name));
    const green = notes.slice(0, 1)[0] || null;
    runs.push({freq, name, publish: cmdAt ? cmdAt - t0 : null,
        verified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        greenAt: green && verifiedAt ? green.t - verifiedAt : null,
        text: green && green.text, cls: green && green.cls});
    console.log('同步 ' + JSON.stringify(runs[runs.length - 1]));
    await delay(800);
}
note('2a 报文→发布 ≤300ms', runs.every(run => run.publish !== null && run.publish <= 300),
    {rows: runs.map(run => run.publish)});
note('2b 端到端（报文→verified）≤1s', runs.every(run => run.verified !== null && run.verified <= 1000),
    {rows: runs.map(run => run.verified)});
note('2c 绿字与 verified 同步（≤200ms）', runs.every(run => run.greenAt !== null && Math.abs(run.greenAt) <= 200),
    {rows: runs.map(run => run.greenAt)});
note('2d 绿字带当前天线名', runs.every(run => run.text && run.text.includes(run.name)),
    {texts: runs.map(run => run.text)});

/* ---------- 3. occupied / ambiguous ---------- */
section('occupied（20m 天线归 S2）');
await sendRaw(7020);
await delay(3500);
await saveDevice({id: 'radio-g2', name: 'Radio G2', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '2', computer: 'PC-B', model: 'IC-7610'}, access: {}});
await sendRaw(14020, 'PC-B');   // S2 电台在线（routed_by 只认在线席位）
await delay(2000);
await saveDevice({id: 'sw-x', name: '矩阵 X', type: 'matrix', bands: '', access_method: 'none',
    config: {in_count: '3', out_count: '4', pulse_ms: '400'}});
await saveDevice({id: 'ant-20m', name: 'ANT 20m 矩阵', type: 'antenna', bands: '20m'});
await saveDevice({id: 'ant-20', name: 'ANT 20m', type: 'antenna', bands: '17m'});
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-x', b_port: 'in1'});
await saveLink({a_device: 'radio-g2', a_port: 'out', b_device: 'sw-x', b_port: 'in2'});
await saveLink({a_device: 'sw-g', a_port: 'ant5', b_device: 'sw-x', b_port: 'in3'});
await saveLink({a_device: 'sw-x', a_port: 'out1', b_device: 'ant-20m', b_port: 'in'});
await delay(2000);
const routeS2 = await command('ant-20m', {command: 'route', device_id: 'ant-20m'}, 'S2');
console.log('route ant-20m as S2 -> ' + routeS2.status);
await delay(2500);
const mark3 = Date.now();
await sendRaw(10120);          // 30m 推开 seen_band（顺带一次 no-antenna）
await delay(2500);
await sendRaw(14020);          // 20m：唯一 20m 天线归 S2
await delay(5000);
const occ = await sample(mark3);
const occTick = occ.frames.filter(item => item.action === 'band-link-tick' && item.last && item.last.reason === 'occupied');
const occToast = occ.toasts.filter(item => /占用/.test(item.text));
console.log('帧(occupied) ' + occTick.length + ' ' + JSON.stringify(occTick.map(item => item.last)));
console.log('toast(occupied) ' + occToast.length + ' ' + JSON.stringify(occToast.map(item => item.text)));
note('3a occupied → 2 帧、1 次 toast、黄字 warn',
    occTick.length === 2 && occToast.length === 1 &&
    occ.notes.some(item => /warn/.test(item.cls) && /占用/.test(item.text)),
    {frames: occTick.length, toasts: occToast.length});

section('ambiguous（20m 三副空闲单频、无优先）');
await saveDevice({id: 'ant-20', name: 'ANT 20m', type: 'antenna', bands: '20m'});
for (const [id, port] of [['ant-20b', 'out2'], ['ant-20c', 'out3']]) {
    await saveDevice({id, name: 'ANT 20m ' + id.slice(-1), type: 'antenna', bands: '20m'});
    await saveLink({a_device: 'sw-x', a_port: port, b_device: id, b_port: 'in'});
}
await delay(2500);
const mark4 = Date.now();
await sendRaw(10120);
await delay(2500);
await sendRaw(14020);
await delay(5000);
const amb = await sample(mark4);
const ambTick = amb.frames.filter(item => item.action === 'band-link-tick' && item.last && item.last.reason === 'ambiguous');
const ambToast = amb.toasts.filter(item => /优先|候选/.test(item.text));
console.log('帧(ambiguous) ' + ambTick.length + ' ' + JSON.stringify(ambTick.map(item => item.last)));
console.log('toast(ambiguous) ' + ambToast.length + ' ' + JSON.stringify(ambToast.map(item => item.text)));
note('3b ambiguous → 2 帧、1 次 toast、黄字 warn',
    ambTick.length === 2 && ambToast.length === 1 &&
    amb.notes.some(item => /warn/.test(item.cls) && /优先|候选/.test(item.text)),
    {frames: ambTick.length, toasts: ambToast.length});

/* ---------- 4. 版本位 ---------- */
note('4 实际加载 main/op-page 均为 2.4.56',
    perf.some(name => /main\.mjs\?v=2\.4\.56/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.56/.test(name)),
    {perf});

await page.screenshot({path: OUT + '/pr18i-op.png'});
await browser.close();
mqttClient.end();
fs.writeFileSync(OUT + '/pr18i.json', JSON.stringify({runs, perf, noAntenna: {first, second},
    occupied: occ, ambiguous: amb, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
