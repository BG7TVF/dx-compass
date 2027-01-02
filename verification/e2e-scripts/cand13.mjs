// 3c3c279 定向复验：换口时序、并发/滞后轮询不回退、readback_probe、回归。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, command, section, delay, BASE} from './api.mjs';
import {buildSwitchFixture, addDeadDevices, cleanup} from './cand12-fixture.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const OUT = '/tmp/dx-e2e/evidence';
const LOG11 = '/tmp/dx-e2e/broker11.log';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const PORT_OF = {'ant-g1': 'ant1', 'ant-g2': 'ant2', 'ant-g3': 'ant3'};

await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const ctlSend = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});

function frames(port) {
    if (!fs.existsSync(LOG11)) return [];
    return fs.readFileSync(LOG11, 'utf8').split('\n').map(line => line.split(' '))
        .filter(parts => parts[0] === 'FRAME' && parts[2] === 'sw-g' && /ports=ant/.test(parts.slice(3).join(' ')))
        .map(parts => ({ts: Number(parts[1]), raw: parts.slice(3).join(' ')}))
        .filter(item => !port || item.raw.includes('ports=' + port));
}

async function waitPort(port, timeoutMs = 9000) {
    const t0 = Date.now();
    for (;;) {
        const body = (await api('/api/devices')).body;
        const sw = (body.switches || {})['sw-g'] || {};
        if (String((sw.ports || {}).in || '') === port) return {port, waited: Date.now() - t0, state: sw.state};
        if (Date.now() - t0 > timeoutMs) return {port, waited: Date.now() - t0, timeout: true, ports: sw.ports};
        await delay(150);
    }
}

section('夹具');
const built = await buildSwitchFixture();
console.log('fixture', built.radio.status, built.switch.status, built.ant1.status, built.links.map(l => l.status).join(','));
await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
console.log('起点', JSON.stringify(await waitPort('ant1')));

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
await page.waitForTimeout(1500);
await sendFreq(14020, {station: 'PC-G', radioNr: '7', opCall: 'BG7TV'});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
if (await page.isVisible('#opSeat')) await page.selectOption('#opSeat', 'S7');
else console.log('席位选择器隐藏（只有一席）');
await page.waitForSelector('[data-op-ant-route]', {timeout: 20000});
await page.waitForTimeout(1500);

const probe = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    const station = document.querySelector('#opStationNote');
    return {
        text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: note ? note.className : '',
        green: !!note && /(^|\s)good(\s|$)/.test(note.className),
        station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''
    };
});

function measure(target, ms, expectedPort) {
    return page.evaluate(async ({target, ms, expectedPort}) => {
        const btn = document.querySelector('[data-op-ant-route="' + target + '"]');
        const t0 = Date.now();
        if (btn) btn.click();
        const samples = [];
        while (Date.now() - t0 < ms) {
            let sw = {};
            try {
                const res = await fetch('/api/devices', {headers: {accept: 'application/json'}});
                const json = await res.json();
                sw = (json.switches || {})['sw-g'] || {};
            } catch (error) { /* 忽略采样失败 */ }
            const note = document.querySelector('#opAntSwitchNote');
            const commanded = sw.commanded || null;
            samples.push({
                t: Date.now() - t0,
                verifiedTarget: sw.verified === true && !!commanded
                    && String(commanded.in) === String(expectedPort),
                state: sw.state || '',
                ports: (sw.ports || {}).in || null,
                commanded: commanded && commanded.in,
                unconfirmedNote: !!note && /未回执/.test(note.textContent),
                reliability: (sw.readback_probe && sw.readback_probe.probes) || 0,
                text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
                cls: note ? note.className : '',
                green: !!note && /(^|\s)good(\s|$)/.test(note.className)
            });
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        return {t0, clicked: !!btn, samples};
    }, {target, ms, expectedPort});
}

function summarize(run, label) {
    const samples = run.samples;
    const verified = samples.find(item => item.verifiedTarget);
    const green = samples.find(item => item.green && item.text);
    const framesAfter = frames().filter(item => item.ts >= run.t0 - 200);
    const frame = framesAfter.length ? framesAfter[0].ts : null;
    const info = {
        label,
        verifiedAt: verified ? Math.round(verified.t) : null,
        greenAt: green ? Math.round(green.t) : null,
        greenText: green ? green.text : '',
        frameOffset: frame ? frame - run.t0 : null,
        verifiedMinusFrame: verified && frame ? Math.round(verified.t) - (frame - run.t0) : null,
        greenMinusVerified: verified && green ? Math.round(green.t) - Math.round(verified.t) : null,
        unconfirmedFlash: samples.filter(item => item.unconfirmedNote).length
    };
    console.log('时序 ' + label + ' ' + JSON.stringify(info));
    return info;
}

/* ---------- 项 1-A：换口场景（设备 +0.3s 才更新口位） ---------- */
section('项 1-A 换口 +0.3s');
await ctlSend({in: 'ant1', interval_ms: 4000, echo: true, ack: true, stuck: false, delay_ms: 300, align: true});
await waitPort('ant1');
await page.waitForTimeout(3000);
const swap = summarize(await measure('ant-g2', 4000, 'ant2'), '换口+0.3s');
verdict('1A1 verified 在回读帧到达后 ≤0.5s',
    swap.verifiedMinusFrame !== null && swap.verifiedMinusFrame <= 500 && swap.verifiedMinusFrame >= -50, swap);
verdict('1A2 绿色在 verified 后 ≤0.5s',
    swap.greenMinusVerified !== null && swap.greenMinusVerified <= 500, swap);

/* ---------- 项 1-B：点当前口 ---------- */
section('项 1-B 点当前口');
await ctlSend({in: 'ant2', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await waitPort('ant2');
await page.waitForTimeout(7000);
const same = summarize(await measure('ant-g2', 2500, 'ant2'), '点当前口');
const sameRun = same;
verdict('1B1 点当前口 0.18s 级确认（≤500ms）', same.verifiedAt !== null && same.verifiedAt <= 500, same);
verdict('1B2 点当前口不出现「未回执」回退', sameRun.unconfirmedFlash === 0, {flash: sameRun.unconfirmedFlash});
verdict('1B3 点当前口出绿色提示', same.greenAt !== null && same.greenAt <= 800, same);

/* ---------- 项 3：readback_probe 诊断 ---------- */
section('项 3 readback_probe');
await ctlSend({in: 'ant1', interval_ms: 4000, echo: true, ack: true, stuck: false, delay_ms: 300, align: true});
await waitPort('ant1');
await page.waitForTimeout(1500);
const cmd = await command('ant-g2', {command: 'route', device_id: 'ant-g2'}, 'S7');
const resp = cmd.body || {};
const probeResp = (resp.readback_probe) || (resp.device && resp.readback_probe) || resp.probe || null;
console.log('202 body keys', JSON.stringify(Object.keys(resp)));
console.log('202 readback_probe', JSON.stringify(probeResp));
await delay(1200);
const snapNow = (await api('/api/devices')).body;
const snapProbe = (snapNow.switches['sw-g'] || {}).readback_probe || null;
console.log('快照 readback_probe', JSON.stringify(snapProbe));
const probeKeys = ['probes', 'since', 'last_at', 'last_error', 'cached', 'last_values'];
const hasKeys = obj => !!obj && probeKeys.every(key => key in obj);
verdict('3A 202 响应带 readback_probe 六项', hasKeys(probeResp), {probe: probeResp,
    keys: probeResp ? Object.keys(probeResp) : null});
verdict('3B 快照 switches[id].readback_probe 带六项', hasKeys(snapProbe), {probe: snapProbe});
verdict('3C probes 计数与 since/last_at 语义正确',
    !!snapProbe && Number(snapProbe.probes) >= 1 && Number(snapProbe.since) > 0
    && Number.isFinite(Number(snapProbe.last_at)) && Number(snapProbe.last_at) > 0
    && !!snapProbe.last_values && typeof snapProbe.last_values === 'object',
    {probes: snapProbe && snapProbe.probes, since: snapProbe && snapProbe.since,
        last_at: snapProbe && snapProbe.last_at, cached: snapProbe && snapProbe.cached,
        values: snapProbe && snapProbe.last_values});

/* 无 ACK 设备：202 早于回读，诊断只能靠快照 */
await ctlSend({in: 'ant1', interval_ms: 3000, echo: true, ack: false, stuck: false, delay_ms: 200, align: true});
await waitPort('ant1');
await delay(1200);
const noAckCmd = await command('ant-g2', {command: 'route', device_id: 'ant-g2'}, 'S7');
await delay(1500);
const noAckSnap = (await api('/api/devices')).body;
const noAckProbe = (noAckSnap.switches['sw-g'] || {}).readback_probe || null;
console.log('无 ACK 202', JSON.stringify(noAckCmd.body && noAckCmd.body.readback_probe));
console.log('无 ACK 快照 probe', JSON.stringify(noAckProbe));
verdict('3D 无 ACK 设备：快照里仍有探针诊断且已命中',
    hasKeys(noAckProbe) && Number(noAckProbe.probes) >= 1 && noAckProbe.hit === true, {probe: noAckProbe});

/* ---------- 项 2：并发/滞后轮询不回退 ---------- */
section('项 2 滞后轮询不回退');
const deadIds = await addDeadDevices(9);
await delay(6000);
await ctlSend({in: 'ant1', interval_ms: 3000, echo: true, ack: true, stuck: false, delay_ms: 1500, align: true});
await waitPort('ant1');
const rollback = await page.evaluate(async () => {
    const t0 = Date.now();
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    if (btn) btn.click();
    const samples = [];
    while (Date.now() - t0 < 12000) {
        let body = {};
        try {
            body = await (await fetch('/api/devices', {headers: {accept: 'application/json'}})).json();
        } catch (error) { /* 忽略 */ }
        const sw = (body.switches || {})['sw-g'] || {};
        const custom = (body.customs || {})['sw-g'] || {};
        samples.push({t: Date.now() - t0, port: (sw.ports || {}).in || null,
            lastReport: Date.parse(custom.last_report || '') || 0,
            verified: sw.verified === true, probe: (sw.readback_probe || {}).probes || 0});
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return samples;
});
let regress = 0;
let maxSeen = 0;
let adoptedAt = null;
let portAfterAdopt = null;
for (const item of rollback) {
    if (item.lastReport && item.lastReport < maxSeen) regress += 1;
    maxSeen = Math.max(maxSeen, item.lastReport);
    if (item.port === 'ant2' && adoptedAt === null) { adoptedAt = item.t; portAfterAdopt = item.port; }
    if (adoptedAt !== null && item.port !== 'ant2') regress += 1;
}
console.log('回退采样', JSON.stringify({regress, adoptedAt, maxSeen,
    first: rollback.slice(0, 3), last: rollback[rollback.length - 1]}));
verdict('2A 12 秒窗口内 last_report 单调递增、ports 不回退', regress === 0,
    {regress, adoptedAt, samples: rollback.length, last: rollback[rollback.length - 1]});
verdict('2B 滞后设备最终落到新口位并 verified',
    adoptedAt !== null && rollback[rollback.length - 1].verified === true, {adoptedAt});
await cleanup(deadIds);

/* ---------- 项 4：回归 ---------- */
section('项 4 回归');
await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await waitPort('ant1');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
verdict('R1 版本位 main/op-page 2.4.47、i18n 2.4.36、op.css 1.6.12',
    indexHtml.includes('js/main.mjs?v=2.4.47') && indexHtml.includes('js/i18n.js?v=2.4.36')
    && indexHtml.includes('css/op.css?v=1.6.12'), {});

/* 轮询隔离：有/无死设备 */
async function apiTimeline(label, target) {
    await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
    await waitPort('ant1');
    const t0 = Date.now();
    await command(target, {command: 'route', device_id: target}, 'S7');
    const port = PORT_OF[target];
    let verifiedAt = null;
    for (let index = 0; index < 120; index += 1) {
        await delay(50);
        const sw = ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
        const commanded = sw.commanded || null;
        if (sw.verified === true && commanded && String(commanded.in) === port) {
            verifiedAt = Date.now() - t0;
            break;
        }
    }
    console.log('隔离 ' + label + ' ' + JSON.stringify({verifiedAt}));
    return verifiedAt;
}
const cleanTiming = [await apiTimeline('无死设备-1', 'ant-g2'), await apiTimeline('无死设备-2', 'ant-g1')];
const dead2 = await addDeadDevices(9);
await delay(8000);
const withDeadSnap = (await api('/api/devices')).body;
const deadStates = dead2.map(id => ({id, online: (withDeadSnap.switches[id] || {}).online,
    error: (withDeadSnap.switches[id] || {}).error}));
const deadTiming = [await apiTimeline('9 死设备-1', 'ant-g2'), await apiTimeline('9 死设备-2', 'ant-g1')];
const avg = list => list.reduce((sum, item) => sum + (item || 0), 0) / list.length;
const isoDelta = Math.round(avg(deadTiming) - avg(cleanTiming));
verdict('R2 轮询隔离：有/无死设备 verified 差 ≤100ms',
    Math.abs(isoDelta) <= 100 && deadStates.every(item => item.online === false),
    {cleanTiming, deadTiming, isoDelta, deadStates: deadStates.slice(0, 2)});
await cleanup(dead2);

/* band-mismatch 保留 */
await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await waitPort('ant1');
await page.waitForTimeout(500);
const bmRun = await measure('ant-g3', 13000, null);
const bmFirst = bmRun.samples.find(item => /该波段没有可用天线/.test(item.text));
const bmLast = bmRun.samples[bmRun.samples.length - 1];
const bmKeep = bmFirst && bmRun.samples.filter(item => item.t >= bmFirst.t)
    .every(item => /该波段没有可用天线/.test(item.text));
verdict('R3 band-mismatch 黄色且 13 秒不被顶掉', !!bmKeep && /op-antswitch-pending/.test(bmFirst.cls)
    && !/指令发送失败/.test(bmFirst.text), {first: bmFirst && bmFirst.text, last: bmLast.text});

/* 静默设备不出绿：只回 ACK、口位不动 */
await ctlSend({in: 'ant1', interval_ms: 1000, echo: true, ack: true, stuck: true, delay_ms: 0, align: true});
await waitPort('ant1');
await page.waitForTimeout(6500);
const quiet = await measure('ant-g2', 7000, 'ant2');
const quietGreen = quiet.samples.filter(item => item.green && item.text);
const quietLast = quiet.samples[quiet.samples.length - 1];
const quietProbe = await probe();
verdict('R4 静默设备不出绿', quietGreen.length === 0, {green: quietGreen.length, text: quietLast.text});
verdict('R5 静默设备保留黄色未回执文案', /op-antswitch-pending/.test(quietLast.cls) && !!quietLast.text,
    {text: quietLast.text, cls: quietLast.cls});
verdict('R6 电台卡与天线区同一句',
    quietProbe.station.replace(/^.*?（/, '').trim() === quietProbe.text.replace(/^.*?（/, '').trim(),
    {ant: quietProbe.text, station: quietProbe.station});

/* 回执不清零：ACK-only 帧不抹掉上次读数 */
const before = ((await api('/api/devices')).body.customs || {})['sw-g'] || {};
await ctlSend({stuck: true, echo: false, ack: true, interval_ms: 800});
await delay(2500);
const after = ((await api('/api/devices')).body.customs || {})['sw-g'] || {};
verdict('R7 ACK-only 帧不清零读数',
    JSON.stringify(before.values || {}) === JSON.stringify(after.values || {})
    || Object.keys(after.values || {}).length >= Object.keys(before.values || {}).length,
    {before: before.values, after: after.values});

fs.writeFileSync(OUT + '/cand13-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand13-ui.json', JSON.stringify({swap, same,
    rollback: rollback.filter((item, index) => index % 20 === 0),
    quiet: quiet.samples.filter((item, index) => index % 20 === 0)}, null, 1));
await page.screenshot({path: OUT + '/cand13-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
