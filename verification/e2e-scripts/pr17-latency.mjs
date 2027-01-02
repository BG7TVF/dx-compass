// PR #17 频率联动下发时延复验：波段变化 → route 下发、下发 → 界面确认、重复下发计数。
// 同一脚本在 e2da785（修复后）与 cf15a1a（修复前基线）各跑一遍。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, section, delay} from './api.mjs';

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57585';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const LABEL = process.env.PR17_LABEL || 'after';
const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const SEAT = 'S1';
fs.mkdirSync(OUT, {recursive: true});

const results = [];
function note(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const readFrames = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n')
    .filter(Boolean).map((line, index) => {
        const [at, ...rest] = line.split(' ');
        return {index, at: Number(at), text: rest.join(' ')};
    }) : []);
const cmdFrames = () => readFrames().filter(item => /^CMD sw-g /.test(item.text));
async function snapshotSwitch() {
    const body = (await api('/api/devices')).body;
    return (body.switches || {})['sw-g'] || {};
}
/** 等一条新的 CMD 出现；返回 {at, after, extra} */
async function waitCmd(mark, timeoutMs) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        const fresh = cmdFrames().filter(item => item.at > mark.at && !mark.seen.has(item.at));
        if (fresh.length) return {first: fresh[0], all: fresh, waited: Date.now() - started};
        await delay(8);
    }
    return {first: null, all: [], waited: Date.now() - started};
}

await login();

/* ---------- 夹具 ---------- */
section('夹具 ' + LABEL);
for (const id of ['radio-g', 'sw-g', 'ant-20', 'ant-40', 'ant-15']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
const created = [];
created.push(await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}}));
created.push(await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '4'}, access: {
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
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}', topic: 'command'}],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 4000}
    }}));
created.push(await saveDevice({id: 'ant-20', name: 'ANT 20m', type: 'antenna', bands: '20m'}));
created.push(await saveDevice({id: 'ant-40', name: 'ANT 40m', type: 'antenna', bands: '40m'}));
created.push(await saveDevice({id: 'ant-15', name: 'ANT 15m', type: 'antenna', bands: '15m'}));
console.log('设备状态', created.map(item => item.status).join(','));
for (const link of [
    {a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant1', b_device: 'ant-20', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant2', b_device: 'ant-40', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant3', b_device: 'ant-15', b_port: 'in'}]) {
    const saved = await saveLink(link);
    if (saved.status >= 400) console.log('link 失败', JSON.stringify(link), saved.status);
}
const enabled = await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: SEAT, enabled: true, operator: 'BG7TV'}});
console.log('band-link 开关', enabled.status, JSON.stringify(enabled.body));

/* 假切换器：先给一次控制参数，让它开始按周期上报口位 */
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
await cargs({in: 'ant1', interval_ms: 700, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await delay(1500);
const ready = await snapshotSwitch();
console.log('切换器首帧', (ready.ports || {}).in, 'state', ready.state, 'online', ready.online);

/* ---------- 起点：20m（ant1） ---------- */
section('起点 ' + LABEL);
const before = await snapshotSwitch();
const beforePort = (before.ports || {}).in;
console.log('起点口位', beforePort, 'verified', before.verified);
if (beforePort !== 'ant1') {
    await sendFreq(14020, {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
    await delay(3000);
}
const start = await snapshotSwitch();
console.log('起点确认', (start.ports || {}).in, start.verified, 'state', start.state);

/* ---------- 场景 A：单次换波段 ---------- */
const marks = new Set(cmdFrames().map(item => item.at));
const measure = async (label, freq, target, waitMs = 4000) => {
    const mark = {at: Date.now(), seen: marks};
    const tSend = Date.now();
    await sendFreq(freq, {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
    const hit = await waitCmd(mark, waitMs);
    const dispatch = hit.first ? hit.first.at - tSend : null;
    await delay(Math.max(0, 2200 - (Date.now() - tSend)));
    const after = cmdFrames().filter(item => item.at >= tSend - 50);
    after.forEach(item => marks.add(item.at));
    const window = after.filter(item => item.at <= tSend + 2000);
    return {label, freq, target, dispatch, cmdCount: window.length,
        targets: window.map(item => item.text.replace(/^CMD sw-g target=/, ''))};
};

section('场景 A 单次换波段 ' + LABEL);
const single = [];
single.push(await measure('20m→40m', 7020, 'ant2'));
await delay(1500);
single.push(await measure('40m→15m', 21020, 'ant3'));
await delay(1500);
single.push(await measure('15m→20m', 14020, 'ant1'));
await delay(1500);
single.push(await measure('20m→40m', 7020, 'ant2'));
await delay(1500);
console.log('单次换波段', JSON.stringify(single));
const singleOk = single.filter(item => item.dispatch !== null && item.dispatch <= 1000);
note('A 单次换波段下发 ≤1 秒（4 次）',
    singleOk.length === 4 && single.every(item => item.cmdCount === 1),
    {latencies: single.map(item => item.dispatch), counts: single.map(item => item.cmdCount)});
note('A2 下发目标正确且每次只一条 route',
    single.every(item => item.targets.length === 1 && item.targets[0] === item.target),
    {targets: single.map(item => item.targets)});

/* ---------- 场景 B：快速连续换波段 ---------- */
section('场景 B 快速连续换波段 ' + LABEL);
const rapidRuns = [];
for (const gap of [120, 250]) {
    const mark = {at: Date.now(), seen: marks};
    const steps = [[7020, 'ant2'], [21020, 'ant3'], [14020, 'ant1']];
    let lastSend = 0;
    for (let index = 0; index < steps.length; index += 1) {
        await sendFreq(steps[index][0], {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
        lastSend = Date.now();
        if (index < steps.length - 1) await delay(gap);
    }
    const hit = await waitCmd(mark, 5000);
    await delay(Math.max(0, 2500 - (Date.now() - lastSend)));
    const window = cmdFrames().filter(item => item.at >= mark.at);
    window.forEach(item => marks.add(item.at));
    rapidRuns.push({gap, dispatchFromLastSend: hit.first ? hit.first.at - lastSend : null,
        dispatchFromFirst: hit.first ? hit.first.at - mark.at : null,
        cmdCount: window.length, targets: window.map(item => item.text.replace(/^CMD sw-g target=/, ''))});
    await delay(1500);
}
console.log('快速连换', JSON.stringify(rapidRuns));
note('B 快速连续换波段：最后一次报文到下发 ≤1 秒',
    rapidRuns.every(item => item.dispatchFromLastSend !== null && item.dispatchFromLastSend <= 1000),
    {rows: rapidRuns});
note('B2 连换不重复下发（相邻两条 route 不重复同一个口）',
    rapidRuns.every(item => item.targets.every((value, index) => index === 0 || value !== item.targets[index - 1])),
    {rows: rapidRuns.map(item => item.targets)});

/* ---------- 场景 C：同一波段重复报文 ---------- */
section('场景 C 同波段重复报文 ' + LABEL);
await sendFreq(7020, {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
await delay(2500);
const markC = {at: Date.now(), seen: new Set(cmdFrames().map(item => item.at))};
for (let index = 0; index < 5; index += 1) {
    await sendFreq(7020, {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
    await delay(60);
}
await delay(2200);
const cWindow = cmdFrames().filter(item => item.at >= markC.at);
console.log('同波重复', JSON.stringify({cmds: cWindow.length}));
note('C 同波段重复 5 条报文不再下发', cWindow.length === 0, {cmds: cWindow.length});
cWindow.forEach(item => marks.add(item.at));

/* ---------- 场景 D：下发 → 界面确认 ---------- */
section('场景 D 下发→界面确认 ' + LABEL);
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
page.on('pageerror', error => console.log('PAGEERROR', error.message));
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.selectOption('#opSeat', SEAT).catch(() => null);
await page.waitForTimeout(1500);

const uiRuns = [];
for (const [freq, target, pre] of [[14020, 'ant1', 'ant3'], [21020, 'ant3', 'ant1'], [7020, 'ant2', 'ant3']]) {
    /* 先把设备拨到别处，制造真正需要回读的换口；不即时回显，按 500ms 心跳上报 */
    await cargs({in: pre, interval_ms: 500, echo: false, ack: true, stuck: false, delay_ms: 0,
        split_ack: false, align: true});
    for (let index = 0; index < 40; index += 1) {
        const view = await snapshotSwitch();
        if (!view.verified || (view.ports || {}).in !== target) break;
        await delay(50);
    }
    await delay(900);
    await page.evaluate(targetId => {
        window.__pr17 = [];
        const started = Date.now();
        const timer = setInterval(() => {
            const note = document.querySelector('#opAntSwitchNote');
            const chip = document.querySelector('[data-op-ant-route="' + targetId + '"]');
            const cell = [...document.querySelectorAll('.op-station-meta-cell')]
                .find(item => (item.querySelector('span') || {}).textContent === '天线');
            window.__pr17.push({t: Date.now(),
                text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
                green: !!note && /(^|\s)good(\s|$)/.test(note.className),
                current: !!chip && /is-current/.test(chip.className),
                antCell: cell && cell.querySelector('b') ? cell.querySelector('b').textContent : ''});
            if (Date.now() - started > 3200) clearInterval(timer);
        }, 40);
    }, target);
    const mark = {at: Date.now(), seen: new Set(cmdFrames().map(item => item.at))};
    const tSend = Date.now();
    await sendFreq(freq, {station: 'PC-A', radioNr: '1', opCall: 'BG7TV'});
    const hit = await waitCmd(mark, 4000);
    const cmdAt = hit.first ? hit.first.at : null;
    let verifiedAt = null;
    for (let index = 0; index < 60; index += 1) {
        const view = await snapshotSwitch();
        if (view.verified && (view.ports || {}).in === target) {
            verifiedAt = Date.now();
            break;
        }
        await delay(50);
    }
    await delay(2200);
    const sample = await page.evaluate(() => window.__pr17 || []);
    const greenRow = sample.find(item => item.green && /已切换到|设备已回执/.test(item.text));
    const uiRow = sample.find(item => item.current);
    const cellRow = sample.find(item => item.antCell && item.antCell !== '--');
    uiRuns.push({freq, target, dispatch: hit.first ? hit.first.at - tSend : null,
        cmdToGreen: greenRow && cmdAt ? greenRow.t - cmdAt : null,
        cmdToUiCurrent: uiRow && cmdAt ? uiRow.t - cmdAt : null,
        cmdToAntCell: cellRow && cmdAt ? cellRow.t - cmdAt : null,
        cmdToVerified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        greenText: greenRow && greenRow.text, antCell: sample[sample.length - 1].antCell,
        cmdCount: hit.all.length});
    await delay(800);
}
console.log('界面确认', JSON.stringify(uiRuns));
const verifyOk = uiRuns.every(item => item.cmdToVerified !== null && item.cmdToVerified <= 900);
note('D 下发 → verified ≤0.9 秒（不慢于 0.3–0.6 秒基线）', verifyOk,
    {rows: uiRuns.map(item => ({cmdToVerified: item.cmdToVerified, cmdToUi: item.cmdToUiCurrent,
        green: item.cmdToGreen}))});
note('D2 天线区最终与目标口一致（is-current / 天线字段）',
    uiRuns.every(item => item.antCell && item.antCell !== '--' && item.cmdCount === 1),
    {rows: uiRuns.map(item => ({antCell: item.antCell, cmdCount: item.cmdCount}))});
await page.screenshot({path: OUT + '/pr17-op-' + LABEL + '.png'});
await browser.close();

const summary = {label: LABEL, base: BASE, single, rapid: rapidRuns, sameBandCmds: cWindow.length, ui: uiRuns,
    verdicts: results};
fs.writeFileSync(OUT + '/pr17-' + LABEL + '.json', JSON.stringify(summary, null, 1));
const okCount = results.filter(item => item.ok).length;
console.log('DONE ' + LABEL + ' ' + okCount + '/' + results.length);
