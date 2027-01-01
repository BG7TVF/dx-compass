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
  await page.waitForTimeout(2500);
}
const count=()=>page.evaluate(()=>{
  const all=[...document.querySelectorAll('.op-map-dot')];
  const opMap=document.querySelector('#opMap');
  return {dots: all.length, inOpMap: opMap ? opMap.querySelectorAll('.op-map-dot').length : -1,
    spotPaths: document.querySelectorAll('#opMap path[stroke-dasharray="1 5"]').length};
});
for (const khz of [14020,50150,21470,0]) {
  await sendFreq(khz); await new Promise(r=>setTimeout(r,800));
  await openOp();
  const band=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
  console.log('freq',khz,'band',String(band).trim(),await JSON.stringify(await count()));
}
// 不刷新只 QSY
await sendFreq(50150); await page.waitForTimeout(3000);
const before=await count();
await sendFreq(21470); await page.waitForTimeout(3500);
const after=await count();
const band2=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
console.log('QSY 不刷新：6m',JSON.stringify(before),'→ 21470',JSON.stringify(after),'band',String(band2).trim());
await browser.close();
