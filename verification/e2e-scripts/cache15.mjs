// 缓存版本位复验：入口版本位、旧 ?v= URL 的实际内容、以及「settings-model.mjs 仍是旧缓存」时前端能否启动。
import {execSync} from 'node:child_process';
import {chromium} from 'playwright-core';

const BASE = 'http://127.0.0.1:57581';
const ROOT = '/workspace/dx-compass-a4emwlpd';

const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (login.headers.getSetCookie().find(c => c.startsWith('dx_sid=')) || '').split(';')[0].split('=')[1];
const auth = {cookie: 'dx_sid=' + sid};

/* ---------- 1. 入口版本位 & 旧 URL 拿到的内容 ---------- */
const index = await (await fetch(BASE + '/', {headers: auth})).text();
const main = await (await fetch(BASE + '/js/main.mjs?v=2.4.39', {headers: auth})).text();

const checks = [
    ['op.css', 'css/op.css?v=1.6.9'],
    ['devices.css', 'css/devices.css?v=2.1.2'],
    ['i18n-gap', 'js/i18n-gap.js?v=2.4.29'],
    ['i18n.js', 'js/i18n.js?v=2.4.30'],
    ['main.mjs', 'js/main.mjs?v=2.4.39']
];
for (const [name, needle] of checks) {
    console.log('入口', name, index.includes(needle) ? 'PASS' : 'FAIL', needle);
}
const imports = [
    ['op-page', "from './pages/op-page.mjs?v=2.4.39'"],
    ['devices-page', "from './pages/devices-page.mjs?v=2.4.14'"]
];
for (const [name, needle] of imports) {
    console.log('main.mjs 引用', name, main.includes(needle) ? 'PASS' : 'FAIL', needle);
}
const settingsImport = 'from \'../settings-model.mjs\'';
const op = await (await fetch(BASE + '/js/pages/op-page.mjs?v=2.4.39', {headers: auth})).text();
console.log('op-page 引用 settings-model 无版本位', op.includes(settingsImport) ? '有（无 ?v=）' : '无');

/* 旧 ?v= URL 是否还返回旧内容 */
for (const [label, url, marker] of [
    ['op-page 旧 2.4.38', '/js/pages/op-page.mjs?v=2.4.38', 'bandOfKhz'],
    ['op-page 新 2.4.39', '/js/pages/op-page.mjs?v=2.4.39', 'bandOfKhz'],
    ['op.css 旧 1.6.8', '/css/op.css?v=1.6.8', null],
    ['i18n 旧 2.4.29', '/js/i18n.js?v=2.4.29', "op.station.outOfBand"]
]) {
    const res = await fetch(BASE + url, {headers: auth});
    const body = await res.text();
    console.log('GET', label, res.status,
        'cache-control=', res.headers.get('cache-control') || '(无)',
        'etag=', (res.headers.get('etag') || '').slice(0, 18),
        marker ? (body.includes(marker) ? '含新内容' : '缺新内容') : ('bytes=' + body.length));
}

/* ---------- 2. 模拟「浏览器仍缓存旧 settings-model.mjs」 ---------- */
const oldSettings = execSync(`git -C ${ROOT} show origin/main:public/js/settings-model.mjs`, {encoding: 'utf8'});
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const context = await browser.newContext({viewport: {width: 1400, height: 900}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const problems = [];
await page.route('**/js/settings-model.mjs*', route => route.fulfill({
    status: 200, contentType: 'text/javascript', body: oldSettings
}));
page.on('console', message => {
    if (message.type() === 'error') problems.push(message.text());
});
page.on('pageerror', error => problems.push('pageerror: ' + error.message));
await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(4000);
const booted = await page.evaluate(() => {
    const menu = document.querySelector('#btnMenu');
    return {menuPresent: !!menu, opButton: !!document.querySelector('#btnOpView'),
        qsoRows: document.querySelectorAll('#spotBody tr').length};
});
console.log('旧 settings-model（无 bandOfKhz）时：', JSON.stringify(booted));
console.log('控制台问题：', JSON.stringify(problems.slice(0, 4)));
await browser.close();
