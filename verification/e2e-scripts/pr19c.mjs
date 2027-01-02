// PR #19 8251828：结论行跨快照刷新稳定为「40M 2EL → 80M V」+ 首切带来源 + from===to 降级 + 版本位 2.4.62。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
import {BASE, login, api, saveDevice, saveLink, delay, section} from './api.mjs';

const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const BROKER = Number(process.env.PR17_BROKER_PORT || 18845);
fs.mkdirSync(OUT, {recursive: true});
const verdicts = [];
const note = (name, ok, detail) => {
    verdicts.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
};
const radioInfo = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => { socket.close(); if (error) reject(error); else resolve(); });
});

await login();
section('夹具：现场五副天线');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
await saveDevice({id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
    config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}});
await saveDevice({id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '6'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: BROKER, topic_prefix: 'e2e/pv/sw-g',
            poll_interval_ms: 400, timeout_ms: 900},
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
const ANTENNAS = [
    ['ant-20', '20M 3EL', '20m', 'ant1'],
    ['ant-40', '40M 2EL', '40m', 'ant2'],
    ['ant-80', '80M V', '80m', 'ant3'],
    ['ant-15', '15M 4EL', '15m', 'ant4'],
    ['ant-10', '10M 5EL', '10m', 'ant5']
];
for (const [id, name, band] of ANTENNAS) await saveDevice({id, name, type: 'antenna', bands: band});
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, , , port] of ANTENNAS) await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
await new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify({in: 'ant1', interval_ms: 500,
    echo: true, ack: true, stuck: false, delay_ms: 0, align: true}), () => resolve()));
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
const waitVerified = async port => {
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === port) return true;
        await delay(40);
    }
    return false;
};

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
await page.addInitScript(() => {
    window.__station = [];
    setInterval(() => {
        const el = document.getElementById('opStationNote');
        window.__station.push({t: Date.now(), text: el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '',
            title: el ? (el.getAttribute('title') || '') : ''});
    }, 20);
});
const read = () => page.evaluate(() => {
    const el = document.getElementById('opStationNote');
    const ant = document.getElementById('opAntSwitchNote');
    return {
        station: el ? {text: String(el.textContent || '').replace(/\s+/g, ' ').trim(), cls: el.className,
            title: el.getAttribute('title') || ''} : null,
        ant: ant ? String(ant.textContent || '').replace(/\s+/g, ' ').trim() : null
    };
});
const openOp = async () => {
    await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
    await page.waitForSelector('#btnMenu', {timeout: 30000});
    await page.waitForTimeout(1200);
    await page.click('#btnMenu');
    await page.click('#btnOpView');
    await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
    const sel = await page.$('#opSeat');
    if (sel && await sel.isVisible()) await page.selectOption('#opSeat', 'S1').catch(() => null);
    await page.waitForTimeout(2500);
};
await openOp();
const perf = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(item => item.name).filter(name => /main\.mjs|op-page\.mjs|link-notice/.test(name)));
console.log('PERF ' + JSON.stringify(perf));

section('项 2a：首次切换（无既有路由）');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(800);
await radioInfo(14020);
await waitVerified('ant1');
await delay(2000);
const first = await read();
console.log('首次 ' + JSON.stringify(first));
note('2a 首次仍降级为「切换到 20M 3EL」', first.station && first.station.text === '切换到 20M 3EL',
    {text: first.station && first.station.text});

section('项 1：40m → 80m，跨 3 秒快照刷新');
await radioInfo(7020);
await waitVerified('ant2');
await delay(2000);
console.log('20m→40m ' + JSON.stringify((await read()).station));
const mark = await page.evaluate(() => { window.__mark = Date.now(); return window.__mark; });
await radioInfo(3500);
await waitVerified('ant3');
await delay(10000);
const samples = (await page.evaluate(() => window.__station || [])).filter(item => item.t >= mark);
const timeline = [];
for (const item of samples) {
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) timeline.push({t: item.t - mark, text: item.text});
}
console.log('STATION 时间轴(10s) ' + JSON.stringify(timeline));
const final = await read();
console.log('最终 ' + JSON.stringify(final));
const line = (final.station && final.station.text) || '';
const arrowHit = timeline.find(item => /40M 2EL → 80M V/.test(item.text));
const afterArrow = arrowHit ? timeline.slice(timeline.indexOf(arrowHit) + 1) : [];
note('1a 最终结论行 = 「40M 2EL → 80M V」', line === '40M 2EL → 80M V', {text: line, timeline});
note('1b 箭头形态出现过且之后未退回降级', !!arrowHit && !afterArrow.some(item => /切换到 80M V/.test(item.text)),
    {arrowAt: arrowHit && arrowHit.t, after: afterArrow});
note('1c 跨过至少两次快照刷新（≥6s）仍是箭头形态', !!arrowHit && (Date.now() - (mark + arrowHit.t)) > 6000,
    {箭头出现后已保持: arrowHit ? (samples[samples.length - 1].t - mark - arrowHit.t) : null});
note('2b 波段只出现一次（无「80M → 80M V」）', (line.match(/80M/g) || []).length === 1, {count: (line.match(/80M/g) || []).length, text: line});
note('2c 主句不含 reason 字样', !/切到单频段天线|优先天线|只有这一副/.test(line), {text: line});
note('2d tooltip 里是切换依据', /切到单频段天线/.test((final.station && final.station.title) || ''),
    {title: final.station && final.station.title});
const snapApi = ((await api('/api/devices')).body.band_link || {}).seats || {};
console.log('SNAPSHOT ' + JSON.stringify(snapApi.S1));
note('2e 快照 last 已带 from_antenna_*',
    !!(snapApi.S1 && snapApi.S1.last && snapApi.S1.last.from_antenna_name), snapApi.S1 && snapApi.S1.last);

section('项 3：刷新后首切带来源');
await openOp();
await radioInfo(21020);
await waitVerified('ant4');
await delay(2500);
const afterReload = await read();
console.log('刷新后 ' + JSON.stringify(afterReload));
note('3a 刷新后首切 = 「80M V → 15M 4EL」', afterReload.station && afterReload.station.text === '80M V → 15M 4EL',
    {text: afterReload.station && afterReload.station.text});
const degrade = await page.evaluate(async () => {
    const mod = await import('/shared/op/link-notice.mjs?v=1.3.0');
    const t = (key, vars) => (key === 'op.station.linkSwitchTo' ? '切换到 ' + (vars && vars.ant) : key);
    return {same: mod.linkSwitchLine(t, {antenna_name: '80M V', from_antenna_name: '80M V'}),
        empty: mod.linkSwitchLine(t, {antenna_name: '80M V'}),
        normal: mod.linkSwitchLine(t, {antenna_name: '80M V', from_antenna_name: '40M 2EL'})};
});
console.log('linkSwitchLine ' + JSON.stringify(degrade));
note('3b from===to / 缺来源都降级，只有不同才写箭头',
    degrade.same === '切换到 80M V' && degrade.empty === '切换到 80M V' && degrade.normal === '40M 2EL → 80M V', degrade);

note('4 实载 main/op-page 为 2.4.62',
    perf.some(name => /main\.mjs\?v=2\.4\.62/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.62/.test(name)), {perf});
await page.screenshot({path: OUT + '/pr19c-op.png'});
await browser.close();
mqtt.end();
fs.writeFileSync(OUT + '/pr19c.json', JSON.stringify({perf, first, timeline, final, afterReload, degrade, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
