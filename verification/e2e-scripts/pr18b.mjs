// PR #18b（f957887）定向复验：联动绿字、静默不阻塞、拒绝提示、时延。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {login, api, saveDevice, saveLink, section, delay} from './api.mjs';

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57585';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const SEAT = 'S1';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
const note = (name, ok, detail) => {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
};
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const cmdsSince = mark => lines(LOG).map((line, index) => ({index,
    at: Number(line.split(' ')[0]), text: line.split(' ').slice(1).join(' ')}))
    .filter(item => /^CMD sw-g /.test(item.text) && item.index >= mark);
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
const ids = ['radio-g', 'sw-g', 'ant-20', 'ant-40', 'ant-15', 'ant-2m', 'ant-70'];
for (const id of ids) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}});
await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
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
    }});
const ants = [['ant-20', '20m'], ['ant-40', '40m'], ['ant-15', '15m'], ['ant-2m', '2m'], ['ant-70', '70cm']];
for (const [id, band] of ants) await saveDevice({id, name: 'ANT ' + band, type: 'antenna', bands: band});
const links = [{a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'}];
ants.forEach(([id], index) => links.push({a_device: 'sw-g', a_port: 'ant' + (index + 1), b_device: id, b_port: 'in'}));
for (const link of links) await saveLink(link);
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: SEAT, enabled: true, operator: 'BG7TV'}});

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
const base = {interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
await cargs(Object.assign({in: 'ant1'}, base));
await delay(1200);
const waitCmd = async (mark, timeout = 1500) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
        const found = cmdsSince(mark);
        if (found.length) return found;
        await delay(10);
    }
    return [];
};
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
await sendRaw(14020);
await delay(2000);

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

const collect = async ms => page.evaluate(windowMs => {
    window.__pr = [];
    const started = Date.now();
    const timer = setInterval(() => {
        const el = document.querySelector('#opAntSwitchNote');
        window.__pr.push({t: Date.now(), text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: el ? el.className : '', green: !!el && /(^|\s)good(\s|$)/.test(el.className),
            bad: !!el && /(^|\s)bad(\s|$)/.test(el.className),
            toast: [...document.querySelectorAll('#toast, .toast, [id^=toast]')]
                .map(item => item.textContent.replace(/\s+/g, ' ').trim()).join(' | '),
            toasts: document.querySelectorAll('#toast.show, .toast.show').length});
        if (Date.now() - started > windowMs) clearInterval(timer);
    }, 40);
}, ms);

/* ---------- 项 1：联动绿字（多次换波段） ---------- */
section('项 1 联动绿字');
const greens = [];
for (const [freq, target, name] of [[7020, 'ant2', 'ANT 40m'], [144200, 'ant4', 'ANT 2m'], [21020, 'ant3', 'ANT 15m']]) {
    await cargs(Object.assign({in: target === 'ant2' ? 'ant3' : 'ant1'}, base));
    await delay(900);
    await collect(3600);
    const mark = lines(LOG).length;
    const t0 = Date.now();
    await sendRaw(freq);
    const found = await waitCmd(mark);
    const hit = found[0] || null;
    await delay(3600);
    const sample = await page.evaluate(() => window.__pr || []);
    const green = sample.filter(item => item.green && /已切换到/.test(item.text)).slice(-1)[0];
    greens.push({freq, target, packetToPublish: hit ? hit.at - t0 : null,
        publishToGreen: green && hit ? green.t - hit.at : null, text: green && green.text, expect: name,
        sawYellow: sample.some(item => /未回执/.test(item.text))});
    console.log('绿字', JSON.stringify(greens[greens.length - 1]));
    await delay(600);
}
note('1A 联动换口后必出绿字「已切换到 {天线}（设备已回执）」',
    greens.every(item => item.text === '已切换到 ' + item.expect + '（设备已回执）'),
    {texts: greens.map(item => item.text)});
note('1B 多次换波段不丢提示（3/3）', greens.filter(item => item.text).length === 3,
    {texts: greens.map(item => !!item.text)});

/* ---------- 项 1C：手动点击路径不变 ---------- */
section('项 1C 手动点击');
await collect(3200);
await page.click('[data-op-ant-route="ant-1"]').catch(() => null);
await delay(3200);
const manualSample = await page.evaluate(() => window.__pr || []);
const manualGreen = manualSample.filter(item => item.green && /已切换到/.test(item.text)).slice(-1)[0];
note('1C 手动点击仍出同一句绿字', !!manualGreen && /（设备已回执）/.test(manualGreen.text),
    {text: manualGreen && manualGreen.text});

/* ---------- 项 2：静默设备 ---------- */
section('项 2 静默设备');
await cargs(Object.assign({in: 'ant1'}, base, {interval_ms: 6000, echo: false, ack: false, delay_ms: 6000}));
await delay(1200);
await collect(4200);
const markQ = lines(LOG).length;
const tq = Date.now();
await sendRaw(7020);
await delay(700);
const midSample = await page.evaluate(() => window.__pr || []);
const midSnap = await snapSw();
const markQ2 = lines(LOG).length;
const tq2 = Date.now();
await sendRaw(21020);
await delay(900);
const found2 = await waitCmd(markQ2);
const firstFound = await waitCmd(markQ, 500);
const quietDispatch = {first: firstFound.map(item => item.text), second: found2.map(item => item.text),
    firstMs: (firstFound[0] ? firstFound[0].at - tq : null),
    secondMs: found2[0] ? found2[0].at - tq2 : null,
    verified: midSnap.verified, ports: (midSnap.ports || {}).in,
    yellow: midSample.filter(item => /未回执/.test(item.text)).map(item => item.text).slice(-1)[0] || ''};
console.log('静默', JSON.stringify(quietDispatch));
note('2A 静默时联动下发仍毫秒级返回、不被 ACK 拖住',
    quietDispatch.firstMs !== null && quietDispatch.firstMs <= 300
    && quietDispatch.secondMs !== null && quietDispatch.secondMs <= 300, quietDispatch);
note('2B 静默期间不出绿、不出 verified，黄字可见',
    quietDispatch.verified === false && /已发送，设备未回执/.test(quietDispatch.yellow),
    {verified: quietDispatch.verified, yellow: quietDispatch.yellow});
/* 恢复：第一帧回读即 verified，且旧回读（ant2）不会把当前通路误标 */
const beforeRestore = await snapSw();
await cargs(Object.assign({in: 'ant3'}, base));
const restoreStart = Date.now();
let restoreAt = null;
for (let index = 0; index < 60; index += 1) {
    const view = await snapSw();
    if (view.verified && (view.ports || {}).in === 'ant3') { restoreAt = Date.now() - restoreStart; break; }
    await delay(50);
}
const afterRestore = await snapSw();
note('2C 恢复后第一帧回读即 verified，旧口位不会误标',
    beforeRestore.verified === false && restoreAt !== null && restoreAt <= 1200
    && (afterRestore.ports || {}).in === 'ant3' && afterRestore.verified === true,
    {before: {verified: beforeRestore.verified, ports: (beforeRestore.ports || {}).in},
        restoreMs: restoreAt, after: {verified: afterRestore.verified, ports: (afterRestore.ports || {}).in}});

/* ---------- 项 3：no-antenna 提示 ---------- */
section('项 3 拒绝提示');
await cargs(Object.assign({in: 'ant3'}, base));
await delay(900);
await collect(6000);
const markN = lines(LOG).length;
await sendRaw(50100);
await delay(6000);
const rejectSample = await page.evaluate(() => window.__pr || []);
const rejectTexts = rejectSample.map(item => item.text + ' ' + (item.toast || ''))
    .filter(text => /没有可用天线|未下发|no-antenna/.test(text));
const toastCount = rejectSample.filter(item => item.toasts > 0).length;
const rejectCmds = cmdsSince(markN).length;
console.log('拒绝', JSON.stringify({samples: rejectTexts.slice(-2), toastSamples: toastCount, cmds: rejectCmds}));
note('3A no-antenna 有可见提示且不下发', rejectTexts.length > 0 && rejectCmds === 0,
    {text: rejectTexts.slice(-1)[0] || '', cmds: rejectCmds});
const rejectDistinct = [...new Set(rejectTexts.map(text => text.replace(/^.*?(该波段|没有可用天线)/, '$1').slice(0, 60)))];
note('3B 不重复刷屏（同一结论只提示一次）', rejectDistinct.length <= 2,
    {distinct: rejectDistinct});
await page.screenshot({path: OUT + '/pr18b-op.png'});
await browser.close();

const lats = greens.map(item => item.packetToPublish);
note('4A 报文 → 发布 ≈150ms（≤300ms 容差）', lats.every(value => value !== null && value <= 300), {lats});
note('4B 报文 → 设备动作 ≤1 秒', lats.every(value => value !== null && value <= 1000), {lats});
fs.writeFileSync(OUT + '/pr18b.json', JSON.stringify({greens, manual: manualGreen, quiet: quietDispatch,
    reject: {texts: rejectTexts.slice(-1), toastSamples: toastCount, cmds: rejectCmds}, verdicts: results}, null, 1));
console.log('DONE ' + results.filter(item => item.ok).length + '/' + results.length);
