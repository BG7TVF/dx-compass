// dd6b0c7 delta：settings-model 版本位 + 模拟旧缓存下的启动与各视图初始化。
import {execSync} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const ROOT = '/workspace/dx-compass-a4emwlpd';

const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (login.headers.getSetCookie().find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const auth = {cookie: 'dx_sid=' + sid, 'content-type': 'application/json'};

/* 0. 服务端版本位内容 */
for (const url of ['/js/settings-model.mjs?v=2.4.1', '/js/settings-model.mjs']) {
    const res = await fetch(BASE + url, {headers: auth});
    const body = await res.text();
    console.log('GET', url, res.status, 'bandOfKhz=', body.includes('export function bandOfKhz'),
        'cache-control=', res.headers.get('cache-control'));
}

/* 1. 模拟旧缓存：裸 URL 给旧内容，?v=2.4.1 给新内容 */
const oldSettings = execSync(`git -C ${ROOT} show origin/main:public/js/settings-model.mjs`, {encoding: 'utf8'});
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const errors = [];
const requested = [];
page.on('request', request => {
    if (request.url().includes('settings-model.mjs')) requested.push(new URL(request.url()).search || '(裸)');
});
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('console', message => {
    if (message.type() === 'error') errors.push('console: ' + message.text());
});
await page.route('**/settings-model.mjs*', route => {
    const url = route.request().url();
    if (url.includes('?v=2.4.1')) return route.continue();
    return route.fulfill({status: 200, contentType: 'text/javascript', body: oldSettings});
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(2500);
console.log('settings-model 请求过的 URL', JSON.stringify(requested));
console.log('模块错误', JSON.stringify(errors.filter(text => /does not provide an export|Failed to fetch dynamically|module/i.test(text))));

async function clickMenu(button) {
    const visible = await page.locator(button).isVisible().catch(() => false);
    if (!visible) await page.click('#btnMenu');
    await page.waitForSelector(button, {state: 'visible', timeout: 10000});
    await page.click(button);
}

async function openView(button, selector) {
    await clickMenu(button);
    await page.waitForSelector(selector, {timeout: 20000});
    await page.waitForTimeout(1200);
    return page.evaluate((sel) => {
        const node = document.querySelector(sel);
        return {exists: !!node, text: node ? node.textContent.replace(/\s+/g, ' ').trim().slice(0, 60) : ''};
    }, selector);
}

console.log('SPOT', JSON.stringify(await openView('#btnSpotView', '#grid')));
console.log('QSO', JSON.stringify(await openView('#btnQsoView', '#qsoView')));
console.log('OP', JSON.stringify(await openView('#btnOpView', '#opView')));
console.log('BandStats', JSON.stringify(await openView('#btnBandStats', '#bandStatsView')));

await clickMenu('#btnConfig');
await page.waitForSelector('#setMyCall', {timeout: 20000});
await page.waitForTimeout(1000);
console.log('Settings', JSON.stringify(await page.evaluate(() => ({
    myCall: !!document.querySelector('#setMyCall'),
    myCallValue: (document.querySelector('#setMyCall') || {}).value,
    grid: (document.querySelector('#setGrid') || {}).value
}))));
console.log('全部错误', JSON.stringify(errors.slice(0, 5)));
await browser.close();
