// 2bb0c98 delta 复验（浏览器，第二轮）：7a / 7b / 3a / 6b / 6c 精确取样。
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, command, snapshot, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
fs.mkdirSync(EVIDENCE, {recursive: true});

const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}

await login();
section('夹具清理');
for (const id of ['radio-c5m', 'mx-c5', 'ant-c5m']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}
const devices = ((await snapshot()).body.devices || []);
console.log('radio-1', JSON.stringify((devices.find(item => item.id === 'radio-1') || {}).config));
console.log('matrix-1', (devices.find(item => item.id === 'matrix-1') || {}).id);

const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({username: 'admin', password: 'DxE2ePass123'})
});
const sid = (loginRes.headers.getSetCookie().find(item => item.startsWith('dx_sid=')) || '')
    .split(';')[0].split('=')[1];
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage']});
const context = await browser.newContext({viewport: {width: 1600, height: 950}});
await context.addCookies([{name: 'dx_sid', value: sid, domain: '127.0.0.1', path: '/'}]);
const page = await context.newPage();
const errors = [];
const commandLog = [];
page.on('pageerror', error => errors.push('pageerror: ' + error.message));
page.on('response', async response => {
    if (!/\/api\/devices\/[^/]+\/command/.test(response.url())) return;
    let body = null;
    try { body = await response.json(); } catch (error) { body = null; }
    commandLog.push({device: response.url().split('/').slice(-2)[0], status: response.status(), body});
});

async function menu(view) {
    await page.click('#btnMenu');
    const button = await page.waitForSelector(view, {state: 'visible', timeout: 15000});
    await button.click();
    await page.waitForTimeout(1200);
}
async function probe() {
    return page.evaluate(() => {
        const note = document.querySelector('#opAntSwitchNote');
        const cells = [...document.querySelectorAll('.op-station-meta-cell')].map(cell => ({
            label: (cell.querySelector('span') || {}).textContent || '',
            value: (cell.querySelector('b') || {}).textContent || '',
            title: (cell.querySelector('b') || {}).getAttribute ? ((cell.querySelector('b') || {}).getAttribute('title') || '') : ''
        }));
        return {
            note: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
            noteClass: note ? note.className : '',
            cells,
            chips: [...document.querySelectorAll('[data-op-ant-route]')].map(button => ({
                id: button.dataset.opAntRoute, current: button.classList.contains('is-current'),
                pressed: button.getAttribute('aria-pressed'), cls: button.className
            }))
        };
    });
}
const antCellOf = view => view.cells.find(cell => cell.label === '天线') || null;

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1500);
await sendFreq(14020);
await menu('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read', {timeout: 30000});
await page.waitForTimeout(3000);

/* ---------- 7a. 当前接通的天线用强调色 ---------- */
section('7a 选中用强调色');
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(3500);
let view = await probe();
const currentChips = view.chips.filter(chip => chip.current);
console.log('7a 当前接通', JSON.stringify({view: view.chips, note: view.note}));
verdict('7a-1 每个「当前接通」按钮都带 is-current 且 aria-pressed=true，含 ant-20',
    currentChips.length >= 1 && currentChips.some(chip => chip.id === 'ant-20')
    && currentChips.every(chip => chip.pressed === 'true' && /is-current/.test(chip.cls)),
    {currentChips});
const accentOnly = await page.evaluate(() => {
    const button = document.querySelector('.op-antswitch-btn.is-current');
    if (!button) return null;
    const style = getComputedStyle(button);
    return {outline: style.outline, outlineColor: style.outlineColor, background: style.backgroundColor};
});
console.log('7a 样式', JSON.stringify(accentOnly));
verdict('7a-2 选中态靠强调色描边，不靠红色背景',
    !!accentOnly && Number(accentOnly.outline.split(' ')[0].replace('px', '')) >= 1
    && !/rgb\(2[0-9]{2},\s*[0-9]{1,2},\s*[0-9]{1,2}\)/.test(accentOnly.background), accentOnly);

/* ---------- 6b. 表外频率 ---------- */
section('6b 表外频率时天线字段');
await sendFreq(27500);
await page.waitForTimeout(4000);
view = await probe();
const oobCell = antCellOf(view);
console.log('6b 天线字段', JSON.stringify({cell: oobCell, band: view.cells[0]}));
verdict('6b-1 表外频率时「天线」为 -- 且 title 说明原因',
    !!oobCell && oobCell.value === '--' && /当前频率不在已知波段内/.test(oobCell.title), {oobCell});

/* ---------- 6c. 当前波段没有覆盖天线 ---------- */
section('6c 当前波段无覆盖天线');
await sendFreq(14020);
await page.waitForTimeout(3500);
const select6 = await command('matrix-1', {command: 'select', port: 'in1', outlet: 'out2'}, 'S1');
console.log('select 6m', select6.status);
await page.waitForTimeout(4000);
view = await probe();
const mismatchCell = antCellOf(view);
console.log('6c 天线字段', JSON.stringify(mismatchCell));
verdict('6c-1 当前波段没有覆盖天线时「天线」为 -- 且 title 说明原因',
    !!mismatchCell && mismatchCell.value === '--' && /该频段没有本席位可达的天线/.test(mismatchCell.title),
    {mismatchCell});
await command('matrix-1', {command: 'select', port: 'in1', outlet: 'out1'}, 'S1');
await page.waitForTimeout(2500);

/* ---------- 7b. band-mismatch ---------- */
section('7b band-mismatch 的提示');
commandLog.length = 0;
await page.click('[data-op-ant-route="ant-6"]');
await page.waitForTimeout(3000);
view = await probe();
console.log('7b 反馈', JSON.stringify({note: view.note, cls: view.noteClass, commandLog}));
const mismatch = commandLog.find(item => item.status >= 400);
verdict('7b-1 服务端按 band-mismatch 拒绝', !!mismatch && mismatch.body && mismatch.body.error === 'band-mismatch',
    {status: mismatch && mismatch.status, error: mismatch && mismatch.body && mismatch.body.error});
verdict('7b-2 界面写黄色「该波段没有可用天线，未下发」',
    /该波段没有可用天线，未下发/.test(view.note) && !/(^|\s)bad(\s|$)/.test(view.noteClass),
    {note: view.note, cls: view.noteClass});
verdict('7b-3 界面不再写「指令发送失败」', !/指令发送失败/.test(view.note), {note: view.note});

/* ---------- 3a. 提示 30 秒过期 ---------- */
section('3a 提示 30 秒过期');
const noticeAt = Date.now();
const timeline = [];
let transition = null;
for (let i = 0; i < 45; i += 1) {
    await page.waitForTimeout(1000);
    const now = await probe();
    const bad = /(^|\s)bad(\s|$)/.test(now.noteClass);
    timeline.push({t: Date.now() - noticeAt, note: now.note.slice(0, 24), cls: now.noteClass, bad});
    if (!bad) { transition = {t: Date.now() - noticeAt, note: now.note, cls: now.noteClass}; break; }
}
console.log('3a 时间线', JSON.stringify(timeline.slice(-6)), 'transition', JSON.stringify(transition));
verdict('3a-1 旧的红色失败提示在 30 秒左右自动撤掉',
    !!transition && transition.t >= 28000 && transition.t <= 40000, {transition});

console.log('console errors', JSON.stringify(errors.slice(0, 5)));
fs.writeFileSync(EVIDENCE + '/cand5-ui2.json', JSON.stringify({results, timeline, errors}, null, 2));
await page.screenshot({path: EVIDENCE + '/cand5-op.png'});
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
