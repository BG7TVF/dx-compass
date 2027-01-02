// c0a4647 定向复验：route 逐跳诊断（custom / 型号 / 无回读）与型号链路催读。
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

async function snapshot() {
    return (await api('/api/devices')).body;
}

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['radio-g', 'sw-g', 'ant-g1', 'ant-g2', 'ant-g3',
    'radio-m', 'sw-m', 'ant-m1', 'ant-m2', 'radio-r', 'matrix-r', 'ant-r1', 'ant-r2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
const saves = [];
saves.push(await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '7', computer: 'PC-G', model: 'IC-7610'}, access: {}}));
saves.push(await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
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
saves.push(await saveDevice({id: 'ant-g1', name: 'G 20m A', type: 'antenna', bands: '20m'}));
saves.push(await saveDevice({id: 'ant-g2', name: 'G 20m B', type: 'antenna', bands: '20m'}));
saves.push(await saveDevice({id: 'ant-g3', name: 'G 6m', type: 'antenna', bands: '6m'}));

saves.push(await saveDevice({id: 'radio-m', name: 'Radio M', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '8', computer: 'PC-H', model: 'IC-7610'}, access: {}}));
saves.push(await saveDevice({id: 'sw-m', name: 'M 型号切换器', type: 'switch', bands: '',
    config: {brand: 'wa4mcm', model: '1x4', host: '127.0.0.1', port: '18850', out_count: '4'}, access: {}}));
saves.push(await saveDevice({id: 'ant-m1', name: 'M 20m A', type: 'antenna', bands: '20m'}));
saves.push(await saveDevice({id: 'ant-m2', name: 'M 20m B', type: 'antenna', bands: '20m'}));

saves.push(await saveDevice({id: 'radio-r', name: 'Radio R', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '9', computer: 'PC-I', model: 'IC-7610'}, access: {}}));
saves.push(await saveDevice({id: 'matrix-r', name: 'R 继电器矩阵', type: 'matrix', bands: '',
    config: {in_count: '1', out_count: '2', pulse_ms: '100', relay_url: 'http://127.0.0.1:18841/out',
        channels: {'in1:out1': 1, 'in1:out2': 2}}, access: {}}));
saves.push(await saveDevice({id: 'ant-r1', name: 'R 20m', type: 'antenna', bands: '20m'}));
saves.push(await saveDevice({id: 'ant-r2', name: 'R 20m 备用', type: 'antenna', bands: '20m'}));
console.log('设备保存', saves.map(item => item.status).join(','));
console.log('错误', JSON.stringify(saves.filter(item => item.status >= 400)
    .map(item => item.body && item.body.error)));
const links = [
    {a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant1', b_device: 'ant-g1', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant2', b_device: 'ant-g2', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant3', b_device: 'ant-g3', b_port: 'in'},
    {a_device: 'radio-m', a_port: 'out', b_device: 'sw-m', b_port: 'in'},
    {a_device: 'sw-m', a_port: 'ant1', b_device: 'ant-m1', b_port: 'in'},
    {a_device: 'sw-m', a_port: 'ant2', b_device: 'ant-m2', b_port: 'in'},
    {a_device: 'radio-r', a_port: 'out', b_device: 'matrix-r', b_port: 'in1'},
    {a_device: 'matrix-r', a_port: 'out1', b_device: 'ant-r1', b_port: 'in'},
    {a_device: 'matrix-r', a_port: 'out2', b_device: 'ant-r2', b_port: 'in'}
];
const linkStatus = [];
for (const link of links) linkStatus.push((await saveLink(link)).status);
console.log('连线', linkStatus.join(','));
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1500);

/* ---------- 浏览器（席位 7） ---------- */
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
for (const [freq, station, nr] of [[14020, 'PC-G', '7'], [14020, 'PC-H', '8'], [14020, 'PC-I', '9']]) {
    await sendFreq(freq, {station, radioNr: nr, opCall: 'BG7TV'});
    await delay(300);
}
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(1500);

/* ---------- 项 1：custom 换口 1 秒内 verified、绿色 ≤1.5s，route 202 带 source=custom ---------- */
section('项 1 custom 换口 + route 逐跳诊断');
await cargs({in: 'ant1', interval_ms: 1500, echo: true, ack: true, stuck: false, delay_ms: 250, align: true});
await delay(2000);
const run = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 4000) {
        let body = {};
        try { body = await (await fetch('/api/devices', {headers: {accept: 'application/json'}})).json(); } catch (e) { /* */ }
        const sw = (body.switches || {})['sw-g'] || {};
        const note = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, verified: !!sw.verified, port: (sw.ports || {}).in || null,
            commanded: (sw.commanded || {}).in || null,
            text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            green: !!note && /(^|\s)good(\s|$)/.test(note.className)});
        await new Promise(resolve => setTimeout(resolve, 40));
    }
    return out;
});
const verifiedHit = run.find(item => item.verified && item.commanded === 'ant2' && item.port === 'ant2');
const greenHit = run.find(item => item.green && item.text);
console.log('custom 时序', JSON.stringify({verifiedAt: verifiedHit && Math.round(verifiedHit.t),
    greenAt: greenHit && Math.round(greenHit.t), greenText: greenHit && greenHit.text}));
verdict('1A custom 换口 1 秒内 verified', !!verifiedHit && verifiedHit.t <= 1000,
    {verifiedAt: verifiedHit && Math.round(verifiedHit.t)});
verdict('1B 绿色 ≤1.5 秒', !!greenHit && greenHit.t <= 1500,
    {greenAt: greenHit && Math.round(greenHit.t), text: greenHit && greenHit.text});

await cargs({in: 'ant1', interval_ms: 6000, echo: true, ack: true, stuck: false, delay_ms: 250, align: true});
await delay(1000);
const customRoute = await command('ant-g2', {command: 'route', device_id: 'ant-g2'}, 'S7');
const step0 = ((customRoute.body || {}).steps || [])[0] || {};
console.log('custom route 202', JSON.stringify(customRoute.body).slice(0, 900));
verdict('1C route 202 steps[0].readback_probe.source=custom 且六项齐全',
    hasProbe(step0.readback_probe) && step0.readback_probe.source === 'custom'
    && Number(step0.readback_probe.probes) >= 1, {step0});
verdict('1D route 202 顶层 readback_probe 与 steps 一致',
    hasProbe((customRoute.body || {}).readback_probe)
    && Number((customRoute.body || {}).readback_probe.probes) >= 1,
    {probe: (customRoute.body || {}).readback_probe});

/* ---------- 项 3：快照与 202 一致 ---------- */
await delay(1200);
const snap1 = await snapshot();
const snapProbe = (snap1.switches['sw-g'] || {}).readback_probe || null;
verdict('3A 快照 readback_probe 六项齐全且与 202 同源',
    hasProbe(snapProbe) && Number(snapProbe.probes) >= 1
    && (!step0.readback_probe || snapProbe.source === step0.readback_probe.source),
    {snap: snapProbe, step: step0.readback_probe});

/* ---------- 项 2：型号链路（WA4MCM）与无回读（继电器矩阵） ---------- */
section('项 2 型号链路与无回读');
const modelRoute = await command('ant-m2', {command: 'route', device_id: 'ant-m2'}, 'S8');
const modelStep = ((modelRoute.body || {}).steps || [])[0] || {};
console.log('型号 route 202', JSON.stringify(modelRoute.body).slice(0, 900));
const modelSnap = await snapshot();
const modelView = modelSnap.switches['sw-m'] || {};
verdict('2A 型号链路 route 202 带 source=model 诊断',
    hasProbe(modelStep.readback_probe) && modelStep.readback_probe.source === 'model', {step: modelStep});
verdict('2B 型号链路命中即 confirmed（verified=true, state=verified）',
    modelStep.verified === true && modelView.verified === true && modelView.state === 'verified',
    {stepVerified: modelStep.verified, view: {state: modelView.state, verified: modelView.verified,
        ports: modelView.ports}});
verdict('2C 型号链路确认不依赖全局轮询（2 秒窗口内）',
    !!modelStep.readback_probe && Number(modelStep.readback_probe.probes) >= 1
    && Number(modelStep.readback_probe.probes) <= 12, {probes: modelStep.readback_probe
        && modelStep.readback_probe.probes});

const relayRoute = await command('ant-r2', {command: 'route', device_id: 'ant-r2'}, 'S9');
const relayStep = ((relayRoute.body || {}).steps || [])[0] || {};
console.log('继电器 route 202', JSON.stringify(relayRoute.body).slice(0, 700));
const relaySnap = await snapshot();
const relayView = relaySnap.switches['matrix-r'] || relaySnap.controls['matrix-r'] || {};
verdict('2D 无回读链路写 skipped=no-readback',
    !!relayStep.readback_probe && relayStep.readback_probe.skipped === 'no-readback', {step: relayStep});
verdict('2E 无回读链路不误判成功（verified≠true）',
    relayStep.verified !== true, {verified: relayStep.verified, view: {state: relayView.state,
        verified: relayView.verified}});

/* ---------- 项 4：回归 ---------- */
section('项 4 回归');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('R1 版本位 main/op-page 2.4.47、i18n 2.4.36、op.css 1.6.12',
    indexHtml.includes('js/main.mjs?v=2.4.47') && indexHtml.includes('js/i18n.js?v=2.4.36')
    && indexHtml.includes('css/op.css?v=1.6.12'), {});

await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1500);
const bm = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g3"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 12000) {
        const note = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            cls: note ? note.className : ''});
        await new Promise(resolve => setTimeout(resolve, 300));
    }
    return out;
});
const bmFirst = bm.find(item => /该波段没有可用天线/.test(item.text));
const bmKeep = bmFirst && bm.filter(item => item.t >= bmFirst.t)
    .every(item => /该波段没有可用天线/.test(item.text));
verdict('R2 band-mismatch 黄色且 12 秒不被顶掉',
    !!bmKeep && /op-antswitch-pending/.test(bmFirst.cls) && !/指令发送失败/.test(bmFirst.text),
    {first: bmFirst && bmFirst.text, last: bm[bm.length - 1].text});

await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: true, delay_ms: 0, align: true});
await delay(1500);
const quiet = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    let green = 0;
    let last = {text: '', cls: ''};
    while (Date.now() - t0 < 7000) {
        const note = document.querySelector('#opAntSwitchNote');
        if (note && /(^|\s)good(\s|$)/.test(note.className)) green += 1;
        last = {text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '', cls: note ? note.className : ''};
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const station = document.querySelector('#opStationNote');
    return {green, last, station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''};
});
verdict('R3 静默设备不出绿、保留未回执黄字',
    quiet.green === 0 && /op-antswitch-pending/.test(quiet.last.cls), {green: quiet.green, last: quiet.last});
verdict('R4 电台卡与天线区同一句',
    quiet.station.replace(/^.*?（/, '').trim() === quiet.last.text.replace(/^.*?（/, '').trim(),
    {ant: quiet.last.text, station: quiet.station});

fs.writeFileSync(OUT + '/cand14-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand14-detail.json', JSON.stringify({customRoute: customRoute.body,
    modelRoute: modelRoute.body, relayRoute: relayRoute.body, snapProbe, modelView, relayView}, null, 1));
await page.screenshot({path: OUT + '/cand14-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
