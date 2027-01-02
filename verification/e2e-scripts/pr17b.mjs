// PR #17 新版（bde793e）定向复验：VHF/UHF 单位、成功文案、慢 202 重复下发、时延。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import dgram from 'node:dgram';
import {radioInfoXml} from './radioinfo.mjs';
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
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []);
const cmdsSince = mark => lines(LOG).map((line, index) => ({at: Number(line.split(' ')[0]), index,
    text: line.split(' ').slice(1).join(' ')}))
    .filter(item => /^CMD sw-g /.test(item.text) && item.index >= mark.index);
const bandsSince = mark => lines(APPLOG).slice(mark.count)
    .map(line => {
        const found = line.match(/band-link: (S\d+) (\S+)->(\S+) (\S+) (\S+)/);
        return found ? {seat: found[1], from: found[2], to: found[3], reason: found[4], antenna: found[5]} : null;
    }).filter(Boolean);

/** 原样写入 <Freq>：本用例要覆盖各种单位写法，不能被 sender 的 kHz→Hz 归一改掉。 */
function sendRaw(freq) {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName>' +
        '<Freq>' + String(freq) + '</Freq><Mode>CW</Mode><OpCall>BG7TV</OpCall>' +
        '<IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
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
for (const id of ['radio-g', 'sw-g', 'ant-20', 'ant-40', 'ant-15', 'ant-2m', 'ant-70']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
const st = [];
st.push(await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}}));
st.push(await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '',
    access_method: 'custom', config: {out_count: '6'}, access: {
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
    }}));
const ants = [['ant-20', '20m'], ['ant-40', '40m'], ['ant-15', '15m'], ['ant-2m', '2m'], ['ant-70', '70cm']];
for (const [id, band] of ants) {
    st.push(await saveDevice({id, name: 'ANT ' + band, type: 'antenna', bands: band}));
}
console.log('设备', st.map(item => item.status).join(','));
const links = [{a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'}];
ants.forEach(([id], index) => links.push({a_device: 'sw-g', a_port: 'ant' + (index + 1), b_device: id, b_port: 'in'}));
for (const link of links) {
    const saved = await saveLink(link);
    if (saved.status >= 400) console.log('link 失败', JSON.stringify(link), saved.status);
}
const enabled = await api('/api/devices', {method: 'POST',
    body: {action: 'band-link', seat: SEAT, enabled: true, operator: 'BG7TV'}});
console.log('band-link', enabled.status, JSON.stringify(enabled.body));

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
await delay(1200);
const snapshotSwitch = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};

/* ---------- 项 1：VHF/UHF 频率单位 ---------- */
section('项 1 频率单位');
const send = async (freq, waitMs = 3000) => {
    const mark = {index: lines(LOG).length, count: lines(APPLOG).length};
    const t0 = Date.now();
    await sendRaw(freq);
    await delay(waitMs);
    const cmds = cmdsSince(mark);
    return {freq, dispatch: cmds.length ? cmds[0].at - t0 : null,
        targets: cmds.map(item => item.text.replace(/^CMD sw-g target=/, '')), bands: bandsSince(mark)};
};
const matrix = [];
const cases = [
    [144200, '2m', 'ant4'], [430000, '70cm', 'ant5'], [435000000, '70cm', null],
    [14420000, '2m', 'ant4'], [14025000, '20m', 'ant1'], [14025, '20m', null],
    [14.025, '20m', null], [7020000, '40m', 'ant2']
];
for (const [freq, band, target] of cases) {
    const row = await send(freq);
    row.expect = {band, target};
    matrix.push(row);
    console.log('单位', JSON.stringify(row));
}
const judgeBand = row => (row.bands.length ? row.bands[row.bands.length - 1].to : null);
note('1A VHF/UHF 判成 2m/70cm 且触发联动',
    judgeBand(matrix[0]) === '2m' && matrix[0].targets[0] === 'ant4'
    && judgeBand(matrix[1]) === '70cm' && matrix[1].targets[0] === 'ant5'
    && judgeBand(matrix[3]) === '2m' && matrix[3].targets[0] === 'ant4',
    {rows: [0, 1, 3].map(index => ({freq: matrix[index].freq, band: judgeBand(matrix[index]),
        targets: matrix[index].targets}))});
note('1B 70cm 的 Hz 写法（435000000）判成 70cm 且不重复下发',
    matrix[2].targets.length === 0 && (judgeBand(matrix[2]) === null || judgeBand(matrix[2]) === '70cm'),
    {row: {freq: matrix[2].freq, band: judgeBand(matrix[2]), targets: matrix[2].targets}});
note('1C HF 旧口径行为不变（14025000→20m、7020000→40m、14025/14.025 不重复下发）',
    judgeBand(matrix[4]) === '20m' && matrix[4].targets[0] === 'ant1'
    && judgeBand(matrix[7]) === '40m' && matrix[7].targets[0] === 'ant2'
    && matrix[5].targets.length === 0 && matrix[6].targets.length === 0,
    {rows: [4, 5, 6, 7].map(index => ({freq: matrix[index].freq, band: judgeBand(matrix[index]),
        targets: matrix[index].targets}))});

/* ---------- 项 3：慢 202 下的连换 ---------- */
section('项 3 慢 202 连换');
await cargs(Object.assign({in: 'ant1'}, base, {delay_ms: 400}));
await send(14020, 2500);
const slowRuns = [];
for (const [gap, steps] of [[150, [7020, 21020, 144200]], [400, [14020, 144200]]]) {
    const mark = {index: lines(LOG).length, count: lines(APPLOG).length};
    const t0 = Date.now();
    for (let index = 0; index < steps.length; index += 1) {
        await sendRaw(steps[index]);
        if (index < steps.length - 1) await delay(gap);
    }
    await delay(3000);
    const cmds = cmdsSince(mark);
    slowRuns.push({gap, steps, cmdCount: cmds.length,
        targets: cmds.map(item => item.text.replace(/^CMD sw-g target=/, '')),
        at: cmds.map(item => item.at - t0), bands: bandsSince(mark).map(item => item.from + '->' + item.to)});
    console.log('慢 202', JSON.stringify(slowRuns[slowRuns.length - 1]));
    await delay(800);
}
note('3A 慢 202 连换不重复下发同一口',
    slowRuns.every(run => run.targets.every((value, index) => index === 0 || value !== run.targets[index - 1])),
    {rows: slowRuns.map(run => run.targets)});
note('3B 下发顺序与波段顺序一致（末态为目标波段）',
    slowRuns[0].targets[slowRuns[0].targets.length - 1] === 'ant4'
    && slowRuns[1].targets[slowRuns[1].targets.length - 1] === 'ant4',
    {rows: slowRuns.map(run => ({targets: run.targets, bands: run.bands}))});
await cargs(Object.assign({in: 'ant1'}, base));

/* ---------- 项 4 + 项 2：时延与成功文案 ---------- */
section('项 4 时延 + 项 2 文案');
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

const latency = [];
for (const [freq, target, name] of [[7020, 'ant2', 'ANT 40m'], [144200, 'ant4', 'ANT 2m'], [14020, 'ant1', 'ANT 20m']]) {
    await cargs(Object.assign({in: target === 'ant2' ? 'ant3' : 'ant1'}, base, {echo: false}));
    await delay(900);
    await page.evaluate(() => {
        window.__pr17 = [];
        const started = Date.now();
        const timer = setInterval(() => {
            const el = document.querySelector('#opAntSwitchNote');
            window.__pr17.push({t: Date.now(), text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
                green: !!el && /(^|\s)good(\s|$)/.test(el.className)});
            if (Date.now() - started > 3200) clearInterval(timer);
        }, 40);
    });
    const mark = {index: lines(LOG).length, count: lines(APPLOG).length};
    const t0 = Date.now();
    await sendRaw(freq);
    const cmds = cmdsSince(mark);
    const cmdAt = cmds.length ? cmds[0].at : null;
    let verifiedAt = null;
    for (let index = 0; index < 80; index += 1) {
        const view = await snapshotSwitch();
        if (view.verified && (view.ports || {}).in === target) {
            verifiedAt = Date.now();
            break;
        }
        await delay(40);
    }
    await delay(2000);
    const sample = await page.evaluate(() => window.__pr17 || []);
    const green = sample.find(item => item.green && /已切换到/.test(item.text));
    latency.push({freq, dispatch: cmdAt ? cmdAt - t0 : null,
        cmdToVerified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        cmdToGreen: green && cmdAt ? green.t - cmdAt : null, greenText: green && green.text,
        expect: name, cmdCount: cmds.length});
    await delay(1200);
}
console.log('时延与文案', JSON.stringify(latency));
note('4A 换波段 → 下发 ≤1 秒', latency.every(item => item.dispatch !== null && item.dispatch <= 1000),
    {rows: latency.map(item => item.dispatch)});
note('4B 下发 → verified / 绿色 0.3–0.6 秒（±0.2 容差）',
    latency.every(item => item.cmdToVerified !== null && item.cmdToVerified <= 800),
    {rows: latency.map(item => ({verified: item.cmdToVerified, green: item.cmdToGreen}))});
note('2A 联动成功提示与手动同一文案「已切换到 …（设备已回执）」',
    latency.every(item => item.greenText && item.greenText === '已切换到 ' + item.expect + '（设备已回执）'),
    {texts: latency.map(item => item.greenText)});
await page.screenshot({path: OUT + '/pr17b-op.png'});
await browser.close();

fs.writeFileSync(OUT + '/pr17b.json', JSON.stringify({matrix, slowRuns, latency, verdicts: results}, null, 1));
console.log('DONE ' + results.filter(item => item.ok).length + '/' + results.length);
