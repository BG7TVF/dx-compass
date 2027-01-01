// 结论栏两态：QSY 表外（已有判定）与频率 0 / 未上报。
import {chromium} from 'playwright-core';
import {sendFreq} from './radioinfo.mjs';
const BASE='http://127.0.0.1:57581';
const login=await fetch(BASE+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'DxE2ePass123'})});
const sid=(login.headers.getSetCookie().find(c=>c.startsWith('dx_sid='))||'').split(';')[0].split('=')[1];
const auth={cookie:'dx_sid='+sid,'content-type':'application/json'};
await fetch(BASE+'/api/devices',{method:'POST',headers:auth,body:JSON.stringify({action:'band-link',seat:'S1',enabled:true,operator:'BG7TV'})});
const browser=await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1680,height:1000}});
await context.addCookies([{name:'dx_sid',value:sid,domain:'127.0.0.1',path:'/'}]);
const page=await context.newPage();
async function openOp(){
  await page.goto(BASE+'/',{waitUntil:'domcontentloaded'});
  await page.waitForSelector('#btnMenu',{timeout:30000});
  await page.click('#btnMenu'); await page.click('#btnOpView');
  await page.waitForSelector('#opStationBody .op-station-read',{timeout:30000});
  await page.waitForTimeout(2800);
}
for (const khz of [14020, 21470, 0, 14020]) {
  await sendFreq(khz);
  await new Promise(r=>setTimeout(r,900));
  await openOp();
  const v=await page.evaluate(()=>({band:(document.querySelector('.op-station-band')||{}).textContent,
    title:(document.querySelector('.op-station-band')||{}).getAttribute('title'),
    note:(document.querySelector('#opStationNote')||{}).textContent}));
  console.log('freq',khz,'| band',String(v.band).trim(),'| title',v.title,'| note',String(v.note).trim());
}
await fetch(BASE+'/api/devices',{method:'POST',headers:auth,body:JSON.stringify({action:'band-link',seat:'S1',enabled:false})});
await browser.close();
