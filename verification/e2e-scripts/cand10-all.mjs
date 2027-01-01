// 751a001 定向复验：口位归一（一致/字面差异/不匹配/无口位）、归属收敛、OP 绿色成功与不匹配黄字。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, snapshot, section, delay} from './api.mjs';

const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const mqtt = require('mqtt');
const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18840');
await new Promise(resolve => ctl.on('connect', resolve));
const setPorts = (id, value) => ctl.publish('e2e/pv/' + id + '/control', JSON.stringify(value ? {in: value} : {}));

/* 一条完整链路：radio-pv（席位 6）→ sw-pv(in) → ant-pv1 / ant-pv2 */
for (const id of ['radio-pv', 'sw-pv', 'ant-pv1', 'ant-pv2']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
}
setPorts('sw-pv', 'ant1');
await delay(600);
console.log('radio-pv', (await saveDevice({id: 'radio-pv', name: 'Radio PV', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '6', computer: 'PC-P', model: 'IC-7610'}, access: {}})).status);
console.log('sw-pv', (await saveDevice({
    id: 'sw-pv', name: 'PV 切换器', type: 'switch', bands: '', access_method: 'custom',
    config: {out_count: '4'}, access: {
        protocol: 'mqtt',
        connection: {host: '127.0.0.1', port: 18840, topic_prefix: 'e2e/pv/sw-pv', poll_interval_ms: 500,
            timeout_ms: 900},
        presence: {mode: 'lwt', stale_ms: 15000},
        fields: [
            {id: 'state', label: '状态', data_type: 'string', read: {state_topic: 'heartbeat', json_path: 'data.state'}},
            {id: 'ports', label: '端口', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
            {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
        ],
        commands: [{
            id: 'select', label: '选择', mode: 'set',
            bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
            payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
            topic: 'command'
        }],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 2000}
    }
})).status);
console.log('ant-pv1', (await saveDevice({id: 'ant-pv1', name: 'PV 20m', type: 'antenna', bands: '20m'})).status);
console.log('ant-pv2', (await saveDevice({id: 'ant-pv2', name: 'PV 40m', type: 'antenna', bands: '40m'})).status);
console.log('link radio-pv -> sw-pv',
    (await saveLink({a_device: 'radio-pv', a_port: 'out', b_device: 'sw-pv', b_port: 'in'})).status);
console.log('link sw-pv:ant1 -> ant-pv1',
    (await saveLink({a_device: 'sw-pv', a_port: 'ant1', b_device: 'ant-pv1', b_port: 'in'})).status);
console.log('link sw-pv:ant2 -> ant-pv2',
    (await saveLink({a_device: 'sw-pv', a_port: 'ant2', b_device: 'ant-pv2', b_port: 'in'})).status);
await delay(3000);

/* ---------- 1 / 2. 口位一致与字面差异 ---------- */
section('1 / 2 口位核对');
const variants = [
    {ports: 'ant1', expect: true, label: 'ant1 完全一致'},
    {ports: '1', expect: true, label: 'ant1 vs 1'},
    {ports: 'ANT01', expect: true, label: 'ant1 vs ANT01'},
    {ports: 'out1', expect: true, label: 'ant1 vs out1'},
    {ports: 'ant2', expect: false, label: 'ant1 vs ant2（不匹配）'},
    {ports: null, expect: false, label: '没有口位回报'}
];
const rows = [];
for (const item of variants) {
    setPorts('sw-pv', item.ports);
    await delay(1400);
    const sel = await command('sw-pv', {command: 'select', port: 'in', outlet: 1}, 'S6');
    const at = Date.now();
    let view = null;
    for (let i = 0; i < 20; i += 1) {
        await delay(150);
        const snap = await snapshot();
        view = (snap.body.switches || {})['sw-pv'] || {};
        if (view.verified === true) break;
    }
    const row = {label: item.label, expect: item.expect, status: sel.status, elapsed: Date.now() - at,
        state: view.state, verified: view.verified, ports: view.ports || null};
    rows.push(row);
    console.log(JSON.stringify(row));
    /* 让状态回到未确认，便于下一轮观察（改回不一致口位） */
    setPorts('sw-pv', 'ant9');
    await delay(1500);
}
for (const row of rows) {
    verdict('1/2 ' + row.label + ' → ' + (row.expect ? 'verified' : '保持未回读'),
        row.expect ? (row.verified === true && row.elapsed <= 3000) : row.verified === false,
        {state: row.state, verified: row.verified, elapsed: row.elapsed, ports: row.ports});
}
const mismatchRow = rows.find(row => row.label.includes('不匹配'));
verdict('2a 不匹配时保留设备实际口位', !!(mismatchRow.ports && String(mismatchRow.ports.in).toLowerCase() === 'ant2'),
    {ports: mismatchRow.ports});

/* ---------- 4. 归属收敛 ---------- */
section('4 归属投影收敛');
setPorts('sw-pv', 'ant1');
await delay(1200);
const route = await command('ant-pv1', {command: 'route', device_id: 'ant-pv1'}, 'S6');
const reactAt = Date.now();
let seat = null;
for (let i = 0; i < 25; i += 1) {
    await delay(150);
    const snap = await snapshot();
    seat = ((((snap.ownership || {}).by_seat) || {}).S6) || {};
    if (seat.ant_switch && seat.ant_switch.unconfirmed === false) break;
}
console.log('S6', JSON.stringify({route: route.status, elapsed: Date.now() - reactAt,
    ant: seat && seat.ant_switch, selections: seat && seat.selections}));
verdict('4a 轮询口位让通路确认（unconfirmed=false）', !!seat
    && (seat.ant_switch || {}).unconfirmed === false, {ant: seat && seat.ant_switch});
verdict('4b 3 秒内收敛', Date.now() - reactAt <= 3000, {elapsed: Date.now() - reactAt});
verdict('4c selections / confirmed 含目标天线', !!seat
    && JSON.stringify(seat.selections || {}).includes('ant-pv1'), {selections: seat && seat.selections});

/* ---------- UI：绿色成功 + 淡出；不匹配黄字不出绿 ---------- */
section('UI 绿色成功与不匹配');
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
const probe = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    return {text: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        cls: note ? note.className : '', opacity: note ? getComputedStyle(note).opacity : null};
});
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1600);
await sendFreq(14020, {station: 'PC-P', radioNr: '6', opCall: 'BG7TV'});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(2200);
await page.selectOption('#opSeat', 'S6');
await page.waitForTimeout(2800);

/* 先切到 40m 天线（ant-pv2），再切回 20m（ant-pv1）制造「未回读 → 已确认」跳变 */
setPorts('sw-pv', 'ant2');
await page.click('[data-op-ant-route="ant-pv2"]');
await page.waitForTimeout(3000);
setPorts('sw-pv', 'ant1');
await page.click('[data-op-ant-route="ant-pv1"]');
const t0 = Date.now();
let green = null;
const track = [];
for (let i = 0; i < 200; i += 1) {
    await page.waitForTimeout(100);
    const view = await probe();
    if (!green && /已切换到/.test(view.text)) green = {at: Date.now() - t0, text: view.text, cls: view.cls};
    if (green) track.push({t: Date.now() - t0 - green.at, text: view.text.slice(0, 16),
        opacity: Number(view.opacity)});
    if (green && Date.now() - t0 - green.at > 8000) break;
}
console.log('绿色', JSON.stringify(green));
console.log('寿命', JSON.stringify(track.filter((_, i) => i % 8 === 0)));
verdict('UI-1 正常设备 1–2 秒内出绿色「已切换到 …」', !!green
    && /已切换到 PV 20m/.test(green.text) && green.at <= 2500, green);
const g3 = track.find(item => item.t >= 3000);
const g7 = track.find(item => item.t >= 7000);
verdict('UI-2 绿色保留约 6 秒后淡出', !!g3 && g3.opacity >= 0.5 && !!g7
    && (g7.opacity <= 0.3 || !/已切换到/.test(g7.text)), {g3, g7});

setPorts('sw-pv', 'ant2');
await delay(1200);
await page.click('[data-op-ant-route="ant-pv1"]');
let misGreen = false;
const misTrack = [];
for (let i = 0; i < 60; i += 1) {
    await page.waitForTimeout(100);
    const view = await probe();
    if (/已切换到/.test(view.text)) misGreen = true;
    if (i % 10 === 0) misTrack.push({t: i * 100, note: view.text.slice(0, 30), cls: view.cls});
}
console.log('不匹配曲线', JSON.stringify(misTrack));
verdict('UI-3 口位不匹配不出绿色', !misGreen, {green: misGreen});
verdict('UI-4 不匹配时黄字写明回读位置',
    misTrack.some(item => /回读位置仍为/.test(item.note)) || /回读位置仍为/.test((await probe()).text),
    {track: misTrack.slice(-2)});

fs.writeFileSync(EVIDENCE + '/cand10-ui.json', JSON.stringify({results, rows, track, misTrack}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand10-op.png'});
await browser.close();
ctl.end();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
