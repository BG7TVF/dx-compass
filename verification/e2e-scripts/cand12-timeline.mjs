// 0c16cb7 定向复验（项 1/2/4/5 + 少量回归）：时间线、轮询隔离、文案。
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, command, section, delay} from './api.mjs';
import {buildSwitchFixture, addDeadDevices, cleanup} from './cand12-fixture.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const BASE = 'http://127.0.0.1:57581';
const OUT = '/tmp/dx-e2e/evidence';
const LOG11 = '/tmp/dx-e2e/broker11.log';
fs.mkdirSync(OUT, {recursive: true});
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

function framesOf(id) {
    if (!fs.existsSync(LOG11)) return [];
    return fs.readFileSync(LOG11, 'utf8').split('\n')
        .map(line => line.split(' '))
        .filter(parts => parts[0] === 'FRAME' && parts[2] === id)
        .map(parts => ({ts: Number(parts[1]), raw: parts.slice(3).join(' ')}));
}

/* ---------- 夹具 ---------- */
section('夹具');
const built = await buildSwitchFixture();
console.log('fixture', built.radio.status, built.switch.status,
    built.ant1.status, built.ant2.status, built.ant3.status,
    'links', built.links.map(item => item.status).join(','));
await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, align: true});
await delay(1800);
let snap = (await api('/api/devices')).body;
console.log('sw-g 初始', JSON.stringify({state: snap.switches['sw-g'].state, online: snap.switches['sw-g'].online,
    ports: snap.switches['sw-g'].ports, verified: snap.switches['sw-g'].verified}));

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
await page.waitForTimeout(2000);
/* 只有一席时选择器是隐藏的：默认席位就是 S7，不用切。 */
if (await page.isVisible('#opSeat')) {
    await page.selectOption('#opSeat', 'S7');
} else {
    console.log('席位选择器隐藏（只有一席），使用默认席位');
}
await page.waitForSelector('[data-op-ant-route]', {timeout: 20000});
await page.waitForTimeout(1500);

const probe = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    const station = document.querySelector('#opStationNote');
    return {
        text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: note ? note.className : '',
        opacity: note ? Number(getComputedStyle(note).opacity) : null,
        station: station ? station.textContent.replace(/\s+/g, ' ').trim() : '',
        buttons: [...document.querySelectorAll('[data-op-ant-route]')]
            .map(item => item.dataset.opAntRoute + ':' + item.className.replace('op-antswitch-btn ', ''))
    };
});

/** 在页面内点击天线并连续采样：服务端快照（verified/commanded/ports）+ 提示行。 */
function measure(target, ms, expectedPort) {
    return page.evaluate(async ({target, ms, expectedPort}) => {
        const btn = document.querySelector('[data-op-ant-route="' + target + '"]');
        const t0 = Date.now();
        if (btn) btn.click();
        const samples = [];
        while (Date.now() - t0 < ms) {
            let sw = {};
            let antSwitch = null;
            try {
                const res = await fetch('/api/devices', {headers: {accept: 'application/json'}});
                const json = await res.json();
                sw = (json.switches || {})['sw-g'] || {};
                const seats = (json.ownership && json.ownership.by_seat) || {};
                const view = seats['S7'];
                antSwitch = view && view.ant_switch ? view.ant_switch : null;
            } catch (error) { /* 采样失败不判死 */ }
            const note = document.querySelector('#opAntSwitchNote');
            const commanded = sw.commanded || null;
            samples.push({
                t: Date.now() - t0,
                verified: sw.verified === true,
                /* 只看「本次命令」的确认：上一轮留下的 verified 不能算数。 */
                verifiedTarget: sw.verified === true && !!commanded
                    && String(commanded.in) === String(expectedPort),
                state: sw.state || '',
                commanded,
                ports: sw.ports || null,
                acked: sw.acked === true,
                online: sw.online === true,
                last_readback: sw.last_readback || null,
                unconfirmed: !!(antSwitch && antSwitch.unconfirmed),
                text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
                cls: note ? note.className : '',
                green: !!note && /(^|\s)good(\s|$)/.test(note.className),
                opacity: note ? Number(getComputedStyle(note).opacity) : null
            });
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return {t0, clicked: !!btn, samples};
    }, {target, ms, expectedPort});
}

function firstAt(samples, pred) {
    const hit = samples.find(pred);
    return hit ? Math.round(hit.t) : null;
}

function analyze(run, label) {
    const samples = run.samples;
    const verifiedAt = firstAt(samples, item => item.verifiedTarget);
    const greenSample = samples.find(item => item.green && item.text);
    const switchSample = samples.find(item => /已切换到/.test(item.text));
    const frames = framesOf('sw-g').filter(item => item.ts >= run.t0 && item.ts <= run.t0 + 12000
        && /ports=ant/.test(item.raw));
    const frameAt = frames.length ? frames[0].ts : null;
    const info = {
        label, clicked: run.clicked, t0: run.t0,
        verifiedAt,
        greenAt: greenSample ? Math.round(greenSample.t) : null,
        greenText: greenSample ? greenSample.text : '',
        switchedAt: switchSample ? Math.round(switchSample.t) : null,
        switchedText: switchSample ? switchSample.text : '',
        frameAt, frameOffset: frameAt ? frameAt - run.t0 : null,
        greenMinusFrame: greenSample && frameAt ? Math.round(greenSample.t) - (frameAt - run.t0) : null,
        commanded: (samples.find(item => item.verifiedTarget) || {}).commanded,
        ports: (samples.find(item => item.verifiedTarget) || {}).ports
    };
    console.log('时间线 ' + label + ' ' + JSON.stringify(info));
    return Object.assign({samples}, info);
}

const PORT_OF = {'ant-g1': 'ant1', 'ant-g2': 'ant2', 'ant-g3': 'ant3'};

/** 等设备真的把起始口位报上来：否则「起点=终点」会让这一轮白测。 */
async function waitPort(port, timeoutMs = 8000) {
    const t0 = Date.now();
    for (;;) {
        const body = (await api('/api/devices')).body;
        const sw = (body.switches || {})['sw-g'] || {};
        const ports = sw.ports || {};
        if (String(ports.in || '') === port) return {port, waited: Date.now() - t0, acked: !!sw.acked,
            state: sw.state, verified: !!sw.verified};
        if (Date.now() - t0 > timeoutMs) return {port, waited: Date.now() - t0, timeout: true,
            ports, state: sw.state};
        await delay(150);
    }
}

/* ---------- 项 1-A：立即回帧设备 ---------- */
section('项 1-A 立即回帧（批量 3 次）');
const tierA = [];
const tierARounds = [
    {start: 'ant1', target: 'ant-g2'},
    {start: 'ant2', target: 'ant-g1'},
    {start: 'ant1', target: 'ant-g2'}
];
for (let round = 0; round < tierARounds.length; round += 1) {
    const step = tierARounds[round];
    await ctlSend({in: step.start, interval_ms: 500, echo: true, ack: true, stuck: false, align: true});
    const settled = await waitPort(step.start);
    console.log('起点 ' + step.start, JSON.stringify(settled));
    const run = await measure(step.target, 3000, PORT_OF[step.target]);
    tierA.push(analyze(run, 'A' + (round + 1) + '→' + step.target));
}
verdict('1A1 立即回帧：publish→verified ≈300ms（≤600ms）',
    tierA.every(item => item.verifiedAt !== null && item.verifiedAt <= 600),
    tierA.map(item => item.verifiedAt));
verdict('1A2 立即回帧：绿色 ≤1s',
    tierA.every(item => item.greenAt !== null && item.greenAt <= 1000), tierA.map(item => item.greenAt));
verdict('1A3 绿色 ≈ 回读帧到达 + 0.5s',
    tierA.every(item => item.greenMinusFrame !== null && item.greenMinusFrame <= 500),
    tierA.map(item => item.greenMinusFrame));

/* ---------- 项 1-B：5 秒心跳设备 ---------- */
section('项 1-B 5 秒心跳设备（批量 2 次）');
const tierB = [];
const tierBRounds = [
    {start: 'ant1', target: 'ant-g2'},
    {start: 'ant2', target: 'ant-g1'}
];
for (let round = 0; round < tierBRounds.length; round += 1) {
    const step = tierBRounds[round];
    await ctlSend({in: step.start, interval_ms: 5000, echo: false, ack: true, stuck: false, align: true});
    const settled = await waitPort(step.start, 9000);
    console.log('起点 ' + step.start, JSON.stringify(settled));
    const run = await measure(step.target, 7500, PORT_OF[step.target]);
    tierB.push(analyze(run, 'B' + (round + 1) + '→' + step.target));
}
verdict('1B1 5 秒心跳：verified 落在心跳那一拍（≤5.2s）',
    tierB.every(item => item.verifiedAt !== null && item.verifiedAt <= 5200),
    tierB.map(item => item.verifiedAt));
verdict('1B2 5 秒心跳：绿色 ≤5.6s',
    tierB.every(item => item.greenAt !== null && item.greenAt <= 5600), tierB.map(item => item.greenAt));
verdict('1B3 绿色 ≈ 回读帧到达 + 0.5s',
    tierB.every(item => item.greenMinusFrame !== null && item.greenMinusFrame <= 500),
    tierB.map(item => item.greenMinusFrame));

/* ---------- 项 5：band-mismatch 原因不被顶掉 ---------- */
section('项 5 band-mismatch 保留（先跑，避免上一轮未回执态污染）');
await ctlSend({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, align: true});
await waitPort('ant1');
await page.waitForTimeout(7000);
const bmRun = await measure('ant-g3', 13000, null);
const bmSamples = bmRun.samples;
const bmFirst = bmSamples.find(item => /该波段没有可用天线/.test(item.text));
const bmLast = bmSamples[bmSamples.length - 1];
const bmKeep = bmFirst
    ? bmSamples.filter(item => item.t >= bmFirst.t).every(item => /该波段没有可用天线/.test(item.text))
    : false;
console.log('项5 首帧', JSON.stringify(bmFirst && {t: bmFirst.t, text: bmFirst.text, cls: bmFirst.cls}));
console.log('项5 末帧', JSON.stringify({t: bmLast.t, text: bmLast.text, cls: bmLast.cls}));
verdict('5A band-mismatch 黄色拦截文案',
    !!bmFirst && /op-antswitch-pending/.test(bmFirst.cls) && !/指令发送失败/.test(bmFirst.text),
    {text: bmFirst && bmFirst.text, cls: bmFirst && bmFirst.cls});
verdict('5B 13 秒内不被顶掉', bmKeep, {text: bmLast.text, t: bmLast.t});

/* ---------- 项 4：指令已发送不覆盖未回执 / acked+口位不一致 ---------- */
section('项 4 未回执文案');
await page.waitForTimeout(7000);
await ctlSend({in: 'ant1', interval_ms: 1000, echo: true, ack: true, stuck: false, align: true});
await waitPort('ant1');
const before4 = await probe();
/* 4-B：设备只回 ACK、口位不动（stuck）→ 应写「回读位置仍为 ant1」 */
await ctlSend({stuck: true});
await delay(1200);
const run4 = await measure('ant-g2', 9000, 'ant2');
const samples4 = run4.samples;
const sentOnly = samples4.filter(item => /指令已发送/.test(item.text) && !/回读位置/.test(item.text));
const mismatchShown = samples4.filter(item => /回读位置仍为/.test(item.text));
const green4 = samples4.filter(item => item.green && item.text);
const last4 = await probe();
console.log('项4 末态', JSON.stringify({note: last4.text, cls: last4.cls, station: last4.station}));
console.log('项4 采样', JSON.stringify({sentOnly: sentOnly.length, mismatch: mismatchShown.length,
    green: green4.length, verified: samples4.filter(item => item.verifiedTarget).length,
    first: samples4.slice(0, 1).map(item => item.text),
    at500: (samples4.find(item => item.t > 500) || {}).text,
    at1000: (samples4.find(item => item.t > 1000) || {}).text,
    at4000: (samples4.find(item => item.t > 4000) || {}).text,
    greenText: green4.slice(0, 2).map(item => item.text)}));
verdict('4A 未回执期间不显示「指令已发送」', sentOnly.length === 0, {sentOnly: sentOnly.length, before: before4.text});
verdict('4B acked+口位不一致显示「回读位置仍为 antX」',
    /已发送，设备未回执（回读位置仍为 ant1）/.test(last4.text), {note: last4.text});
verdict('4C 不出绿色成功', green4.length === 0, {green: green4.length});
verdict('4D 电台卡与天线区同一句',
    last4.station.replace(/^.*?（/, '').trim() === last4.text.replace(/^.*?（/, '').trim(),
    {ant: last4.text, station: last4.station});

/* 4-E 对照：设备不回 ACK + 口位不动 → 同一句「回读位置仍为 X」 */
section('项 4-E 无 ACK + 口位不动');
await page.waitForTimeout(1000);
await ctlSend({in: 'ant2', ack: false, stuck: true, interval_ms: 1000, echo: true, align: true});
await waitPort('ant2');
const run4e = await measure('ant-g1', 7000, 'ant1');
const last4e = await probe();
console.log('项4E 末态', JSON.stringify({note: last4e.text, cls: last4e.cls, station: last4e.station}));
verdict('4E 无 ACK+口位不一致也是「回读位置仍为 ant2」',
    /已发送，设备未回执（回读位置仍为 ant2）/.test(last4e.text),
    {note: last4e.text, green: run4e.samples.filter(item => item.green).length});

/* ---------- 项 2：轮询隔离 ---------- */
section('项 2 轮询隔离（有/无死设备）');
async function apiTimeline(label, target) {
    const startPort = 'ant1';
    await ctlSend({in: startPort, interval_ms: 500, echo: true, ack: true, stuck: false, align: true});
    await delay(1500);
    const t0 = Date.now();
    const sent = await command(target, {command: 'route', device_id: target}, 'S7');
    const port = PORT_OF[target];
    const marks = {t0, sentStatus: sent.status, verifiedAt: null, frameOffset: null};
    for (let index = 0; index < 160; index += 1) {
        await delay(50);
        const body = (await api('/api/devices')).body;
        const sw = (body.switches || {})['sw-g'] || {};
        const commanded = sw.commanded || null;
        if (marks.verifiedAt === null && sw.verified === true && commanded
            && String(commanded.in) === String(port)) marks.verifiedAt = Date.now() - t0;
        if (marks.verifiedAt !== null) break;
    }
    const frames = framesOf('sw-g').filter(item => item.ts >= t0 && /ports=ant/.test(item.raw));
    marks.frameOffset = frames.length ? frames[0].ts - t0 : null;
    console.log('隔离 ' + label + ' ' + JSON.stringify(marks));
    return marks;
}
const noDead = [await apiTimeline('无死设备-1', 'ant-g2'), await apiTimeline('无死设备-2', 'ant-g1')];
const deadIds = await addDeadDevices(9);
await delay(9000);
const deadSnap = (await api('/api/devices')).body;
const deadStates = deadIds.map(id => ({
    id, state: (deadSnap.switches[id] || {}).state, online: (deadSnap.switches[id] || {}).online,
    error: (deadSnap.switches[id] || {}).error
}));
console.log('死设备状态', JSON.stringify(deadStates));
const withDead = [await apiTimeline('9 死设备-1', 'ant-g2'), await apiTimeline('9 死设备-2', 'ant-g1')];
const avg = list => list.reduce((sum, item) => sum + (item.verifiedAt || 0), 0) / list.length;
const delta = Math.round(avg(withDead) - avg(noDead));
console.log('隔离汇总', JSON.stringify({noDead: noDead.map(item => item.verifiedAt),
    withDead: withDead.map(item => item.verifiedAt), delta}));
verdict('2A 9 台死设备确实持续超时（online=false、error=transport-timeout）',
    deadStates.length === 9 && deadStates.every(item => item.online === false
        && item.error === 'transport-timeout'), deadStates);
verdict('2B 有/无死设备的 verified 时间差 ≤100ms', Math.abs(delta) <= 100,
    {noDead: noDead.map(item => item.verifiedAt), withDead: withDead.map(item => item.verifiedAt), delta});
verdict('2C 无死设备时 verified ≤600ms（轮询未被拖慢）',
    noDead.every(item => item.verifiedAt !== null && item.verifiedAt <= 600),
    noDead.map(item => item.verifiedAt));

/* ---------- 收尾 ---------- */
const ui = {tierA: tierA.map(item => ({verifiedAt: item.verifiedAt, greenAt: item.greenAt,
        greenText: item.greenText, switchedAt: item.switchedAt, switchedText: item.switchedText,
        frameOffset: item.frameOffset, greenMinusFrame: item.greenMinusFrame,
        samples: item.samples.filter((one, index) => index % 10 === 0)
            .map(one => ({t: one.t, text: one.text, cls: one.cls}))})),
    tierB: tierB.map(item => ({verifiedAt: item.verifiedAt, greenAt: item.greenAt,
        greenText: item.greenText, switchedAt: item.switchedAt, switchedText: item.switchedText,
        frameOffset: item.frameOffset, greenMinusFrame: item.greenMinusFrame,
        samples: item.samples.filter((one, index) => index % 10 === 0)
            .map(one => ({t: one.t, text: one.text, cls: one.cls}))})),
    item4: samples4.filter((item, index) => index % 10 === 0).map(item => ({t: item.t, text: item.text, cls: item.cls})),
    item4e: run4e.samples.filter((item, index) => index % 10 === 0)
        .map(item => ({t: item.t, text: item.text, cls: item.cls})),
    item5: bmSamples.filter((item, index) => index % 10 === 0).map(item => ({t: item.t, text: item.text, cls: item.cls})),
    isolation: {noDead, withDead, delta, deadStates},
    final: {note: last4.text, cls: last4.cls, station: last4.station, buttons: last4.buttons}};
fs.writeFileSync(OUT + '/cand12-ui.json', JSON.stringify(ui, null, 1));
fs.writeFileSync(OUT + '/cand12-verdicts.json', JSON.stringify(results, null, 1));
await page.screenshot({path: OUT + '/cand12-op.png', fullPage: false});
await cleanup(deadIds);
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
