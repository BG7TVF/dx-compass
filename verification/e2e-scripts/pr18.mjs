// PR #18 定向复验：快照缓存正确性、100ms 防抖、报文→发布/动作时延。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {login, api, saveDevice, saveLink, section, delay} from './api.mjs';

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57585';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const APPLOG = process.env.PR17_APP_LOG || '/tmp/dx-e2e/app.out';
const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const SEAT = 'S1';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
const note = (name, ok, detail) => {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
};
const readLines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0) : []);
const marks = () => ({log: readLines(LOG).length, app: readLines(APPLOG).length, at: Date.now()});
const cmdsSince = mark => readLines(LOG).map((line, index) => ({index,
    at: Number(line.split(' ')[0]), text: line.split(' ').slice(1).join(' ')}))
    .filter(item => /^CMD sw-g /.test(item.text) && item.index >= mark.log);
const appSince = mark => readLines(APPLOG).slice(mark.app).filter(line => /band-link/.test(line));

function sendRaw(freq) {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket('udp4');
        socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
            socket.close();
            if (error) reject(error); else resolve();
        });
    });
}

await login();
section('夹具');
const ids = ['radio-g', 'sw-g', 'ant-20', 'ant-40', 'ant-15', 'ant-2m', 'ant-70', 'ant-6m'];
for (const id of ids) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
const radio = {id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}};
const sw = {id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '6'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: Number(process.env.PR17_BROKER_PORT || 18845),
            topic_prefix: 'e2e/pv/sw-g', poll_interval_ms: 400, timeout_ms: 900},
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
    }};
await saveDevice(radio);
await saveDevice(sw);
const ants = [['ant-20', '20m'], ['ant-40', '40m'], ['ant-15', '15m'], ['ant-2m', '2m'], ['ant-70', '70cm']];
for (const [id, band] of ants) await saveDevice({id, name: 'ANT ' + band, type: 'antenna', bands: band});
const links = [{a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'}];
ants.forEach(([id], index) => links.push({a_device: 'sw-g', a_port: 'ant' + (index + 1), b_device: id, b_port: 'in'}));
for (const link of links) await saveLink(link);
const enabled = await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: SEAT, enabled: true, operator: 'BG7TV'}});
console.log('band-link', enabled.status);

const {createRequire} = await import('node:module');
const require = createRequire(import.meta.url);
const mqttClient = require('mqtt').connect('mqtt://127.0.0.1:' + Number(process.env.PR17_BROKER_PORT || 18845));
await new Promise((resolve, reject) => {
    mqttClient.once('connect', resolve);
    mqttClient.once('error', reject);
});
const cargs = body => new Promise(resolve => {
    mqttClient.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});
const base = {interval_ms: 600, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
await cargs(Object.assign({in: 'ant1'}, base));
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
await delay(1200);
await sendRaw(14020);
await delay(2000);

/* ---------- 项 1：缓存正确性 ---------- */
section('项 1 缓存');
/* 1A 并发写多设备后立刻判定：新增 6m 天线并接到 ant6，随后立即发 6m 频率 */
const t0 = Date.now();
await Promise.all([
    saveDevice({id: 'ant-6m', name: 'ANT 6m', type: 'antenna', bands: '6m'}),
    saveDevice({id: 'ant-2m', name: 'ANT 2m', type: 'antenna', bands: '2m'}),
    saveDevice({id: 'ant-70', name: 'ANT 70cm', type: 'antenna', bands: '70cm'})
]);
await saveLink({a_device: 'sw-g', a_port: 'ant6', b_device: 'ant-6m', b_port: 'in'});
const saveMs = Date.now() - t0;
const mark = marks();
await sendRaw(50100);
await delay(1800);
let cmds = cmdsSince(mark);
const first = cmds[0] || null;
const cacheRows = {saves: saveMs + 'ms', dispatch: first ? first.at - mark.at : null,
    targets: cmds.map(item => item.text.replace(/^CMD sw-g target=/, '')), log: appSince(mark).slice(-1)[0]};
console.log('1A', JSON.stringify(cacheRows));
note('1A 并发写 3 台设备 + 1 条连线后立刻判定读到新配置',
    !!first && first.text.endsWith('ant6'), cacheRows);

/* 1B 读操作不失效：连续两次同频率报文，第二次不下发 */
const mark2 = marks();
await sendRaw(50100);
await delay(1400);
const again = cmdsSince(mark2);
note('1B 只读（缓存命中）不失效也不重复下发', again.length === 0, {cmds: again.length});
const viewB = await snapSw();
note('1C 缓存命中时判定仍用最新口位', (viewB.ports || {}).in === 'ant6' && viewB.verified === true,
    {ports: (viewB.ports || {}).in, verified: viewB.verified});

/* ---------- 项 3：100ms 防抖 ---------- */
section('项 3 防抖与时延');
const burst = [];
for (const [label, freqs, gap] of [
    ['单包 20m→40m', [7020], 0],
    ['一次 QSY 4 连包（同频，15ms 间隔）', [14020, 14020, 14020, 14020], 15],
    ['一次 QSY 4 连包（同频，40ms 间隔）', [21020, 21020, 21020, 21020], 40]
]) {
    const markB = marks();
    const tSend = Date.now();
    for (let index = 0; index < freqs.length; index += 1) {
        await sendRaw(freqs[index]);
        if (index < freqs.length - 1) await delay(gap);
    }
    await delay(1600);
    const found = cmdsSince(markB);
    burst.push({label, packets: freqs.length,
        publish: found[0] ? found[0].at - tSend : null,
        count: found.length,
        targets: found.map(item => item.text.replace(/^CMD sw-g target=/, '')),
        log: appSince(markB).slice(-1)[0] || null});
    console.log('防抖', JSON.stringify(burst[burst.length - 1]));
    await delay(600);
}
note('3A 报文 → 发布 ≤200ms', burst.every(item => item.publish !== null && item.publish <= 200),
    {rows: burst.map(item => ({label: item.label, publish: item.publish}))});
note('3B 同频连包合并为一次下发', burst.filter(item => item.packets > 1)
    .every(item => item.count === 1), {rows: burst.map(item => ({label: item.label, count: item.count}))});

/* ---------- 项 4：端到端 ---------- */
section('项 4 端到端');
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
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.selectOption('#opSeat', SEAT).catch(() => null);
await page.waitForTimeout(1500);
const e2e = [];
for (const [freq, target] of [[14020, 'ant1'], [7020, 'ant2'], [144200, 'ant4']]) {
    await cargs(Object.assign({in: target === 'ant2' ? 'ant3' : 'ant1'}, base));
    await delay(900);
    await page.evaluate(() => {
        window.__pr18 = [];
        const started = Date.now();
        const timer = setInterval(() => {
            const el = document.querySelector('#opAntSwitchNote');
            const cell = [...document.querySelectorAll('.op-station-meta-cell')]
                .find(item => (item.querySelector('span') || {}).textContent === '天线');
            window.__pr18.push({t: Date.now(),
                text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
                green: !!el && /(^|\s)good(\s|$)/.test(el.className),
                ant: cell && cell.querySelector('b') ? cell.querySelector('b').textContent : ''});
            if (Date.now() - started > 3400) clearInterval(timer);
        }, 40);
    });
    const markE = marks();
    const tSend = Date.now();
    await sendRaw(freq);
    await delay(120);
    const found = cmdsSince(markE);
    const cmdAt = found.length ? found[0].at : null;
    let verifiedAt = null;
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === target) { verifiedAt = Date.now(); break; }
        await delay(40);
    }
    await delay(2000);
    const sample = await page.evaluate(() => window.__pr18 || []);
    const green = sample.find(item => item.green && /已切换到/.test(item.text));
    e2e.push({freq, target, packetToPublish: cmdAt ? cmdAt - tSend : null,
        publishToVerified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        publishToUi: green && cmdAt ? green.t - cmdAt : null, greenText: green && green.text});
    console.log('端到端', JSON.stringify(e2e[e2e.length - 1]));
    await delay(900);
}
note('4A 报文 → 设备动作 ≤1 秒', e2e.every(item => item.packetToPublish !== null && item.packetToPublish <= 1000),
    {rows: e2e.map(item => item.packetToPublish)});
note('4B 下发 → 界面确认 0.3–0.6 秒（含 0.8 容差）',
    e2e.every(item => (item.publishToVerified !== null && item.publishToVerified <= 800)
        || (item.publishToUi !== null && item.publishToUi <= 800)),
    {rows: e2e.map(item => ({verified: item.publishToVerified, ui: item.publishToUi}))});
await page.screenshot({path: OUT + '/pr18-op.png'});
await browser.close();
fs.writeFileSync(OUT + '/pr18.json', JSON.stringify({cacheRows, burst, e2e, verdicts: results}, null, 1));
console.log('DONE ' + results.filter(item => item.ok).length + '/' + results.length);
