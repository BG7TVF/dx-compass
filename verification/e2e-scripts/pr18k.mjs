// PR #18 46cf94b：天线提示分流（点天线 vs 整波段）+ 2.4.58 + 不退化。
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
/* 多波段天线：覆盖 20m / 15m / 10m，不含 6m —— 用于「点天线」的波段拦截。 */
await saveDevice({id: 'ant-m', name: 'ANT 20/15/10', type: 'antenna', bands: '20m 15m 10m'});
await saveDevice({id: 'ant-40', name: 'ANT 40m', type: 'antenna', bands: '40m'});
await saveDevice({id: 'ant-2m', name: 'ANT 2m', type: 'antenna', bands: '2m'});
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, port] of [['ant-m', 'ant1'], ['ant-40', 'ant2'], ['ant-2m', 'ant3']]) {
    await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
}
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
const cargs = body => new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve()));
const base = {interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
await cargs(Object.assign({in: 'ant1'}, base));
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};

/* ---------- 浏览器 ---------- */
const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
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
const noteAt = async since => (await page.evaluate(() => window.__notes || [])).filter(item => item.t >= since);
const lastText = list => {
    const hit = list.filter(item => item.text);
    return hit.length ? hit[hit.length - 1] : {text: '', cls: ''};
};

/* ---------- 1. 点一根本身不支持当前波段的天线（6m 点 20/15/10m 天线） ---------- */
section('项 1：点天线（6m → ANT 20/15/10）');
await sendRaw(50100);
await delay(2500);
const mark1 = Date.now();
const cmd1 = cmdLines().length;
await page.click('[data-op-ant-route="ant-m"]', {timeout: 15000});
await delay(2000);
const samples1 = await noteAt(mark1);
const shown1 = lastText(samples1);
console.log('文案(点天线) ' + JSON.stringify(shown1));
note('1a 点天线文案含「该天线不支持 6m，可用 20m / 15m / 10m」',
    /该天线不支持 6m，可用 20m \/ 15m \/ 10m/.test(shown1.text), {text: shown1.text});
note('1b 不含「该波段没有可用天线」', !/该波段没有可用天线/.test(shown1.text), {text: shown1.text});
note('1c 拦截未下发', cmdLines().length === cmd1, {delta: cmdLines().length - cmd1});

/* ---------- 2. 联动换到整波段无候选（6m） ---------- */
section('项 2：联动整波段无候选（6m）');
const mark2 = Date.now();
const toastsBefore = (await page.evaluate(() => window.__toastPaint || [])).length;
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(5000);
const samples2 = await noteAt(mark2);
const shown2 = lastText(samples2);
const toasts2 = (await page.evaluate(() => window.__toastPaint || [])).slice(toastsBefore);
console.log('文案(联动无候选) ' + JSON.stringify(shown2));
console.log('toast ' + JSON.stringify(toasts2.map(item => item.text)));
note('2a 联动整波段无候选文案仍为「…没有…天线」且不含「该天线不支持」',
    /该频段没有本席位可达的天线|该波段没有可用天线/.test(shown2.text) && !/该天线不支持/.test(shown2.text),
    {text: shown2.text});
note('2b 拒绝仍只弹一次 toast', toasts2.length === 1, {toasts: toasts2.length});
note('2c bandBlockedMessage 非天线分支仍返回「该波段没有可用天线，未下发」',
    String(await page.evaluate(async () => {
        const mod = await import('/shared/op/link-notice.mjs?v=1.2.0');
        const t = key => (key === 'op.device.bandBlocked' ? '该波段没有可用天线，未下发' : key);
        return mod.bandBlockedMessage(t, {antenna: false, note: ''});
    })) === '该波段没有可用天线，未下发');

/* ---------- 3. 手动 ACK 档 2 秒内不被改写 ---------- */
section('项 3：手动点击 ACK 档');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
await sendRaw(14020);
await delay(2500);
const mark3 = Date.now();
await page.click('[data-op-ant-route="ant-m"]', {timeout: 15000});
await delay(2200);
const samples3 = (await noteAt(mark3)).filter(item => item.text);
const timeline3 = [];
for (const item of samples3) {
    if (!timeline3.length || timeline3[timeline3.length - 1].text !== item.text) {
        timeline3.push({t: item.t - mark3, text: item.text});
    }
}
console.log('手动时间轴 ' + JSON.stringify(timeline3));
note('3 手动点击 2 秒内文案只出现一次且为「设备已回执」',
    timeline3.length === 1 && /设备已回执/.test(timeline3[0].text), {timeline3});

/* ---------- 4. 联动绿字仍与 verified 同步 ---------- */
section('项 4：联动绿字');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(1200);
const runs = [];
for (const [freq, target, name] of [[7020, 'ant2', 'ANT 40m'], [432000, 'ant3', 'ANT 2m'], [21020, 'ant1', 'ANT 20/15/10']]) {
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
    const good = (await page.evaluate(() => window.__notes || []))
        .filter(item => item.t >= t0 && /good/.test(item.cls) && /已切换/.test(item.text) && item.text.includes(name));
    const green = good[0] || null;
    runs.push({freq, name, publish: cmdAt ? cmdAt - t0 : null,
        verified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        greenAt: green && verifiedAt ? green.t - verifiedAt : null, text: green && green.text});
    console.log('同步 ' + JSON.stringify(runs[runs.length - 1]));
    await delay(800);
}
note('4a 报文→发布 ≤300ms', runs.every(run => run.publish !== null && run.publish <= 300), {rows: runs.map(run => run.publish)});
note('4b 绿字与 verified 同步（≤200ms）', runs.every(run => run.greenAt !== null && Math.abs(run.greenAt) <= 200), {rows: runs.map(run => run.greenAt)});
note('4c 联动文案仍为「回读已确认」', runs.every(run => run.text && /回读已确认/.test(run.text)), {texts: runs.map(run => run.text)});

/* ---------- 5. 版本位 ---------- */
note('5 实际加载 main/op-page 均为 2.4.58',
    perf.some(name => /main\.mjs\?v=2\.4\.58/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.58/.test(name)),
    {perf});

await page.screenshot({path: OUT + '/pr18k-op.png'});
await browser.close();
mqtt.end();
fs.writeFileSync(OUT + '/pr18k.json', JSON.stringify({perf, shown1, shown2, timeline3, runs, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
