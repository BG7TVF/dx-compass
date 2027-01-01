// 电台报了表外频率时，绝不能沿用上一条 QSO 的波段。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
const BASE='http://127.0.0.1:57581';
const login=await fetch(BASE+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'DxE2ePass123'})});
const sid=(login.headers.getSetCookie().find(c=>c.startsWith('dx_sid='))||'').split(';')[0].split('=')[1];
const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1680,height:1000}});
await context.addCookies([{name:'dx_sid',value:sid,domain:'127.0.0.1',path:'/'}]);
const page=await context.newPage();
async function openOp(){
  await page.goto(BASE+'/',{waitUntil:'domcontentloaded'});
  await page.waitForSelector('#btnMenu',{timeout:30000});
  await page.click('#btnMenu'); await page.click('#btnOpView');
  await page.waitForSelector('#opStationBody .op-station-read',{timeout:30000});
  await page.waitForTimeout(3000);
}
for (const khz of [21470, 5300, 14020]) {
  await sendFreq(khz);
  await new Promise(r=>setTimeout(r,900));
  await openOp();
  const view=await page.evaluate(()=>({
    band:(document.querySelector('.op-station-band')||{}).textContent,
    title:(document.querySelector('.op-station-band')||{}).getAttribute('title'),
    note:(document.querySelector('#opStationNote')||{}).textContent
  }));
  console.log('freq',khz,'→ band',String(view.band).trim(),'| title',view.title,'| note',String(view.note).trim());
}
await browser.close();
