// 0cdc5be 定向之二：制造「先 ACK 档、后回读档」的现场时序，看保鲜是否挡住降级改写。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
import {BASE, login, api, command, delay, section} from './api.mjs';

const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
const BROKER = Number(process.env.PR17_BROKER_PORT || 18845);
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + BROKER);
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
const cargs = body => new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve()));
const sendRaw = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => { socket.close(); if (error) reject(error); else resolve(); });
});

await login();
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
await sendRaw(14020);
await delay(2000);
console.log('route ant-40 ' + (await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S1')).status);
await delay(2000);
// 回读延迟 900ms：ACK 先到，回读档后到，模拟现场 0.36s → 0.47s 的时序（拉长到 ~1.1s）
await cargs({in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 900, align: true});
await delay(1200);

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const frames = [];
page.on('websocket', ws => ws.on('framereceived', frame => {
    let body = null;
    try { body = JSON.parse(String(frame.payload || '')); } catch { body = null; }
    const data = body && body.payload && typeof body.payload === 'object' ? body.payload : body;
    if (!data || !/switch-verified/.test(String(data.action || ''))) return;
    frames.push({t: Date.now(), action: data.action, antenna_id: data.antenna_id, acked: data.acked});
}));
const responses = [];
page.on('response', async res => {
    if (!/\/api\/devices\/[^/]+\/command/.test(res.url())) return;
    let body = null; try { body = await res.json(); } catch { body = null; }
    responses.push({t: Date.now(), status: res.status(), ack: body && body.ack});
});
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1200);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
const seatSelect = await page.$('#opSeat');
if (seatSelect && await seatSelect.isVisible()) await page.selectOption('#opSeat', 'S1').catch(() => null);
await page.waitForTimeout(2500);
await page.evaluate(() => {
    window.__notes = [];
    const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    setInterval(() => {
        const el = document.querySelector('#opAntSwitchNote');
        window.__notes.push({t: Date.now(), text: text(el), cls: el ? el.className : ''});
    }, 20);
});
section('点击 ant-20（回读延迟 900ms）');
await page.evaluate(() => { window.__start = Date.now(); });
await page.click('[data-op-ant-route="ant-20"]', {timeout: 15000});
await delay(150);
await cargs({ack: false});     // 回读确认时设备已不再回执 → 回读档候选
await delay(8000);
const start = await page.evaluate(() => window.__start);
const samples = (await page.evaluate(() => window.__notes || [])).filter(item => item.t >= start);
const timeline = [];
for (const item of samples) {
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) {
        timeline.push({t: item.t - start, text: item.text, cls: item.cls});
    }
}
console.log('时间轴 ' + JSON.stringify(timeline));
console.log('帧 ' + JSON.stringify(frames.filter(item => item.t >= start).map(item => ({t: item.t - start, acked: item.acked, id: item.antenna_id}))));
console.log('命令响应 ' + JSON.stringify(responses.filter(item => item.t >= start).map(item => ({t: item.t - start, status: item.status, ack: item.ack}))));
fs.writeFileSync(OUT + '/pr18j3.json', JSON.stringify({timeline,
    frames: frames.filter(item => item.t >= start), responses}, null, 1));
await browser.close();
mqtt.end();
console.log('DONE');
