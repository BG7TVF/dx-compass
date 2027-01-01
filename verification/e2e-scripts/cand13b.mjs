// 3c3c279 补验：readback_probe（202 + 快照）与滞后轮询不回退（干净的起始口位）。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, command, section, delay, BASE} from './api.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const OUT = '/tmp/dx-e2e/evidence';
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const ctlSend = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});

async function switchState() {
    const body = (await api('/api/devices')).body;
    const sw = (body.switches || {})['sw-g'] || {};
    const custom = (body.customs || {})['sw-g'] || {};
    return {ports: (sw.ports || {}).in || null, commanded: (sw.commanded || {}).in || null,
        verified: !!sw.verified, state: sw.state, probe: sw.readback_probe || null,
        lastReport: Date.parse(custom.last_report || '') || 0, values: custom.values || {}};
}

async function waitVerified(port, timeoutMs = 9000) {
    const t0 = Date.now();
    for (;;) {
        const state = await switchState();
        if (state.ports === port && state.verified) return state;
        if (Date.now() - t0 > timeoutMs) return Object.assign({timeout: true}, state);
        await delay(120);
    }
}

section('基线：把 switch 口位摆到 ant1');
await ctlSend({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1200);
const route1 = await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
console.log('route→ant-g1', route1.status, JSON.stringify(Object.keys(route1.body || {})));
console.log('基线状态', JSON.stringify(await waitVerified('ant1')));

/* ---------- 项 3：202 与快照里的 readback_probe ---------- */
section('项 3 readback_probe');
await ctlSend({in: 'ant1', interval_ms: 6000, echo: true, ack: true, stuck: false, delay_ms: 300, align: true});
await delay(600);
const bodies = [
    {command: 'select', port: 'in', outlet: 'ant2'},
    {command: 'select', outlet: 'ant2'},
    {command: 'select', outlet: 2}
];
let picked = null;
for (const body of bodies) {
    const res = await command('sw-g', body, 'S7');
    console.log('select ' + JSON.stringify(body) + ' -> ' + res.status + ' ' + JSON.stringify(res.body && Object.keys(res.body)));
    if (res.status >= 200 && res.status < 300) { picked = {body, res}; break; }
    await delay(500);
}
if (!picked) {
    verdict('3A 202 响应带 readback_probe 六项', false, {reason: '三种 select 体都被拒'});
} else {
    const resp = picked.res.body || {};
    const probeResp = resp.readback_probe || (resp.switch && resp.switch.readback_probe) || null;
    console.log('202 ' + JSON.stringify(picked.body) + ' body=' + JSON.stringify(resp).slice(0, 700));
    const keys = ['probes', 'since', 'last_at', 'last_error', 'cached', 'last_values'];
    const has = !!probeResp && keys.every(key => key in probeResp);
    verdict('3A 202 响应带 readback_probe 六项', has, {probe: probeResp, keys: probeResp ? Object.keys(probeResp) : null});
    verdict('3A2 202 里 probes≥1、since>0、last_at 有效', has && Number(probeResp.probes) >= 1
        && Number(probeResp.since) > 0 && Number(probeResp.last_at) > 0,
        {probes: probeResp.probes, since: probeResp.since, last_at: probeResp.last_at,
            last_error: probeResp.last_error, cached: probeResp.cached, values: probeResp.last_values});
}
await delay(1200);
const snapState = await switchState();
console.log('快照 probe', JSON.stringify(snapState.probe));
verdict('3B 快照 switches[id].readback_probe 六项齐全', !!snapState.probe
    && ['probes', 'since', 'last_at', 'last_error', 'cached', 'last_values']
        .every(key => key in snapState.probe), {probe: snapState.probe});
verdict('3C 快照 probe 语义：probes 计数、since 前进、last_values 是最近一帧',
    !!snapState.probe && Number(snapState.probe.probes) >= 1 && Number(snapState.probe.since) > 0
    && Number(snapState.probe.last_at) > 0 && !!snapState.probe.last_values
    && typeof snapState.probe.last_values === 'object',
    {probe: snapState.probe});

/* 无 ACK 设备：202 早于回读 → 诊断只能靠快照，要求照样有 */
await ctlSend({in: 'ant1', interval_ms: 5000, echo: true, ack: false, stuck: false, delay_ms: 300, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
const noAckRes = await command('sw-g', {command: 'select', port: 'in', outlet: 'ant2'}, 'S7');
await delay(1500);
const noAckState = await switchState();
console.log('无 ACK 202', noAckRes.status, JSON.stringify(noAckRes.body && noAckRes.body.readback_probe));
console.log('无 ACK 快照', JSON.stringify(noAckState.probe));
verdict('3D 无 ACK：202 可缺诊断但快照必须有且已命中',
    !!noAckState.probe && Number(noAckState.probe.probes) >= 1 && noAckState.probe.hit === true,
    {snap: noAckState.probe, resp: noAckRes.body && noAckRes.body.readback_probe});

/* ---------- 项 2：滞后轮询不回退 ---------- */
section('项 2 滞后轮询不回退');
await ctlSend({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
console.log('起点', JSON.stringify(await waitVerified('ant1')));
await ctlSend({in: 'ant1', interval_ms: 3000, echo: true, ack: true, stuck: false, delay_ms: 1500, align: true});
await delay(500);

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
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await sendFreq(14020, {station: 'PC-G', radioNr: '7', opCall: 'BG7TV'});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(1500);

const samples = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 12000) {
        let body = {};
        try {
            body = await (await fetch('/api/devices', {headers: {accept: 'application/json'}})).json();
        } catch (error) { /* 忽略 */ }
        const sw = (body.switches || {})['sw-g'] || {};
        const custom = (body.customs || {})['sw-g'] || {};
        out.push({t: Date.now() - t0, port: (sw.ports || {}).in || null,
            lastReport: Date.parse(custom.last_report || '') || 0, verified: !!sw.verified,
            probes: (sw.readback_probe || {}).probes || 0});
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return out;
});
let regress = 0;
let maxReport = 0;
let adoptedAt = null;
for (const item of samples) {
    if (item.lastReport && item.lastReport < maxReport) regress += 1;
    maxReport = Math.max(maxReport, item.lastReport);
    if (adoptedAt === null && item.port === 'ant2') adoptedAt = item.t;
    if (adoptedAt !== null && item.port !== 'ant2') regress += 1;
}
console.log('回退采样', JSON.stringify({regress, adoptedAt, total: samples.length,
    head: samples.slice(0, 2), tail: samples[samples.length - 1]}));
verdict('2A 12 秒内 ports 不回退、last_report 单调', regress === 0 && adoptedAt !== null,
    {regress, adoptedAt, tail: samples[samples.length - 1]});
verdict('2B 滞后设备最终 verified + 出绿色', samples[samples.length - 1].verified === true,
    {tail: samples[samples.length - 1]});

fs.writeFileSync(OUT + '/cand13b.json', JSON.stringify({results, samples: samples.filter((item, index) => index % 10 === 0)}, null, 1));
await page.screenshot({path: OUT + '/cand13b-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
