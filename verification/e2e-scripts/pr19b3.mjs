// b04b469 取证 2：结论行是否「先画出 A → B、再被快照降级」，以及快照 last 字段。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {BASE, login, api, delay, section} from './api.mjs';

const send = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + freq + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => { socket.close(); if (error) reject(error); else resolve(); });
});
await login();
const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1400, height: 900}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1200);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(3000);
await page.evaluate(() => {
    window.__station = [];
    const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    setInterval(() => {
        window.__station.push({t: Date.now(), text: text(document.getElementById('opStationNote'))});
    }, 20);
});
section('切到 80m，20ms 采样 6 秒');
await page.evaluate(() => { window.__start = Date.now(); });
await send(3000);   // 先离开 80m
await delay(2500);
await page.evaluate(() => { window.__start = Date.now(); });
await send(3500);   // 再切回 80m
await delay(6500);
const start = await page.evaluate(() => window.__start);
const samples = (await page.evaluate(() => window.__station || [])).filter(item => item.t >= start);
const timeline = [];
for (const item of samples) {
    if (!timeline.length || timeline[timeline.length - 1].text !== item.text) {
        timeline.push({t: item.t - start, text: item.text});
    }
}
console.log('STATION 时间轴 ' + JSON.stringify(timeline));
const snap = (await api('/api/devices')).body || {};
console.log('SNAPSHOT last ' + JSON.stringify(((snap.band_link || {}).seats || {}).S1 || {}));
await browser.close();
