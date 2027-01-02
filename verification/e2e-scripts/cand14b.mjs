// c0a4647 补验：干净的 custom 探针场景、静默设备是否误出绿色。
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
const PROBE_KEYS = ['probes', 'since', 'last_at', 'last_error', 'cached', 'last_values'];
const hasProbe = obj => !!obj && PROBE_KEYS.every(key => key in obj);

await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const cargs = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});
async function sw() {
    const body = (await api('/api/devices')).body;
    const view = (body.switches || {})['sw-g'] || {};
    return {ports: (view.ports || {}).in || null, commanded: (view.commanded || {}).in || null,
        verified: !!view.verified, state: view.state, probe: view.readback_probe || null};
}
async function waitVerified(port, timeoutMs = 8000) {
    const t0 = Date.now();
    for (;;) {
        const state = await sw();
        if (state.ports === port && state.verified) return state;
        if (Date.now() - t0 > timeoutMs) return Object.assign({timeout: true}, state);
        await delay(120);
    }
}

section('干净起点：先切到 ant1 让 switch.ports=ant1');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1000);
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
console.log('起点', JSON.stringify(await waitVerified('ant1')));

section('custom route 探针（设备 0.25s 后才改口位）');
await cargs({in: 'ant1', interval_ms: 5000, echo: true, ack: true, stuck: false, delay_ms: 250, align: true});
await delay(800);
const t0 = Date.now();
const route = await command('ant-g2', {command: 'route', device_id: 'ant-g2'}, 'S7');
const elapsed = Date.now() - t0;
const step = ((route.body || {}).steps || [])[0] || {};
const probe = step.readback_probe || null;
const after = await sw();
console.log('route 202 用时', elapsed, 'steps[0]=', JSON.stringify(step));
console.log('快照', JSON.stringify(after.probe));
verdict('1C route steps[0].readback_probe 六项齐全 + source=custom',
    hasProbe(probe) && probe.source === 'custom', {probe});
verdict('1D 探针确实跑过：probes≥1、since>0、last_values 是最近一帧',
    !!probe && Number(probe.probes) >= 1 && Number(probe.since) > 0
    && !!probe.last_values && Object.keys(probe.last_values).length > 0, {probe});
verdict('1E route 202 顶层 readback_probe 与 steps 同源',
    hasProbe((route.body || {}).readback_probe)
    && (route.body || {}).readback_probe.source === 'custom',
    {probe: (route.body || {}).readback_probe});
verdict('1F 命中即确认：state=verified（202 里 verified 字段恒 false 属旧实现）',
    after.state === 'verified' && after.verified === true,
    {state: after.state, ports: after.ports, stepVerified: step.verified});
verdict('3A 快照 readback_probe 与 202 同源（source/probes 一致）',
    hasProbe(after.probe) && after.probe.source === (probe && probe.source)
    && Number(after.probe.probes) >= Number(probe.probes), {snap: after.probe, step: probe});

/* ---------- 静默设备：只回 ACK、口位不动 ---------- */
section('静默设备是否误出绿色');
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
await page.waitForTimeout(1200);
for (const [station, nr] of [['PC-G', '7'], ['PC-H', '8'], ['PC-I', '9']]) {
    await sendFreq(14020, {station, radioNr: nr, opCall: 'BG7TV'});
    await delay(250);
}
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(2500);

await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await waitVerified('ant1');
await page.waitForTimeout(7000);
const settled = await sw();
console.log('静默前状态', JSON.stringify({ports: settled.ports, commanded: settled.commanded,
    verified: settled.verified}));
await cargs({stuck: true, interval_ms: 800});
await delay(1200);
const quiet = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 9000) {
        const note = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: note ? note.className : '',
            green: !!note && /(^|\s)good(\s|$)/.test(note.className)});
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const station = document.querySelector('#opStationNote');
    return {out, station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''};
});
const greens = quiet.out.filter(item => item.green && item.text);
const last = quiet.out[quiet.out.length - 1];
console.log('静默采样', JSON.stringify(quiet.out.filter((item, index) => index % 10 === 0)));
verdict('R3 静默设备不出绿', greens.length === 0,
    {green: greens.length, greenText: greens.slice(0, 2).map(item => item.text)});
verdict('R4 保持黄色未回执文案', /op-antswitch-pending/.test(last.cls) && /未回执/.test(last.text),
    {last: last.text, cls: last.cls});
verdict('R5 电台卡与天线区同一句',
    quiet.station.replace(/^.*?（/, '').trim() === last.text.replace(/^.*?（/, '').trim(),
    {ant: last.text, station: quiet.station});

fs.writeFileSync(OUT + '/cand14b.json', JSON.stringify({results, route: route.body, snap: after.probe,
    quiet: quiet.out.filter((item, index) => index % 5 === 0), station: quiet.station}, null, 1));
await page.screenshot({path: OUT + '/cand14b-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
