// 诊断：列出 OP 页加载与操作期间 >=400 的请求，确认 console error 的来源。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = ((res.headers.getSetCookie()).find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const bad = [];
page.on('response', response => {
    if (response.status() >= 400) bad.push({status: response.status(), url: response.url()});
});
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await sendFreq(14020);
await page.waitForTimeout(6000);
console.log(JSON.stringify(bad, null, 1));
await browser.close();
