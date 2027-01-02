// PR #18 0cdc5be：手动点击成功文案保鲜（ACK 档 1.5s 不被改写）+ 联动不受影响 + 版本位 2.4.57。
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
for (const [id, band] of [['ant-20', '20m'], ['ant-40', '40m'], ['ant-15', '15m'], ['ant-2m', '2m']]) {
    await saveDevice({id, name: 'ANT ' + band, type: 'antenna', bands: band});
}
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, port] of [['ant-20', 'ant1'], ['ant-40', 'ant2'], ['ant-15', 'ant3'], ['ant-2m', 'ant4']]) {
    await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
}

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
await cargs(Object.assign({in: 'ant2'}, base));
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
await sendRaw(7020);          // 先把 40m 摆好
await delay(2500);
console.log('route ant-40 ' + JSON.stringify((await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S1')).status));
await delay(2500);

/* ---------- 浏览器 ---------- */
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
const frames = [];
page.on('websocket', ws => ws.on('framereceived', frame => {
    let body = null;
    try { body = JSON.parse(String(frame.payload || '')); } catch { body = null; }
    const data = body && body.payload && typeof body.payload === 'object' ? body.payload : body;
    if (!data || !/band-link|switch-verified/.test(String(data.action || ''))) return;
    frames.push({t: Date.now(), action: data.action, antenna_id: data.antenna_id,
        antenna_name: data.antenna_name, acked: data.acked, last: data.last || null});
}));
const cmdResponses = [];
page.on('response', async res => {
    if (!/\/api\/devices\/[^/]+\/command/.test(res.url())) return;
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    cmdResponses.push({t: Date.now(), status: res.status(), ack: body && body.ack,
        target: body && (body.target_antenna_id || body.antenna_id)});
});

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
    }, 20);
});

/* ---------- 1. 手动点击：ACK 档保鲜 ---------- */
section('手动点击天线（20m → ant-20）');
await sendRaw(14020);
await delay(2200);
const mark = Date.now();
await page.click('[data-op-ant-route="ant-20"]', {timeout: 15000});
await delay(6000);
const samples = (await page.evaluate(() => window.__notes || [])).filter(item => item.t >= mark);
/* 文本变化时间轴：只留内容真的变了的采样点。 */
const timeline = [];
for (const item of samples) {
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) {
        timeline.push({t: item.t - mark, text: item.text, cls: item.cls});
    }
}
console.log('手动时间轴 ' + JSON.stringify(timeline.slice(0, 8)));
console.log('命令响应 ' + JSON.stringify(cmdResponses.slice(-2)));
const ackTier = timeline.filter(item => /设备已回执/.test(item.text));
const readTier = timeline.filter(item => /回读已确认/.test(item.text));
const windowTexts = [...new Set(samples.filter(item => item.t - mark >= 300 && item.t - mark <= 1200)
    .map(item => item.text))];
const changesIn2s = timeline.filter(item => item.t > 0 && item.t <= 2000).length;
note('1a 0.3–1.2s 内稳定停留在「设备已回执」',
    windowTexts.length === 1 && /设备已回执/.test(windowTexts[0]),
    {windowTexts});
note('1b 约 1.5s 后自然切到「回读已确认」',
    readTier.length > 0 && readTier[0].t >= 1400 && readTier[0].t <= 4000,
    {ackAt: ackTier[0] && ackTier[0].t, readAt: readTier[0] && readTier[0].t});
note('1c 2 秒窗口内文本变化 ≤1 次', changesIn2s <= 1, {changesIn2s, timeline: timeline.slice(0, 6)});

/* ---------- 2. 联动路径不受影响 ---------- */
section('联动换波段');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(1200);
const runs = [];
for (const [freq, target, name] of [[7020, 'ant2', 'ANT 40m'], [144200, 'ant4', 'ANT 2m'], [21020, 'ant3', 'ANT 15m']]) {
    await cargs(Object.assign({in: target === 'ant2' ? 'ant3' : 'ant1'}, base));
    await delay(1000);
    const markRun = cmdLines().length;
    const t0 = Date.now();
    await sendRaw(freq);
    let cmdAt = null;
    for (let index = 0; index < 150; index += 1) {
        const found = cmdLines();
        if (found.length > markRun) { cmdAt = Number(found[markRun].split(' ')[0]); break; }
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
        .filter(item => item.t >= t0 && /good/.test(item.cls) && /已切换/.test(item.text) && item.text.includes(name));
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
note('2b 端到端 ≤1s', runs.every(run => run.verified !== null && run.verified <= 1000),
    {rows: runs.map(run => run.verified)});
note('2c 绿字与 verified 同步（≤200ms）', runs.every(run => run.greenAt !== null && Math.abs(run.greenAt) <= 200),
    {rows: runs.map(run => run.greenAt)});
note('2d 联动文案为「回读已确认」且不出现「设备已回执」',
    runs.every(run => run.text && /回读已确认/.test(run.text)) && !/设备已回执/.test(runs.map(run => run.text).join('')),
    {texts: runs.map(run => run.text)});

/* ---------- 3. 拒绝提示仍只弹一次 ---------- */
section('no-antenna 拒绝');
const mark3 = Date.now();
await sendRaw(50100);
await delay(5000);
const rejectSamples = (await page.evaluate(() => window.__notes || [])).filter(item => item.t >= mark3);
const rejectToasts = (await page.evaluate(() => window.__toastPaint || []))
    .filter(item => item.t >= mark3 && /该频段没有本席位可达的天线/.test(item.text));
console.log('拒绝 toast ' + rejectToasts.length + ' ' + JSON.stringify(rejectToasts.map(item => item.text)));
note('3a 拒绝仍只弹一次 toast', rejectToasts.length === 1, {toasts: rejectToasts.length});
note('3b 拒绝黄字仍在', rejectSamples.some(item => /warn/.test(item.cls) && /该频段没有/.test(item.text)),
    {text: (rejectSamples.filter(item => /warn/.test(item.cls) && item.text).slice(-1)[0] || {}).text});

/* ---------- 4. 版本位 ---------- */
note('4 实际加载 main/op-page 均为 2.4.57',
    perf.some(name => /main\.mjs\?v=2\.4\.57/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.57/.test(name)),
    {perf});

await page.screenshot({path: OUT + '/pr18j-op.png'});
await browser.close();
mqttClient.end();
fs.writeFileSync(OUT + '/pr18j.json', JSON.stringify({timeline, windowTexts, changesIn2s,
    cmdResponses, runs, perf, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
