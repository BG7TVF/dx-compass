// 7b7eb6b 界面复验：只有心跳的设备在设备页不再「从未上报」。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const {chromium} = require('playwright-core');

const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57581';
const browser = await chromium.launch({executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox']});
const page = await (await browser.newContext({locale: 'zh-CN', viewport: {width: 1600, height: 1000}})).newPage();

await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
await page.waitForTimeout(1200);
await page.click('#btnAuth');
await page.fill('#authUser', 'admin');
await page.fill('#authPass', 'DxE2ePass123');
await page.click('#authSubmit');
await page.waitForTimeout(1500);
await page.click('#btnMenu');
await page.click('#btnDevView');
await page.waitForSelector('#devNodes [data-node-key="sw-hb"]', {timeout: 30000});
await page.click('#devNodes [data-node-key="sw-hb"]');
await page.waitForSelector('#devFormEl[data-dev-id="sw-hb"]', {timeout: 15000});
await page.waitForTimeout(1500);

const formText = await page.$eval('#devFormEl', el => el.innerText.replace(/\s+/g, ' ').slice(0, 600));
console.log('form text:', formText);
const never = /从未上报|未上报/.test(formText);
const hasTime = /\d{1,2}:\d{2}/.test(formText) || /秒前|分钟前|just now|s ago/.test(formText);
console.log('text 含「从未上报」:', never, '含时间戳/相对时间:', hasTime);
console.log('VERDICT U1', !never && hasTime ? 'PASS' : 'FAIL');

// 卡片上也看一眼
const cardText = await page.$eval('#devNodes [data-node-key="sw-hb"]', el => el.innerText.replace(/\s+/g, ' '));
console.log('card text:', cardText);
console.log('VERDICT U2 卡片不再显示未上报', /从未上报/.test(cardText) ? 'FAIL' : 'PASS');

await page.screenshot({path: '/tmp/dx-e2e/pr14g-ui.png'});
await browser.close();
