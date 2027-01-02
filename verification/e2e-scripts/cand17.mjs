// f25741b 发版验：同主题多帧、since 语义、成功文案带天线名、版本位、回归。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, section, delay, BASE} from './api.mjs';

const require = createRequire('/tmp/e2e-tools/');
const mqtt = require('mqtt');
const OUT = '/tmp/dx-e2e/evidence';
const LOG = '/tmp/dx-e2e/broker14.log';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const frames = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n')
    .map(line => {
        const [at, ...rest] = line.split(' ');
        return {at: Number(at), text: rest.join(' ')};
    }) : [];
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
    return (body.switches || {})['sw-g'] || {};
}

/* ---------- 项 2：版本位与旧缓存 URL ---------- */
section('项 2 版本位');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
const served = {};
for (const url of ['/js/main.mjs?v=2.4.50', '/js/pages/op-page.mjs?v=2.4.50', '/js/i18n.js?v=2.4.50',
    '/css/op.css?v=1.6.13']) {
    served[url] = await (await fetch(BASE + url)).text();
}
const old = {};
for (const url of ['/js/pages/op-page.mjs?v=2.4.49', '/js/i18n.js?v=2.4.49', '/css/op.css?v=1.6.12',
    '/js/main.mjs?v=2.4.49']) {
    old[url] = await (await fetch(BASE + url)).text();
}
verdict('2A 入口版本位 i18n/main 2.4.50、op.css 1.6.13',
    indexHtml.includes('js/main.mjs?v=2.4.50') && indexHtml.includes('js/i18n.js?v=2.4.50')
    && indexHtml.includes('css/op.css?v=1.6.13'), {});
verdict('2B main 引到 op-page 2.4.50，op-page 含新成功文案键',
    served['/js/main.mjs?v=2.4.50'].includes("op-page.mjs?v=2.4.50")
    && served['/js/pages/op-page.mjs?v=2.4.50'].includes('commandConfirmedSwitch'), {});
verdict('2C i18n 2.4.50 有「已切换到 {ant}（设备已回执）」与回退句',
    served['/js/i18n.js?v=2.4.50'].includes('已切换到 {ant}（设备已回执）')
    && served['/js/i18n.js?v=2.4.50'].includes("'op.device.commandConfirmed': '设备已回执，切换成功'"), {});
verdict('2D 旧缓存 URL 拿不到旧内容（返回当前版本字节）',
    old['/js/pages/op-page.mjs?v=2.4.49'] === served['/js/pages/op-page.mjs?v=2.4.50']
    && old['/js/i18n.js?v=2.4.49'] === served['/js/i18n.js?v=2.4.50']
    && old['/css/op.css?v=1.6.12'] === served['/css/op.css?v=1.6.13']
    && old['/js/main.mjs?v=2.4.49'] === served['/js/main.mjs?v=2.4.50'],
    {opPageSame: old['/js/pages/op-page.mjs?v=2.4.49'] === served['/js/pages/op-page.mjs?v=2.4.50'],
        cssSame: old['/css/op.css?v=1.6.12'] === served['/css/op.css?v=1.6.13']});

/* ---------- 夹具 ---------- */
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
            poll_interval_ms: 400, timeout_ms: 900},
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
    split_ack: true, split_order: 'state-first', gap_ms: 25, align: true});
await delay(1500);

/* ---------- 项 1：同主题 ack-only 帧不再挤掉状态帧 ---------- */
section('项 1 同主题 ack-only 帧');
const probes = [];
for (const target of ['ant-g2', 'ant-g1']) {
    await cargs({in: target === 'ant-g2' ? 'ant1' : 'ant2', interval_ms: 5000, echo: true, ack: true,
        stuck: false, delay_ms: 0, split_ack: true, split_order: 'state-first', gap_ms: 25, align: true});
    await delay(700);
    const before = frames().length;
    const t0 = Date.now();
    const res = await command(target, {command: 'route', device_id: target}, 'S7');
    const step = ((res.body || {}).steps || [])[0] || {};
    let verifiedAt = null;
    let lastReportAt = null;
    for (let index = 0; index < 40; index += 1) {
        await delay(60);
        const view = await swState();
        if (view.verified && (view.ports || {}).in === (target === 'ant-g2' ? 'ant2' : 'ant1')) {
            verifiedAt = Date.now() - t0;
            lastReportAt = view.last_report;
            break;
        }
    }
    const fresh = frames().slice(before);
    const stateFrame = fresh.find(item => /split-state-first/.test(item.text));
    const ackFrame = fresh.find(item => /ackonly-split-after/.test(item.text));
    probes.push({target, status: (res.body || {}).status || res.status, verifiedAt,
        stepVerified: step.verified === true,
        probe: step.readback_probe && {probes: step.readback_probe.probes, hit: step.readback_probe.hit,
            source: step.readback_probe.source, lastValues: step.readback_probe.last_values},
        stateAt: stateFrame && stateFrame.at, ackAt: ackFrame && ackFrame.at,
        lastReportAt, ports: ((await swState()).ports || {}).in});
}
console.log('同主题先后', JSON.stringify(probes));
verdict('1A 状态帧在前、ack-only 在后：首轮探针即命中',
    probes.every(item => item.probe && item.probe.hit === true && item.probe.probes >= 1
        && item.stepVerified === true), {probes});
verdict('1B 1.5 秒内 verified（不等下一拍 5 秒心跳）',
    probes.every(item => item.verifiedAt !== null && item.verifiedAt <= 1500), {probes});
verdict('1C last_report 取状态帧时间、不被后到的 ack-only 帧顶替',
    probes.every(item => item.lastReportAt && Math.abs(item.lastReportAt - item.stateAt) <= 200
        && item.ackAt > item.stateAt), {probes});

/* ---------- 项 1 续：since 语义与旧帧不续命 ---------- */
section('项 1 续 since 语义');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await delay(1000);
await cargs({in: 'ant1', interval_ms: 60000, echo: false, ack: true, stuck: true, align: true});
await delay(1400);
const frozen = [];
for (let index = 0; index < 12; index += 1) {
    await delay(500);
    const view = await swState();
    frozen.push({t: index * 500, lastReport: view.last_report, ports: (view.ports || {}).in,
        verified: !!view.verified});
}
const reports = frozen.map(item => item.lastReport);
verdict('1D 旧帧不续命：6 秒内 last_report 不前进',
    new Set(reports).size === 1, {reports: [...new Set(reports)]});
verdict('1E ack-only 不清空既有口位读数',
    frozen.every(item => item.ports === 'ant1'), {ports: [...new Set(frozen.map(item => item.ports))]});
await cargs({in: 'ant2', interval_ms: 600, echo: false, ack: true, stuck: false, align: true});
await delay(2000);
const renewed = await swState();
verdict('1F 新帧到达后 last_report 才前进并采纳新口位',
    renewed.last_report > reports[0] && (renewed.ports || {}).in === 'ant2',
    {before: reports[0], after: renewed.last_report, ports: (renewed.ports || {}).in});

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

/* ---------- 项 3：成功文案带天线名 ---------- */
section('项 3 成功文案');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await delay(3000);
const okRun = await page.evaluate(async () => {
    const btn = document.querySelector('[data-op-ant-route="ant-g2"]');
    const t0 = Date.now();
    if (btn) btn.click();
    const out = [];
    while (Date.now() - t0 < 9000) {
        const el = document.querySelector('#opAntSwitchNote');
        out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
            green: !!el && /(^|\s)good(\s|$)/.test(el.className),
            opacity: el ? Number(getComputedStyle(el).opacity) : null});
        await new Promise(resolve => setTimeout(resolve, 80));
    }
    return out;
});
const green = okRun.find(item => item.green && item.text);
console.log('成功文案采样', JSON.stringify(okRun.filter((item, index) => index % 15 === 0)));
verdict('3A 绿色文案带天线名「已切换到 G 20m B（设备已回执）」',
    !!green && green.text === '已切换到 G 20m B（设备已回执）', {green});
verdict('3B 绿色 3 秒内出现且 ≤1.5 秒',
    !!green && green.t <= 1500, {greenAt: green && Math.round(green.t)});
const late = okRun.filter(item => item.t >= 6000);
verdict('3C 绿色约 6 秒后淡出/撤除',
    late.length > 0 && (late[late.length - 1].opacity <= 0.3 || !green || !late[late.length - 1].text),
    {last: late[late.length - 1]});
verdict('3D 回退句仍在（取不到天线名时用「设备已回执，切换成功」）',
    served['/js/i18n.js?v=2.4.50'].includes("'op.device.commandConfirmed': '设备已回执，切换成功'")
    && served['/js/pages/op-page.mjs?v=2.4.50'].includes('antennaName'), {});

/* ---------- 项 4：两档未回执文案 ---------- */
section('项 4 两档文案');
async function runClick(selector, ms) {
    return page.evaluate(async ({selector, ms}) => {
        const btn = document.querySelector(selector);
        const t0 = Date.now();
        if (btn) btn.click();
        const out = [];
        while (Date.now() - t0 < ms) {
            const el = document.querySelector('#opAntSwitchNote');
            const station = document.querySelector('#opStationNote');
            out.push({t: Date.now() - t0, text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
                cls: el ? el.className : '', green: !!el && /(^|\s)good(\s|$)/.test(el.className),
                station: station ? station.textContent.replace(/\s+/g, ' ').trim() : ''});
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return out;
    }, {selector, ms});
}
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await command('ant-g1', {command: 'route', device_id: 'ant-g1'}, 'S7');
await delay(2500);
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: true, align: true});
await delay(1200);
const ackedRun = await runClick('[data-op-ant-route="ant-g2"]', 9000);
const lastAcked = ackedRun[ackedRun.length - 1];
verdict('4A 已回执+不一致：两处都是「已回执·未回读（回读位置仍为 ant1）」',
    lastAcked.text === ACKED && lastAcked.station === ACKED && !lastAcked.green, {last: lastAcked});
const wrongTier = ackedRun.filter(item => item.text === UNACKED).length;
verdict('4B 已回执档不出现另一档文案', wrongTier === 0, {wrong: wrongTier});

await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: false, stuck: true, align: true});
await delay(1500);
const unackedRun = await runClick('[data-op-ant-route="ant-g2"]', 8000);
const lastUnacked = unackedRun[unackedRun.length - 1];
const leftover = unackedRun.filter(item => item.text === ACKED).length;
verdict('4C 未回执+不一致：两处都是「已发送，设备未回执（回读位置仍为 ant1）」',
    lastUnacked.text === UNACKED && lastUnacked.station === UNACKED, {last: lastUnacked, leftover});

/* ---------- 项 4 续：band-mismatch、静默无绿 ---------- */
await page.waitForTimeout(1500);
const bm = await runClick('[data-op-ant-route="ant-g3"]', 8000);
const bmFirst = bm.find(item => /该波段没有可用天线/.test(item.text));
const bmKeep = bmFirst && bm.filter(item => item.t >= bmFirst.t)
    .every(item => /该波段没有可用天线/.test(item.text));
verdict('4D band-mismatch 黄色 8 秒不被顶掉',
    !!bmKeep && /op-antswitch-pending/.test(bmFirst.cls) && !/指令发送失败/.test(bmFirst.text),
    {first: bmFirst && bmFirst.text, last: bm[bm.length - 1].text});

await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: true, align: true});
await delay(1200);
const silent = await runClick('[data-op-ant-route="ant-g2"]', 6000);
verdict('4E 静默设备不出绿色、保持黄色未回执',
    silent.every(item => !item.green) && /op-antswitch-pending/.test(silent[silent.length - 1].cls),
    {last: silent[silent.length - 1]});

const modelRoute = await command('ant-m2', {command: 'route', device_id: 'ant-m2'}, 'S8');
const modelStep = ((modelRoute.body || {}).steps || [])[0] || {};
verdict('4F 型号链路 steps[0].verified 与探针 source',
    modelStep.verified === true && (modelStep.readback_probe || {}).source === 'model',
    {step: {verified: modelStep.verified, source: (modelStep.readback_probe || {}).source,
        probes: (modelStep.readback_probe || {}).probes}});

fs.writeFileSync(OUT + '/cand17-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand17-detail.json', JSON.stringify({probes, frozen, okRun, ackedRun, unackedRun,
    bm, silent, modelStep}, null, 1));
await page.screenshot({path: OUT + '/cand17-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
