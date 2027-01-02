// PR #19 469b5ea：「已从 A 切换到 B」文案 + 首次降级 + ACK 档 + 版本位 2.4.60。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
import {BASE, login, api, saveDevice, saveLink, delay, section} from './api.mjs';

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
const sendRaw = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
        socket.close(); if (error) reject(error); else resolve();
    });
});

await login();
section('夹具（无任何既有路由，保证「首次」场景干净）');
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
await saveDevice({id: 'ant-m', name: 'ANT 20/15/10', type: 'antenna', bands: '20m 15m 10m'});
await saveDevice({id: 'ant-6', name: 'ANT 6m', type: 'antenna', bands: '6m'});
await saveDevice({id: 'ant-40', name: 'ANT 40m', type: 'antenna', bands: '40m'});
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, port] of [['ant-m', 'ant1'], ['ant-6', 'ant2'], ['ant-40', 'ant3']]) {
    await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
}
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
const cargs = body => new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve()));
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const openOp = async () => {
    await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
    await page.waitForSelector('#btnMenu', {timeout: 30000});
    await page.waitForTimeout(1200);
    await page.click('#btnMenu');
    await page.click('#btnOpView');
    await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
    const sel = await page.$('#opSeat');
    if (sel && await sel.isVisible()) await page.selectOption('#opSeat', 'S1').catch(() => null);
    await page.waitForTimeout(2500);
    await page.evaluate(() => {
        window.__notes = [];
        window.__toastPaint = [];
        const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
        const insideToast = node => {
            const el = node && node.nodeType === 3 ? node.parentElement : node;
            if (!el) return false;
            return el.id === 'opToast' || !!(el.closest && el.closest('#opToast'));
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
};
await openOp();
const perf = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(item => item.name).filter(name => /main\.mjs|op-page\.mjs|link-notice/.test(name)));
console.log('PERF', JSON.stringify(perf));
const lastGood = async since => {
    const list = (await page.evaluate(() => window.__notes || []))
        .filter(item => item.t >= since && /good/.test(item.cls) &&
            /（回读已确认）|（设备已回执）|已从|已切换到/.test(item.text));
    return list.length ? list[list.length - 1] : null;
};
const waitVerified = async target => {
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === target) return Date.now();
        await delay(40);
    }
    return null;
};

/* ---------- 2. 首次切换（原天线未知 → 降级） ---------- */
section('项 2：首次切换（页面刚开、无既有路由）');
const mark2 = Date.now();
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(800);
await sendRaw(14020);
const verified2 = await waitVerified('ant1');
await delay(2000);
const first = await lastGood(mark2);
console.log('首次文案 ' + JSON.stringify(first && {text: first.text, verified2}));
note('2a 首次切换降级为「已切换到 ANT 20/15/10（回读已确认）」',
    !!first && /^已切换到 ANT 20\/15\/10（回读已确认）$/.test(first.text), {text: first && first.text});
note('2b 不出现空的来源（无「已从 切换到」）', !first || !/已从\s*切换到/.test(first.text), {text: first && first.text});

/* ---------- 1. 已知原天线的换波段 20m → 6m ---------- */
section('项 1：已知原天线（20m → 6m）');
const mark1 = Date.now();
await sendRaw(50100);
const verified1 = await waitVerified('ant2');
await delay(2200);
const moved = await lastGood(mark1);
console.log('换波段文案 ' + JSON.stringify(moved && {text: moved.text, verified1}));
note('1a 文案为「已从 ANT 20/15/10 切换到 ANT 6m（回读已确认）」',
    !!moved && moved.text === '已从 ANT 20/15/10 切换到 ANT 6m（回读已确认）', {text: moved && moved.text});
note('1b 不出现「已从 ANT 6m 切换到 ANT 6m」', !moved || !/已从 ANT 6m 切换到 ANT 6m/.test(moved.text),
    {text: moved && moved.text});
note('1c 不出现空来源', !moved || !/已从\s*切换到/.test(moved.text) && !/切换到\s*（/.test(moved.text),
    {text: moved && moved.text});

/* ---------- 1b. 刷新后再换波段（原天线来自快照） ---------- */
section('项 1b：刷新页面后再换到 40m');
await openOp();
const mark1b = Date.now();
await sendRaw(7020);
const verified1b = await waitVerified('ant3');
await delay(2200);
const afterReload = await lastGood(mark1b);
console.log('刷新后文案 ' + JSON.stringify(afterReload && {text: afterReload.text, verified1b}));
note('1d 刷新后仍写出正确来源（任何形态都不含「切到 B」自指）',
    !!afterReload && /已从 ANT 6m 切换到 ANT 40m（回读已确认）|已切换到 ANT 40m（回读已确认）/.test(afterReload.text),
    {text: afterReload && afterReload.text});

/* ---------- 3. 手动点击：ACK 档 + 1.5s 保鲜 ---------- */
section('项 3：手动点击（15m 天线，ACK 档）');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
await sendRaw(21020);
await delay(2500);
const mark3 = Date.now();
const before3 = ((await page.evaluate(() => window.__notes || [])).filter(item => item.text).pop() || {}).text || '';
await page.click('[data-op-ant-route="ant-m"]', {timeout: 15000});
await delay(2400);
const manual = (await page.evaluate(() => window.__notes || []))
    .filter(item => item.t >= mark3 && item.text);
const timeline = [];
for (const item of manual) {
    if (!timeline.length && item.text === before3) continue;
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) {
        timeline.push({t: item.t - mark3, text: item.text, cls: item.cls});
    }
}
console.log('手动时间轴 ' + JSON.stringify(timeline));
note('3a 手动点击写「设备已回执」档且 2 秒内未被改写',
    timeline.length === 1 && /（设备已回执）$/.test(timeline[0].text), {timeline});

/* ---------- 4. 版本位 ---------- */
note('4 实际加载 main/op-page 均为 2.4.60',
    perf.some(name => /main\.mjs\?v=2\.4\.60/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.60/.test(name)),
    {perf});

await page.screenshot({path: OUT + '/pr19-op.png'});
await browser.close();
mqtt.end();
fs.writeFileSync(OUT + '/pr19.json', JSON.stringify({perf, first, moved, afterReload, timeline, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
