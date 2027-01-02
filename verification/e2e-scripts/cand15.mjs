// 7b3011f 定向复验：文案优先级、route steps verified、同毫秒容差、回归。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, section, delay, BASE} from './api.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const OUT = '/tmp/dx-e2e/evidence';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const PROBE_KEYS = ['probes', 'since', 'last_at', 'last_error', 'cached', 'last_values'];
const hasProbe = obj => !!obj && PROBE_KEYS.every(key => key in obj);

await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const cargs = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});
async function swState() {
    const body = (await api('/api/devices')).body;
    const view = (body.switches || {})['sw-g'] || {};
    return {ports: (view.ports || {}).in || null, commanded: (view.commanded || {}).in || null,
        verified: !!view.verified, state: view.state, probe: view.readback_probe || null,
        lastReport: Date.parse(((body.customs || {})['sw-g'] || {}).last_report || '') || 0};
}
async function waitVerified(port, timeoutMs = 8000) {
    const t0 = Date.now();
    for (;;) {
        const state = await swState();
        if (state.ports === port && state.verified) return state;
        if (Date.now() - t0 > timeoutMs) return Object.assign({timeout: true}, state);
        await delay(120);
    }
}

section('夹具');
const ALL = ['radio-g', 'sw-g', 'ant-g1', 'ant-g2', 'ant-g3',
    'radio-m', 'sw-m', 'ant-m1', 'ant-m2'];
for (const id of ALL) await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
const st = [];
st.push(await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '7', computer: 'PC-G', model: 'IC-7610'}, access: {}}));
st.push(await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18845, topic_prefix: 'e2e/pv/sw-g',
            poll_interval_ms: 500, timeout_ms: 900},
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
st.push(await saveDevice({id: 'ant-g1', name: 'G 20m A', type: 'antenna', bands: '20m'}));
st.push(await saveDevice({id: 'ant-g2', name: 'G 20m B', type: 'antenna', bands: '20m'}));
st.push(await saveDevice({id: 'ant-g3', name: 'G 6m', type: 'antenna', bands: '6m'}));
st.push(await saveDevice({id: 'radio-m', name: 'Radio M', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '8', computer: 'PC-H', model: 'IC-7610'}, access: {}}));
st.push(await saveDevice({id: 'sw-m', name: 'M 型号切换器', type: 'switch', bands: '',
    config: {brand: 'wa4mcm', model: '1x4', host: '127.0.0.1', port: '18850', out_count: '4'}, access: {}}));
st.push(await saveDevice({id: 'ant-m1', name: 'M 20m A', type: 'antenna', bands: '20m'}));
st.push(await saveDevice({id: 'ant-m2', name: 'M 20m B', type: 'antenna', bands: '20m'}));
console.log('设备', st.map(item => item.status).join(','),
    JSON.stringify(st.filter(item => item.status >= 400).map(item => item.body && item.body.error)));
for (const link of [
    {a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant1', b_device: 'ant-g1', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant2', b_device: 'ant-g2', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant3', b_device: 'ant-g3', b_port: 'in'},
    {a_device: 'radio-m', a_port: 'out', b_device: 'sw-m', b_port: 'in'},
    {a_device: 'sw-m', a_port: 'ant1', b_device: 'ant-m1', b_port: 'in'},
    {a_device: 'sw-m', a_port: 'ant2', b_device: 'ant-m2', b_port: 'in'}]) {
    const saved = await saveLink(link);
    if (saved.status >= 400) console.log('link 失败', JSON.stringify(link), saved.status, saved.body);
}
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await delay(1500);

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
page.on('pageerror', error => console.log('PAGEERROR', error.message));
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1200);
for (const [station, nr] of [['PC-G', '7'], ['PC-H', '8']]) {
    await sendFreq(14020, {station, radioNr: nr, opCall: 'BG7TV'});
    await delay(250);
}
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(2000);

const note = () => page.evaluate(() => {
    const el = document.querySelector('#opAntSwitchNote');
    const station = document.querySelector('#opStationNote');
    return {text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: el ? el.className : '', green: !!el && /(^|\s)good(\s|$)/.test(el.className),
        station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''};
});

/* ---------- 项 2：acked + 口位不一致 ---------- */
section('项 2 acked + 口位不一致文案');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await page.waitForTimeout(7000);
await cargs({stuck: true, interval_ms: 800});
await delay(1200);
const acked = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 11000) {
        const el = document.querySelector('#opAntSwitchNote');
        const station = document.querySelector('#opStationNote');
        out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: el ? el.className : '', green: !!el && /(^|\s)good(\s|$)/.test(el.className),
            station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''});
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return out;
});
const want = '已发送，设备未回执（回读位置仍为 ant1）';
const hits = acked.filter(item => item.text === want);
const lastA = acked[acked.length - 1];
console.log('项2 采样', JSON.stringify(acked.filter((item, index) => index % 10 === 0)));
verdict('2A 天线区写「回读位置仍为 ant1」', lastA.text === want, {text: lastA.text, cls: lastA.cls});
verdict('2B 电台卡同一句', lastA.station === want, {station: lastA.station});
verdict('2C ACK 不再顶掉 mismatch（11 秒内一直是这句）',
    hits.length >= 100 && acked.every(item => item.text === want || item.text === ''), {hits: hits.length});
verdict('2D 不出绿色', acked.filter(item => item.green).length === 0,
    {green: acked.filter(item => item.green).length});

/* ---------- 项 3：route 命中时 steps[0].verified / hit ---------- */
section('项 3 route steps 真实 verified');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await cargs({in: 'ant1', interval_ms: 5000, echo: true, ack: true, stuck: false, delay_ms: 250,
    split_ack: false, align: true});
await delay(800);
const route = await command('ant-g2', {command: 'route', device_id: 'ant-g2'}, 'S7');
const step = ((route.body || {}).steps || [])[0] || {};
console.log('route 202', JSON.stringify(step));
verdict('3A steps[0].verified === true', step.verified === true, {step});
verdict('3B steps[0].readback_probe.hit === true 且六项齐全',
    hasProbe(step.readback_probe) && step.readback_probe.hit === true, {probe: step.readback_probe});
const modelRoute = await command('ant-m2', {command: 'route', device_id: 'ant-m2'}, 'S8');
const modelStep = ((modelRoute.body || {}).steps || [])[0] || {};
console.log('型号 route 202', JSON.stringify(modelStep));
verdict('3C 型号链路 steps[0].verified === true',
    modelStep.verified === true, {verified: modelStep.verified, state: modelStep.state});

/* ---------- 项 4：同毫秒 ACK + 回读帧 ---------- */
section('项 4 同毫秒 ACK+回读帧');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await cargs({in: 'ant1', interval_ms: 5000, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: true, align: true});
await delay(800);
const sameMs = [];
for (const target of ['ant-g2', 'ant-g1']) {
    const t0 = Date.now();
    await command(target, {command: 'route', device_id: target}, 'S7');
    const port = target === 'ant-g2' ? 'ant2' : 'ant1';
    let verifiedAt = null;
    for (let index = 0; index < 40; index += 1) {
        await delay(50);
        const state = await swState();
        if (state.verified && state.ports === port) { verifiedAt = Date.now() - t0; break; }
    }
    sameMs.push({target, verifiedAt});
}
console.log('同毫秒', JSON.stringify(sameMs));
verdict('4A 同毫秒 ACK+回读仍 <900ms 命中',
    sameMs.every(item => item.verifiedAt !== null && item.verifiedAt < 900), {sameMs});

/* ---------- 项 5：回归 ---------- */
section('项 5 回归');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
const mainSrc = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.48')).text();
verdict('R1 版本位 main/op-page 2.4.48、i18n 2.4.36、op.css 1.6.12',
    indexHtml.includes('js/main.mjs?v=2.4.48') && indexHtml.includes('js/i18n.js?v=2.4.36')
    && indexHtml.includes('css/op.css?v=1.6.12') && mainSrc.includes('antSwitchMismatch'),
    {main: indexHtml.includes('js/main.mjs?v=2.4.48')});

await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
const bm = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g3"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 12000) {
        const el = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: el ? el.className : ''});
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return out;
});
const bmFirst = bm.find(item => /该波段没有可用天线/.test(item.text));
const bmKeep = bmFirst && bm.filter(item => item.t >= bmFirst.t)
    .every(item => /该波段没有可用天线/.test(item.text));
verdict('R2 band-mismatch 黄色 12 秒不被顶掉', !!bmKeep
    && /op-antswitch-pending/.test(bmFirst.cls) && !/指令发送失败/.test(bmFirst.text),
    {first: bmFirst && bmFirst.text, last: bm[bm.length - 1].text});

/* 正常换口出绿色 */
await page.waitForTimeout(1200);
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await page.waitForTimeout(6500);
const okRun = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 3000) {
        const el = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            green: !!el && /(^|\s)good(\s|$)/.test(el.className)});
        await new Promise(resolve => setTimeout(resolve, 60));
    }
    return out;
});
const greenHit = okRun.find(item => item.green && item.text);
verdict('R3 正常换口出绿色且 ≤1.5 秒', !!greenHit && greenHit.t <= 1500,
    {greenAt: greenHit && Math.round(greenHit.t), text: greenHit && greenHit.text});

fs.writeFileSync(OUT + '/cand15-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand15-detail.json', JSON.stringify({acked: acked.filter((item, index) => index % 5 === 0),
    route: route.body, modelRoute: modelRoute.body, sameMs, okRun: okRun.filter((item, index) => index % 5 === 0)}, null, 1));
await page.screenshot({path: OUT + '/cand15-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
