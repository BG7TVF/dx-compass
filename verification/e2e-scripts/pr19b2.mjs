// b04b469 取证：抓 band-link-tick 的 last 载荷 + ownership 的 routed_by。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {BASE, login, api, delay, section} from './api.mjs';

const send = (freq, tx = false) => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + freq + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>' + (tx ? 'True' : 'False') + '</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => { socket.close(); if (error) reject(error); else resolve(); });
});

await login();
const snap = (await api('/api/devices')).body || {};
console.log('ANTENNAS ' + JSON.stringify(((snap.antennas) || []).map(item => ({id: item.id, name: item.name,
    routed_by: item.routed_by, routed_by_all: item.routed_by_all}))));
console.log('SEATS ' + JSON.stringify((snap.band_link || {})));

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1400, height: 900}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const frames = [];
page.on('websocket', ws => ws.on('framereceived', frame => {
    let body = null;
    try { body = JSON.parse(String(frame.payload || '')); } catch { return; }
    const data = body && body.payload && typeof body.payload === 'object' ? body.payload : body;
    if (!data || data.action !== 'band-link-tick') return;
    frames.push({t: Date.now(), seat: data.seat, last: data.last});
}));
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(4000);
section('切换 20m → 40m → 80m，抓 last 载荷');
await send(14020);
await delay(3000);
await send(7020);
await delay(3000);
await send(3500);
await delay(3000);
console.log('FRAMES ' + JSON.stringify(frames.map(item => ({seat: item.seat, last: item.last})), null, 1));
const after = (await api('/api/devices')).body || {};
console.log('ANTENNAS_AFTER ' + JSON.stringify((after.antennas || []).map(item => ({id: item.id, routed_by: item.routed_by}))));
await browser.close();
