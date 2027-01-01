// 验证 SPOT 过滤与波段判定同源：插 3 条 band 不同的 spot，再看 OP 地图上有几条。
const sqlite3 = (await import('/workspace/dx-compass-a4emwlpd/node_modules/sqlite3/lib/sqlite3.js')).default;
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const DB = '/tmp/dx-e2e/app/dxcompass';

function open() {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB, error => error ? reject(error) : resolve(db));
    });
}
function run(db, sql, params) {
    return new Promise((resolve, reject) => db.run(sql, params, error => error ? reject(error) : resolve()));
}
function close(db) {
    return new Promise(resolve => db.close(resolve));
}

const db = await open();
await run(db, 'DELETE FROM spots');
const now = new Date().toISOString();
const rows = [
    ['20m spot', 14020, 35.0, 139.0, '20m'],
    ['6m spot', 50150, 36.0, 140.0, '6m'],
    ['out-of-band spot', 21470, 37.0, 141.0, '']
];
for (const [call, freq, lat, lon, band] of rows) {
    await run(db, `INSERT INTO spots (timestamp, monitored_call, de, freq, spot_call, comment, mode,
        band, lat, lon, sender_grid, receiver_grid, source)
        VALUES (?, 'BG7TVF', ?, ?, ?, 'CW 20 dB', 'CW', ?, ?, ?, 'PM95', 'QM06', 'rbn')`,
    [now, call, freq, call, band, lat, lon]);
}
await close(db);
console.log('spots inserted');

const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (login.headers.getSetCookie().find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(2000);

async function markers() {
    return page.evaluate(() => ({
        total: document.querySelectorAll('.leaflet-marker-icon').length,
        spotIcons: document.querySelectorAll('.leaflet-marker-icon').length
    }));
}

for (const khz of [14020, 50150, 21470, 0]) {
    await sendFreq(khz);
    await page.waitForTimeout(3500);
    const band = await page.evaluate(() => (document.querySelector('.op-station-band') || {}).textContent);
    console.log('freq', khz, 'band', String(band).trim(), 'markers', JSON.stringify(await markers()));
}

await browser.close();
