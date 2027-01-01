// 不刷新页面，只换频率：OP 地图上的 spot 点会不会跟着波段过滤走。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
const BASE='http://127.0.0.1:57581';
const login=await fetch(BASE+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'DxE2ePass123'})});
const sid=(login.headers.getSetCookie().find(c=>c.startsWith('dx_sid='))||'').split(';')[0].split('=')[1];
const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1680,height:1000}});
await context.addCookies([{name:'dx_sid',value:sid,domain:'127.0.0.1',path:'/'}]);
const page=await context.newPage();
await sendFreq(50150);
await new Promise(r=>setTimeout(r,800));
await page.goto(BASE+'/',{waitUntil:'domcontentloaded'});
await page.waitForSelector('#btnMenu',{timeout:30000});
await page.click('#btnMenu'); await page.click('#btnOpView');
await page.waitForSelector('#opStationBody .op-station-read',{timeout:30000});
await page.waitForTimeout(3000);
const spotX=()=>page.evaluate(()=>[...document.querySelectorAll('#opMap path')]
  .filter(p=>p.getAttribute('stroke')==='#8fe3ff' && p.getAttribute('stroke-width')==='1.4')
  .map(p=>(p.getAttribute('d')||'').slice(0,10)));
console.log('6m 下 spot 点', JSON.stringify(await spotX()));
await sendFreq(21470);
await page.waitForTimeout(12000);
const band=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
console.log('QSY 到 21470 后 band', String(band).trim(), 'spot 点', JSON.stringify(await spotX()));
await sendFreq(14020);
await page.waitForTimeout(12000);
const band2=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
console.log('QSY 到 14020 后 band', String(band2).trim(), 'spot 点', JSON.stringify(await spotX()));
await browser.close();
