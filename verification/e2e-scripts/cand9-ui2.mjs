// dee1425 收尾：剩余回归（band-mismatch、旧红字、表外 --、席位叫法、预设 ACK、拖动、删除）。
import fs from 'node:fs';
import {execSync, spawn} from 'node:child_process';
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
import {login, api, saveDevice, snapshot, section, delay} from './api.mjs';

const BASE = 'http://127.0.0.1:57581';
const EVIDENCE = '/tmp/dx-e2e/evidence';
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
await login();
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
const probe = () => page.evaluate(() => {
    const note = document.querySelector('#opAntSwitchNote');
    const meta = [...document.querySelectorAll('.op-station-meta-cell')]
        .find(cell => (cell.querySelector('span') || {}).textContent === '天线');
    const b = meta ? meta.querySelector('b') : null;
    return {
        antNote: note ? note.textContent.replace(/\s+/g, ' ').trim() : '',
        antCls: note ? note.className : '',
        antField: b ? {value: b.textContent, title: b.getAttribute('title') || ''} : null,
        chips: [...document.querySelectorAll('[data-op-ant-route]')].map(item => item.dataset.opAntRoute)
    };
});

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForSelector('#btnMenu', {timeout: 30000});
await page.waitForTimeout(1800);
await sendFreq(14020);
await page.click('#btnMenu');
await page.click('#btnOpView');
await page.waitForSelector('#opAntSwitchNote', {state: 'attached', timeout: 30000});
await page.waitForTimeout(3500);
let view = await probe();
console.log('席位 1 天线', JSON.stringify(view.chips));

section('band-mismatch');
if (view.chips.includes('ant-6')) {
    await page.click('[data-op-ant-route="ant-6"]');
    await page.waitForTimeout(3000);
    view = await probe();
}
verdict('A band-mismatch 走黄色提示、不写失败',
    /该波段没有可用天线，未下发/.test(view.antNote) && /op-antswitch-pending/.test(view.antCls)
    && !/指令发送失败/.test(view.antNote), {note: view.antNote, cls: view.antCls});

section('旧红字撤销');
try { execSync('pkill -9 -x -f "node relay.mjs"'); } catch (error) { /* 已停 */ }
await page.waitForTimeout(900);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(2600);
const red = await probe();
verdict('B 继电器停掉后出现红色失败提示', /指令发送失败/.test(red.antNote)
    && /(^|\s)bad(\s|$)/.test(red.antCls), {note: red.antNote});
const child = spawn('node', ['relay.mjs'], {cwd: '/tmp/dx-e2e/scripts', detached: true, stdio: 'ignore'});
child.unref();
await page.waitForTimeout(2600);
await page.click('[data-op-ant-route="ant-20"]');
await page.waitForTimeout(4000);
const ok = await probe();
verdict('C 成功切换后旧红字不再残留', !/(^|\s)bad(\s|$)/.test(ok.antCls) && !/失败/.test(ok.antNote),
    {note: ok.antNote, cls: ok.antCls});

section('表外 --');
await sendFreq(27500);
await page.waitForTimeout(4000);
const oob = await probe();
verdict('D 表外频率「天线」为 -- 且给原因',
    !!oob.antField && oob.antField.value === '--' && /当前频率不在已知波段内/.test(oob.antField.title),
    {field: oob.antField});
await sendFreq(14020);
await page.waitForTimeout(2000);

section('席位叫法 / 预设 ACK / 拖动 / 删除');
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="radio-d6"]', {timeout: 30000});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="radio-d6"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(1500);
const labels = await page.evaluate(() => [...document.querySelectorAll('#devFormEl label')]
    .map(el => el.textContent.replace(/\s+/g, ' ').trim()));
verdict('E 设备面板叫「所属席位」、不写「已配置席位」',
    labels.some(text => /^所属席位/.test(text)) && !labels.some(text => /已配置席位/.test(text)),
    {labels: labels.slice(0, 10)});

await page.click('#devNew');
await page.waitForSelector('#devTypeMenu [data-new-type="switch"]', {state: 'visible', timeout: 10000});
await page.click('#devTypeMenu [data-new-type="switch"]');
await page.waitForSelector('#devFormEl', {timeout: 15000});
await page.selectOption('#devFormEl [name="access_method"]', 'custom');
await page.waitForTimeout(500);
await page.selectOption('#devFormEl [name="custom_protocol"]', 'mqtt');
await page.waitForTimeout(500);
await page.selectOption('#devFormEl [name="custom_preset"]', 'dx-json-switch');
await page.waitForTimeout(800);
const ackBox = await page.evaluate(() => {
    const box = document.querySelector('#devFormEl [name="custom_ack"]');
    return box ? box.checked : null;
});
verdict('F 预设默认勾选 ACK', ackBox === true, {checked: ackBox});
await page.click('#devInspectorClose');
await page.waitForTimeout(500);
await page.evaluate(() => {
    for (const id of ['matrix-drag', 'ant-drag']) {
        const node = document.querySelector('#devNodes [data-node-key="' + id + '"]');
        if (node) node.scrollIntoView({block: 'center', inline: 'center'});
    }
});
await page.waitForTimeout(600);
const rects = await page.evaluate(() => {
    const pick = (device, port) => {
        const el = document.querySelector('#devNodes .dev-rf-port[data-rf-device="' + device + '"][data-rf-port="' + port + '"]');
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
    };
    return {from: pick('matrix-drag', 'out1'), to: pick('ant-drag', 'in')};
});
let dragged = false;
if (rects.from && rects.to) {
    await page.mouse.move(rects.from.x, rects.from.y);
    await page.mouse.down();
    await page.mouse.move(rects.to.x, rects.to.y, {steps: 14});
    await page.waitForTimeout(120);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    dragged = true;
}
const links = ((await snapshot()).body.rf || {}).links || [];
verdict('G 端口拖拽建线', dragged && links.some(link =>
    [link.a_device, link.b_device].includes('matrix-drag') && [link.a_device, link.b_device].includes('ant-drag')), {});
await page.evaluate(() => {
    const node = document.querySelector('#devNodes [data-node-key="ant-del"]');
    if (node) node.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0}));
    if (node) node.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, button: 0}));
});
await page.waitForTimeout(900);
await page.click('#devDelete');
await page.waitForTimeout(500);
await page.click('#modalOk');
await page.waitForTimeout(1500);
verdict('H 删除设备（确认框→消失）',
    !((await snapshot()).body.devices || []).some(item => item.id === 'ant-del'), {});
const ant70 = await saveDevice({id: 'ant-dee-70', name: 'dee 70cm', type: 'antenna', bands: '70cm,2m'});
const bad70 = await saveDevice({id: 'ant-dee-bad', name: 'bad', type: 'antenna', bands: '70 centimeters'});
verdict('I 70cm 保存成功、非法写法仍拒', ant70.status === 201 && bad70.status === 400
    && bad70.body.error === 'invalid-band', {ok: ant70.status, bad: bad70.body.error});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-dee-70'}});
await api('/api/devices', {method: 'POST', body: {action: 'delete', id: 'ant-dee-bad'}});

await page.screenshot({path: EVIDENCE + '/cand9-devices.png'});
fs.writeFileSync(EVIDENCE + '/cand9-ui2.json', JSON.stringify({results, labels}, null, 2));
await browser.close();
console.log('\nSUMMARY', JSON.stringify({total: results.length,
    pass: results.filter(item => item.ok).length, fail: results.filter(item => !item.ok).length}));
console.log('FAILED', results.filter(item => !item.ok).map(item => item.name).join(' | ') || 'none');
