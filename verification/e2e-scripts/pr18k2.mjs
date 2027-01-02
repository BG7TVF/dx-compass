// 补测：联动 2m 路径（144200）的绿字同步 —— 上一轮误用 432000（70cm）。
import fs from 'node:fs';
import dgram from 'node:dgram';
import {chromium} from 'playwright-core';
import {createRequire} from 'node:module';
import {BASE, login, api, delay, section} from './api.mjs';

const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const lines = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const cmdLines = () => lines(LOG).filter(line => /CMD sw-g /.test(line));
const sendRaw = freq => new Promise((resolve, reject) => {
    const xml = '<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName>' +
        '<RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>' + String(freq) + '</Freq>' +
        '<Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
    const socket = dgram.createSocket('udp4');
    socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
        socket.close(); if (error) reject(error); else resolve();
    });
});

await login();
const require = createRequire(import.meta.url);
const mqtt = require('mqtt').connect('mqtt://127.0.0.1:' + Number(process.env.PR17_BROKER_PORT || 18845));
await new Promise((resolve, reject) => { mqtt.once('connect', resolve); mqtt.once('error', reject); });
const cargs = body => new Promise(resolve => mqtt.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve()));
const base = {interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};
await api('/api/devices', {method: 'POST', body: {action: 'band-link', seat: 'S1', enabled: true, operator: 'BG7TV'}});
await delay(1200);
const snapSw = async () => ((await api('/api/devices')).body.switches || {})['sw-g'] || {};

const loginRes = await fetch(BASE + '/api/auth/login', {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1200);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('[data-op-ant-route]', {timeout: 30000});
await page.waitForTimeout(2500);
await page.evaluate(() => {
    window.__notes = [];
    const text = el => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
    setInterval(() => {
        const el = document.querySelector('#opAntSwitchNote');
        window.__notes.push({t: Date.now(), text: text(el), cls: el ? el.className : ''});
    }, 20);
});
section('联动 2m（144200）');
const runs = [];
for (const [freq, target, name] of [[144200, 'ant3', 'ANT 2m'], [21020, 'ant1', 'ANT 20/15/10']]) {
    await cargs(Object.assign({in: target === 'ant3' ? 'ant1' : 'ant3'}, base));
    await delay(1200);
    const markRun = cmdLines().length;
    const t0 = Date.now();
    await sendRaw(freq);
    let cmdAt = null;
    for (let index = 0; index < 150; index += 1) {
        const found = cmdLines();
        if (found.length > markRun) { cmdAt = Number(found[markRun].split(' ')[0]); break; }
        await delay(10);
    }
    let verifiedAt = null;
    for (let index = 0; index < 90; index += 1) {
        const view = await snapSw();
        if (view.verified && (view.ports || {}).in === target) { verifiedAt = Date.now(); break; }
        await delay(40);
    }
    await delay(1600);
    const green = (await page.evaluate(() => window.__notes || []))
        .filter(item => item.t >= t0 && /good/.test(item.cls) && /已切换/.test(item.text) && item.text.includes(name))[0] || null;
    runs.push({freq, name, publish: cmdAt ? cmdAt - t0 : null,
        verified: verifiedAt && cmdAt ? verifiedAt - cmdAt : null,
        greenAt: green && verifiedAt ? green.t - verifiedAt : null, text: green && green.text});
    console.log('同步 ' + JSON.stringify(runs[runs.length - 1]));
    await delay(800);
}
await browser.close();
mqtt.end();
console.log('DONE ' + JSON.stringify(runs));
