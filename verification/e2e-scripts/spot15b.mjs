// 验证 SPOT 过滤与波段判定同源：每种频率下重新加载 OP 视图，数地图上的 spot 点数。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (login.headers.getSetCookie().find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();

async function openOp() {
    await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
    await page.waitForSelector('#btnMenu', {timeout: 30000});
    await page.click('#btnMenu');
    await page.click('#btnOpView');
    await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
    await page.waitForTimeout(2500);
}

for (const khz of [14020, 50150, 21470, 0]) {
    await sendFreq(khz);
    await new Promise(resolve => setTimeout(resolve, 800));
    await openOp();
    const view = await page.evaluate(() => ({
        band: (document.querySelector('.op-station-band') || {}).textContent,
        markers: document.querySelectorAll('.leaflet-marker-icon').length,
        note: (document.querySelector('#opStationNote') || {}).textContent
    }));
    console.log('freq', khz, '| band', String(view.band).trim(), '| spot markers', view.markers,
        '| note', String(view.note).trim());
}

/* 不刷新页面、只换频率：图上点数会不会跟着变（renderMap 是否被 handleStation 触发） */
await sendFreq(50150);
await page.waitForTimeout(3000);
const before = await page.evaluate(() => document.querySelectorAll('.leaflet-marker-icon').length);
await sendFreq(21470);
await page.waitForTimeout(3500);
const after = await page.evaluate(() => ({
    markers: document.querySelectorAll('.leaflet-marker-icon').length,
    band: (document.querySelector('.op-station-band') || {}).textContent
}));
console.log('QSY 不刷新：6m 时', before, '→ 21470 后', JSON.stringify(after));

await browser.close();
