// 0cdc5be 定向：手动点击 note 时间轴拉长到 9 秒，看保鲜后是否降级、以及 6 秒过期行为。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {BASE, login, api, command, delay, section} from './api.mjs';

const OUT = process.env.PR17_OUT || '/tmp/dx-e2e/evidence';
fs.mkdirSync(OUT, {recursive: true});
const sendRaw = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
        socket.close();
        if (error) reject(error); else resolve();
    });
});

await login();
section('准备');
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: false}});
await sendRaw(14020);
await delay(2500);
console.log('route ant-40 ' + (await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S1')).status);
await delay(2500);

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const frames = [];
page.on('websocket', ws => ws.on('framereceived', frame => {
    let body = null;
    try { body = JSON.parse(String(frame.payload || '')); } catch { body = null; }
    const data = body && body.payload && typeof body.payload === 'object' ? body.payload : body;
    if (!data || !/switch-verified|band-link-tick/.test(String(data.action || ''))) return;
    frames.push({t: Date.now(), action: data.action, antenna_id: data.antenna_id,
        antenna_name: data.antenna_name, acked: data.acked});
}));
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
    window.__start = Date.now();
});

section('手动点击 ant-20（采样 9 秒）');
await page.evaluate(() => { window.__start = Date.now(); });
await page.click('[data-op-ant-route="ant-20"]', {timeout: 15000});
await delay(9000);
const samples = (await page.evaluate(() => window.__notes || []));
const start = await page.evaluate(() => window.__start);
const timeline = [];
for (const item of samples.filter(entry => entry.t >= start)) {
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) {
        timeline.push({t: item.t - start, text: item.text, cls: item.cls});
    }
}
console.log('时间轴 ' + JSON.stringify(timeline));
console.log('帧 ' + JSON.stringify(frames.filter(item => item.t >= start).map(item => ({t: item.t - start,
    action: item.action, antenna_id: item.antenna_id, acked: item.acked}))));
fs.writeFileSync(OUT + '/pr18j2.json', JSON.stringify({timeline,
    frames: frames.filter(item => item.t >= start).map(item => ({t: item.t - start, action: item.action,
        antenna_id: item.antenna_id, acked: item.acked}))}, null, 1));
await browser.close();
console.log('DONE');
