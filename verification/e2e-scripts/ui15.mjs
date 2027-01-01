// PR15 浏览器复验：频率联动开关 + 波段判定/提示 + 跨波段点天线。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';

const BASE = 'http://127.0.0.1:57581';
const RELAY_LOG = '/tmp/dx-e2e/relay.log';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});

let cookie = '';
async function login() {
    const res = await fetch(BASE + '/api/auth/login', {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
    });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    cookie = (set.find(item => item.startsWith('dx_sid=')) || '').split(';')[0];
    return cookie.split('=')[1];
}
async function api(path) {
    const res = await fetch(BASE + path, {headers: cookie ? {cookie} : {}});
    return {status: res.status, body: await res.json()};
}
const log = (...args) => console.log(...args);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const sid = await login();
const browser = await chromium.launch({
    executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
});
const context = await browser.newContext({viewport: {width: 1680, height: 1000}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const posts = [];
const consoleErrors = [];
page.on('request', request => {
    if (request.url().includes('/api/devices') && request.method() === 'POST') {
        posts.push(request.postData() || '');
    }
});
page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.click('#btnMenu');
await page.waitForSelector('#btnOpView', {state: 'visible', timeout: 15000});
await page.click('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(1500);

async function ui() {
    return page.evaluate(() => {
        const chip = document.querySelector('.op-station-band');
        const note = document.querySelector('#opStationNote');
        const toggle = document.querySelector('#opBandLink');
        const cards = [...document.querySelectorAll('.op-radio-card')].map(card =>
            card.textContent.replace(/\s+/g, ' ').trim());
        const occupied = [...document.querySelectorAll('.op-bandocc-cell.occupied')]
            .map(cell => cell.textContent.replace(/\s+/g, ' ').trim());
        return {
            band: chip ? chip.textContent.trim() : null,
            bandTitle: chip ? chip.getAttribute('title') : null,
            hz: (document.querySelector('.op-station-hz b') || {}).textContent || null,
            note: note ? note.textContent.replace(/\s+/g, ' ').trim() : null,
            noteClass: note ? note.className : null,
            checked: toggle ? toggle.checked : null,
            disabled: toggle ? toggle.disabled : null,
            radioCards: cards,
            occupied
        };
    });
}

async function at(khz, wait = 2600) {
    await sendFreq(khz);
    await page.waitForTimeout(wait);
    return ui();
}

async function bandLink() {
    const snap = await api('/api/devices');
    return snap.body.band_link;
}
function relayLines() {
    return fs.readFileSync(RELAY_LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

const results = [];
function record(name, data) {
    results.push({name, data});
    log('\n--- ' + name + ' ---');
    log(JSON.stringify(data));
}

/* ---------- 1. 表外频率：21.470 MHz ---------- */
const out1 = await at(21470);
record('21470 波段与提示（联动未开启）', out1);

/* ---------- 2. 点开关：请求是否真的发出、勾选是否保持 ---------- */
posts.length = 0;
const relayBefore = relayLines().length;
await page.click('#opBandLink');
await page.waitForTimeout(1200);
const toggleState = await ui();
const linkAfterOn = await bandLink();
record('点开关后：请求体 / 勾选 / 服务端 bandLink', {
    posts: posts.slice(),
    ui: {checked: toggleState.checked, note: toggleState.note, band: toggleState.band},
    bandLinkSeats: linkAfterOn.seats
});

// tick 每 2 秒一轮：表外频率不该动天线
await page.waitForTimeout(3000);
const out2 = await ui();
record('开关开启 + 表外频率 3 秒后（tick 空转）', {
    ui: {band: out2.band, note: out2.note, checked: out2.checked},
    bandLinkSeats: (await bandLink()).seats,
    relay: relayLines().length - relayBefore
});

/* ---------- 3. 5.300 MHz（表外，60m 波段边缘之外） ---------- */
const b5300 = await at(5300);
record('5300 波段与提示', {band: b5300.band, bandTitle: b5300.bandTitle, note: b5300.note, hz: b5300.hz});

/* ---------- 4. 频率 0 / 未上报 ---------- */
const zero = await at(0);
record('0 kHz（未调谐）', {band: zero.band, bandTitle: zero.bandTitle, note: zero.note, hz: zero.hz});

/* ---------- 5. 20m：联动应下发 ant-20 ---------- */
const relayAt20 = relayLines().length;
const b20 = await at(14020, 3200);
record('14020 → 20M，联动下发 ant-20', {
    band: b20.band, bandTitle: b20.bandTitle, note: b20.note, hz: b20.hz,
    occupied: b20.occupied, radioCards: b20.radioCards,
    relay: relayLines().slice(relayAt20),
    last: (await bandLink()).seats.S1 && (await bandLink()).seats.S1.last
});

/* ---------- 6. 6m：50150 ---------- */
const relayAt6 = relayLines().length;
const b6 = await at(50150, 3200);
record('50150 → 6M，联动下发 ant-6', {
    band: b6.band, bandTitle: b6.bandTitle, note: b6.note, hz: b6.hz,
    occupied: b6.occupied, radioCards: b6.radioCards,
    relay: relayLines().slice(relayAt6),
    last: (await bandLink()).seats.S1 && (await bandLink()).seats.S1.last
});

/* ---------- 7. 跨波段点天线：6m 时点 20m 天线 ---------- */
posts.length = 0;
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(1500);
const toast = await page.evaluate(() => {
    const el = document.querySelector('.op-toast');
    return el ? {text: el.textContent.replace(/\s+/g, ' ').trim(), cls: el.className} : null;
});
const afterCross = await ui();
record('6m 点 20m 天线：toast 与卡片波段', {
    toast, cardBand: afterCross.band, cardTitle: afterCross.bandTitle,
    note: afterCross.note, posts: posts.slice()
});

/* ---------- 8. 同波段点天线：6m 点 6m 天线 ---------- */
posts.length = 0;
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(1800);
const feedback = await page.evaluate(() => {
    const toast = document.querySelector('.op-toast');
    const inline = document.querySelector('[data-op-ant-route="ant-6"]');
    const result = document.querySelector('#opAntSwitch .op-device-result');
    return {
        toast: toast ? toast.textContent.replace(/\s+/g, ' ').trim() : null,
        inline: result ? result.textContent.replace(/\s+/g, ' ').trim() : null,
        chipPresent: !!inline
    };
});
record('6m 点 6m 天线（同波段）', {feedback, posts: posts.slice()});

/* ---------- 9. 2m / 70cm ---------- */
const b2 = await at(144300, 2600);
record('144300 → 2M', {band: b2.band, bandTitle: b2.bandTitle, note: b2.note,
    last: ((await bandLink()).seats.S1 || {}).last});
const b70 = await at(430000, 2600);
record('430000 → 70CM', {band: b70.band, bandTitle: b70.bandTitle, note: b70.note,
    last: ((await bandLink()).seats.S1 || {}).last});

/* ---------- 10. 再回表外：已有判定结论后 ---------- */
const out3 = await at(21470, 2600);
record('已有 70CM 判定后再到 21470', {band: out3.band, bandTitle: out3.bandTitle, note: out3.note,
    last: ((await bandLink()).seats.S1 || {}).last});

/* ---------- 11. 关掉开关 ---------- */
posts.length = 0;
await page.click('#opBandLink');
await page.waitForTimeout(1200);
const offState = await ui();
record('关掉开关', {posts: posts.slice(), checked: offState.checked, note: offState.note,
    bandLinkSeats: (await bandLink()).seats});

record('浏览器 console error', consoleErrors);

await page.screenshot({path: EVIDENCE + '/pr15-op.png', fullPage: false});
fs.writeFileSync(EVIDENCE + '/pr15-ui.json', JSON.stringify({results, consoleErrors}, null, 2));
await browser.close();
log('\nDONE');
