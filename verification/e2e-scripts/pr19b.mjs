// PR #19 b04b469：结论行「A → B」现场五副天线复验 + 降级 + 拒绝/发射口径 + 版本位 2.4.61。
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
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const cmdLines = () => lines(LOG).filter(line => /CMD sw-g /.test(line));
const radioInfo = (freq, tx = false) => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>' + (tx ? 'True' : 'False') + '</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
        socket.close(); if (error) reject(error); else resolve();
    });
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
for (const [id, name, band] of ANTENNAS) {
    await saveDevice({id, name, type: 'antenna', bands: band});
}
await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'});
for (const [id, , , port] of ANTENNAS) {
    await saveLink({a_device: 'sw-g', a_port: port, b_device: id, b_port: 'in'});
}
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
const cargs = body => new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve()));
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true});
await delay(1500);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};
const waitVerified = async port => {
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === port) return Date.now();
        await delay(40);
    }
    return null;
};

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const sample = () => page.evaluate(() => {
    const read = sel => {
        const el = document.querySelector(sel);
        return el ? {text: String(el.textContent || '').replace(/\s+/g, ' ').trim(),
            cls: el.className, title: el.getAttribute('title') || ''} : null;
    };
    return {station: read('#opStationNote'), ant: read('#opAntSwitchNote')};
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
console.log('PERF', JSON.stringify(perf));

/* ---------- 2a. 首次切换（无既有路由） → 降级 ---------- */
section('项 2a：首次切换（原天线未知）');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(800);
await radioInfo(14020);
await waitVerified('ant1');
await delay(1500);
const first = await sample();
console.log('首次 ' + JSON.stringify(first));
note('2a 首次降级为「切换到 20M 3EL」',
    first.station && first.station.text === '切换到 20M 3EL', {text: first.station && first.station.text});

/* ---------- 1. 换波段 20m → 40m → 80m ---------- */
section('项 1：换波段（40m → 80m）');
await radioInfo(7020);
await waitVerified('ant2');
await delay(1500);
const second = await sample();
console.log('20m→40m ' + JSON.stringify(second.station));
await radioInfo(3500);
await waitVerified('ant3');
await delay(1500);
const third = await sample();
console.log('40m→80m ' + JSON.stringify(third));
const line = (third.station && third.station.text) || '';
const bandCount = (line.match(/80M/g) || []).length;
note('1a 结论行 = 「40M 2EL → 80M V」', line === '40M 2EL → 80M V', {text: line});
note('1b 波段只出现一次（无「80M → 80M V」）', bandCount === 1, {count: bandCount, text: line});
note('1c 不含 reason 字样', !/切到单频段天线|优先天线|只有这一副/.test(line), {text: line});
note('1d reason 改挂 tooltip', /切到单频段天线/.test(third.station && third.station.title || ''),
    {title: third.station && third.station.title});

/* ---------- 4. 成功提示行与结论行同屏 ---------- */
section('项 4：两行同屏');
console.log('同屏 ' + JSON.stringify({station: third.station && third.station.text, ant: third.ant && third.ant.text}));
const antText = (third.ant && third.ant.text) || '';
note('4a 成功提示行写「已从 40M 2EL 切换到 80M V（回读已确认）」',
    /已从 40M 2EL 切换到 80M V（回读已确认）/.test(antText), {text: antText});
note('4b 两行方向一致、不矛盾（同一对天线，结论行不带 reason）',
    /40M 2EL → 80M V/.test(line) && !/切到单频段天线/.test(line) && !/已从 80M V 切换到 40M 2EL/.test(antText),
    {station: line, ant: antText});
note('4c 结论行不重复写「（回读已确认）」等回执字样', !/回执|回读已确认/.test(line), {text: line});

/* ---------- 3. 刷新页面后第一次切换 ---------- */
section('项 3：刷新后首切（原天线由服务端给）');
await openOp();
const markReload = Date.now();
await radioInfo(21020);
await waitVerified('ant4');
await delay(1800);
const afterReload = await sample();
console.log('刷新后 ' + JSON.stringify(afterReload));
note('3 刷新后首切写「80M V → 15M 4EL」',
    afterReload.station && afterReload.station.text === '80M V → 15M 4EL',
    {text: afterReload.station && afterReload.station.text, delta: Date.now() - markReload > 0});

/* ---------- 5. 拒绝 / 发射口径 ---------- */
section('项 5a：整波段无候选（6m）');
await radioInfo(50100);
await delay(4000);
const rejected = await sample();
console.log('拒绝 ' + JSON.stringify(rejected));
note('5a 拒绝仍写「6M 该频段没有本席位可达的天线」',
    /6M 该频段没有本席位可达的天线/.test((rejected.station && rejected.station.text) || ''),
    {station: rejected.station && rejected.station.text, ant: rejected.ant && rejected.ant.text});

section('项 5b：发射中（tx-active）');
await radioInfo(7020, true);
await delay(2500);
const tx = await sample();
console.log('发射中 ' + JSON.stringify(tx));
const txText = (tx.station && tx.station.text) || '';
note('5b 发射中口径仍是「正在发射…」且不含新结论行箭头', /发射/.test(txText) && !/→/.test(txText), {text: txText});
await radioInfo(7020, false);
await delay(2500);

section('项 5c：占用口径文案（页面实载模块）');
const occupiedLabel = await page.evaluate(async () => {
    const mod = await import('/shared/op/link-notice.mjs?v=1.3.0');
    return {reasons: mod.LINK_REJECT_REASONS, switchReasons: mod.LINK_SWITCH_REASONS};
});
console.log('reasons ' + JSON.stringify(occupiedLabel));
note('5c 拒绝/占用仍走 rejectNotice 的 reason 清单（占用/发射在列）',
    occupiedLabel.reasons.includes('occupied') && occupiedLabel.reasons.includes('tx-active'),
    occupiedLabel);

/* ---------- 版本位 ---------- */
note('6 实际加载 main/op-page 均为 2.4.61',
    perf.some(name => /main\.mjs\?v=2\.4\.61/.test(name)) && perf.some(name => /op-page\.mjs\?v=2\.4\.61/.test(name)),
    {perf});
note('7 linkSwitchLine 对 from===to 降级为「切换到 B」',
    String(await page.evaluate(async () => {
        const mod = await import('/shared/op/link-notice.mjs?v=1.3.0');
        const t = (key, vars) => (key === 'op.station.linkSwitchTo' ? '切换到 ' + (vars && vars.ant) : key);
        return mod.linkSwitchLine(t, {antenna_name: '80M V', from_antenna_name: '80M V'});
    })) === '切换到 80M V');

await page.screenshot({path: OUT + '/pr19b-op.png'});
await browser.close();
mqtt.end();
fs.writeFileSync(OUT + '/pr19b.json', JSON.stringify({perf, first, second: second.station, third,
    afterReload, rejected: rejected.station, tx: tx.station, verdicts}, null, 1));
console.log('DONE ' + verdicts.filter(item => item.ok).length + '/' + verdicts.length);
