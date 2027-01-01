// 80620e2 定向复验：首帧采用（不看 ACK 记账）、两档文案一致性、回归。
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
const ACKED = '已回执·未回读（回读位置仍为 ant1）';
const UNACKED = '已发送，设备未回执（回读位置仍为 ant1）';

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
        verified: !!view.verified, state: view.state, probe: view.readback_probe || null};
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
for (const id of ['radio-g', 'sw-g', 'ant-g1', 'ant-g2', 'ant-g3', 'radio-m', 'sw-m', 'ant-m1', 'ant-m2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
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
    if (saved.status >= 400) console.log('link 失败', JSON.stringify(link), saved.status);
}
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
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

/* ---------- 项 1：首帧采用（ACK 与状态帧同毫秒/略早） ---------- */
section('项 1 首帧采用');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await cargs({in: 'ant1', interval_ms: 5000, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: true, align: true});
await delay(800);
const frames = [];
for (const target of ['ant-g2', 'ant-g1']) {
    const t0 = Date.now();
    const res = await command(target, {command: 'route', device_id: target}, 'S7');
    const port = target === 'ant-g2' ? 'ant2' : 'ant1';
    let verifiedAt = null;
    for (let index = 0; index < 60; index += 1) {
        await delay(50);
        const state = await swState();
        if (state.verified && state.ports === port) { verifiedAt = Date.now() - t0; break; }
    }
    const step = ((res.body || {}).steps || [])[0] || {};
    frames.push({target, verifiedAt, stepVerified: step.verified,
        probes: step.readback_probe && step.readback_probe.probes,
        hit: step.readback_probe && step.readback_probe.hit});
}
console.log('首帧（ACK+状态同毫秒）', JSON.stringify(frames));
verdict('1A 同毫秒首帧即确认（<900ms，不必等下一拍心跳）',
    frames.every(item => item.verifiedAt !== null && item.verifiedAt < 900), {frames});
/* 帧略早于命令时间：设备 0ms 延迟，命令前最后一帧与命令同毫秒 */
await cargs({in: 'ant1', interval_ms: 900, echo: true, ack: false, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await delay(600);
const noAck = [];
for (const target of ['ant-g2', 'ant-g1']) {
    const t0 = Date.now();
    await command(target, {command: 'route', device_id: target}, 'S7');
    const port = target === 'ant-g2' ? 'ant2' : 'ant1';
    let verifiedAt = null;
    for (let index = 0; index < 60; index += 1) {
        await delay(50);
        const state = await swState();
        if (state.verified && state.ports === port) { verifiedAt = Date.now() - t0; break; }
    }
    noAck.push({target, verifiedAt});
}
console.log('首帧（无 ACK，靠回读）', JSON.stringify(noAck));
verdict('1B 无 ACK 设备首帧也 <900ms 确认',
    noAck.every(item => item.verifiedAt !== null && item.verifiedAt < 900), {noAck});

/* ---------- 项 3：两档文案 ---------- */
section('项 3 两档文案');
async function readNote() {
    return page.evaluate(() => {
        const el = document.querySelector('#opAntSwitchNote');
        const station = document.querySelector('#opStationNote');
        return {text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: el ? el.className : '', green: !!el && /(^|\s)good(\s|$)/.test(el.className),
            station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''};
    });
}
/* 3A：已回执 + 口位不一致 */
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await page.waitForTimeout(7000);
await cargs({stuck: true, interval_ms: 800, ack: true});
await delay(1200);
const ackedRun = await page.evaluate(async () => {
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
const lastAcked = ackedRun[ackedRun.length - 1];
const wrongAcked = ackedRun.filter(item => item.text === UNACKED);
console.log('已回执档', JSON.stringify({last: lastAcked, samples: ackedRun.filter((item, index) => index % 20 === 0)}));
verdict('3A 已回执+不一致 → 天线区「已回执·未回读（回读位置仍为 ant1）」',
    lastAcked.text === ACKED, {text: lastAcked.text});
verdict('3B 电台卡同一句', lastAcked.station === ACKED, {station: lastAcked.station});
verdict('3C 已回执档不出现「已发送，设备未回执」', wrongAcked.length === 0, {wrong: wrongAcked.length});
verdict('3D 保持黄色、不出绿色', /op-antswitch-pending/.test(lastAcked.cls) && !lastAcked.green,
    {cls: lastAcked.cls});

/* 3E：未回执 + 口位不一致（设备不回 ACK） */
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: false, stuck: true, delay_ms: 0, align: true});
await delay(1500);
const unackedRun = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 9000) {
        const el = document.querySelector('#opAntSwitchNote');
        const station = document.querySelector('#opStationNote');
        out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: el ? el.className : '',
            station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''});
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return out;
});
const lastUnacked = unackedRun[unackedRun.length - 1];
const wrongUnacked = unackedRun.filter(item => item.text === ACKED);
console.log('未回执档', JSON.stringify({last: lastUnacked, samples: unackedRun.filter((item, index) => index % 20 === 0)}));
verdict('3E 未回执+不一致 → 「已发送，设备未回执（回读位置仍为 ant1）」',
    lastUnacked.text === UNACKED, {text: lastUnacked.text});
verdict('3F 电台卡同一句', lastUnacked.station === UNACKED, {station: lastUnacked.station});
verdict('3G 未回执档不出现「已回执·未回读」', wrongUnacked.length === 0, {wrong: wrongUnacked.length});

/* ---------- 项 4：回归 ---------- */
section('项 4 回归');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
const pageSrc = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.49')).text();
const i18nSrc = await (await fetch(BASE + '/js/i18n.js?v=2.4.49')).text();
verdict('R1 版本位 main/op-page 2.4.49、i18n 2.4.49、op.css 1.6.12',
    indexHtml.includes('js/main.mjs?v=2.4.49') && indexHtml.includes('js/i18n.js?v=2.4.49')
    && indexHtml.includes('css/op.css?v=1.6.12') && pageSrc.includes('ackedMismatch')
    && i18nSrc.includes('已回执·未回读（回读位置仍为 {pos}）'), {});

await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await page.waitForTimeout(1500);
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
verdict('R2 band-mismatch 黄色 12 秒不被顶掉', !!bmKeep && /op-antswitch-pending/.test(bmFirst.cls)
    && !/指令发送失败/.test(bmFirst.text), {first: bmFirst && bmFirst.text, last: bm[bm.length - 1].text});

await page.waitForTimeout(1200);
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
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
verdict('R3 正常换口绿色 ≤1.5 秒', !!greenHit && greenHit.t <= 1500,
    {greenAt: greenHit && Math.round(greenHit.t), text: greenHit && greenHit.text});

const modelRoute = await command('ant-m2', {command: 'route', device_id: 'ant-m2'}, 'S8');
const modelStep = ((modelRoute.body || {}).steps || [])[0] || {};
verdict('R4 型号链路命中即 verified', modelStep.verified === true, {step: modelStep});

fs.writeFileSync(OUT + '/cand16-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand16-detail.json', JSON.stringify({frames, noAck,
    acked: ackedRun.filter((item, index) => index % 5 === 0),
    unacked: unackedRun.filter((item, index) => index % 5 === 0),
    modelStep}, null, 1));
await page.screenshot({path: OUT + '/cand16-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
