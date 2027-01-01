// 英文文案 + 操作员取自席位计划（换 OpCall 后开关请求里的 operator 跟着变）。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (login.headers.getSetCookie().find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const auth = {cookie: 'dx_sid=' + sid, 'content-type': 'application/json'};
async function saveSettings(patch) {
    const res = await fetch(BASE + '/api/settings', {method: 'POST', headers: auth, body: JSON.stringify(patch)});
    return res.status;
}

// 1) 换 OpCall，证明 operator 来自席位计划（不是写死的 BG7TV）
await sendFreq(21470, {opCall: 'BG7XX'});
await new Promise(resolve => setTimeout(resolve, 2500));

// 2) 切英文
console.log('save lang=en', await saveSettings({lang: 'en'}));

const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const posts = [];
page.on('request', request => {
    if (request.url().includes('/api/devices') && request.method() === 'POST') posts.push(request.postData());
});
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(3000);

const en = await page.evaluate(() => ({
    band: (document.querySelector('.op-station-band') || {}).textContent,
    bandTitle: (document.querySelector('.op-station-band') || {}).getAttribute('title'),
    note: (document.querySelector('#opStationNote') || {}).textContent,
    toggleTitle: (document.querySelector('#opBandLink') || {}).getAttribute('title')
}));
console.log('英文界面', JSON.stringify(en));

posts.length = 0;
await page.click('#opBandLink');
await page.waitForTimeout(1500);
console.log('英文界面点开关的请求', JSON.stringify(posts));
const snap = await (await fetch(BASE + '/api/devices', {headers: auth})).json();
console.log('服务端 bandLink', JSON.stringify(snap.band_link.seats));

// 3) 恢复中文，避免影响后续
console.log('restore lang=zh', await saveSettings({lang: 'zh'}));
await browser.close();
