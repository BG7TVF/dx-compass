// 263f0e6 复验：P2（warn 级旧提示按现算让位）+ 版本位 2.4.51。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, saveLink, command, section, delay, BASE} from './api.mjs';

const require = createRequire('/tmp/e2e-tools/');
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

section('版本位');
const indexHtml = await (await fetch(BASE + '/index.html')).text();
const main = await (await fetch(BASE + '/js/main.mjs?v=2.4.51')).text();
const opPage = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.51')).text();
const oldPage = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.50')).text();
const opCss = await (await fetch(BASE + '/css/op.css?v=1.6.13')).text();
const i18n = await (await fetch(BASE + '/js/i18n.js?v=2.4.50')).text();
verdict('V1 入口版本位 main 2.4.51、i18n 2.4.50、op.css 1.6.13',
    indexHtml.includes('js/main.mjs?v=2.4.51') && indexHtml.includes('js/i18n.js?v=2.4.50')
    && indexHtml.includes('css/op.css?v=1.6.13'), {});
verdict('V2 main 引到 op-page 2.4.51，实际内容为新版',
    main.includes('op-page.mjs?v=2.4.51') && opPage.length > 1000
    && opPage.includes('commandConfirmedSwitch'), {opPageBytes: opPage.length});
verdict('V3 旧 URL op-page?v=2.4.50 返回当前字节（无旧缓存内容）', oldPage === opPage, {});
verdict('V4 i18n 仍是 2.4.50 且含成功/未回执文案',
    i18n.includes('已切换到 {ant}（设备已回执）') && i18n.includes('回读位置仍为 {pos}'), {});
console.log('css 字节', opCss.length);

/* ---------- 夹具 ---------- */
section('夹具');
for (const id of ['radio-g', 'sw-g', 'ant-g1', 'ant-g2', 'ant-g3']) {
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
console.log('设备', st.map(item => item.status).join(','));
for (const link of [
    {a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant1', b_device: 'ant-g1', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant2', b_device: 'ant-g2', b_port: 'in'},
    {a_device: 'sw-g', a_port: 'ant3', b_device: 'ant-g3', b_port: 'in'}]) {
    const saved = await saveLink(link);
    if (saved.status >= 400) console.log('link 失败', JSON.stringify(link), saved.status);
}
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const cargs = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});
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
await sendFreq(14020, {station: 'PC-G', radioNr: '7', opCall: 'BG7TV'});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(2000);

const runClick = (selector, ms) => page.evaluate(async ({selector, ms}) => {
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
        await new Promise(resolve => setTimeout(resolve, 80));
    }
    return out;
}, {selector, ms});

/* ---------- P2：先已回执+不一致，再丢 ACK ---------- */
section('P2 warn 让位');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: true, align: true});
await delay(1200);
await runClick('[data-op-ant-route="ant-g2"]', 5500);
const acked = await page.evaluate(() => {
    const el = document.querySelector('#opAntSwitchNote');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
});
verdict('P1 前置：已回执+不一致显示「已回执·未回读（回读位置仍为 ant1）」', acked === ACKED, {acked});

/* 同一设备开始丢 ACK：口位保持 ant1，命令不会被执行 */
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: false, stuck: true, align: true});
await delay(1200);
const run = await runClick('[data-op-ant-route="ant-g2"]', 6000);
const firstUnacked = run.find(item => item.text === UNACKED);
const last = run[run.length - 1];
console.log('档位切换采样', JSON.stringify(run.filter((item, index) => index % 8 === 0)));
verdict('P2a 新命令返回前天线区已是现算档「已发送，设备未回执…」',
    !!firstUnacked && firstUnacked.t <= 1500, {at: firstUnacked && Math.round(firstUnacked.t)});
verdict('P2b 同一时刻电台卡同档', !!firstUnacked && firstUnacked.station === UNACKED,
    {station: firstUnacked && firstUnacked.station});
verdict('P2c 结束时两处仍一致且无绿色',
    last.text === UNACKED && last.station === UNACKED && !last.green && /op-antswitch-pending/.test(last.cls),
    {last});
const stale = run.filter(item => item.text === ACKED).length;
verdict('P2d 不再出现旧档文案（已回执·未回读）', stale === 0, {staleSamples: stale, total: run.length});

/* ---------- 回归抽查 ---------- */
section('回归');
await cargs({in: 'ant1', interval_ms: 800, echo: true, ack: true, stuck: false, align: true});
await delay(1500);
const okRun = await runClick('[data-op-ant-route="ant-g2"]', 8000);
const green = okRun.find(item => item.green && item.text);
verdict('R1 正常换口绿色「已切换到 G 20m B（设备已回执）」≤1.5 秒',
    !!green && green.text === '已切换到 G 20m B（设备已回执）' && green.t <= 1500,
    {greenAt: green && Math.round(green.t), text: green && green.text});
const late = okRun[okRun.length - 1];
verdict('R2 绿色约 6 秒后撤除', !/已切换到/.test(late.text), {last: late.text});
const bm = await runClick('[data-op-ant-route="ant-g3"]', 6000);
const bmFirst = bm.find(item => /该波段没有可用天线/.test(item.text));
verdict('R3 band-mismatch 黄色 6 秒不被顶掉',
    !!bmFirst && /op-antswitch-pending/.test(bmFirst.cls)
    && bm.filter(item => item.t >= bmFirst.t).every(item => /该波段没有可用天线/.test(item.text)),
    {first: bmFirst && bmFirst.text});

fs.writeFileSync(OUT + '/cand18-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand18-detail.json', JSON.stringify({acked, run, okRun, bm}, null, 1));
await page.screenshot({path: OUT + '/cand18-op.png'});
await browser.close();
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
