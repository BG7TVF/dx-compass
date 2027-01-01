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
const dump=()=>page.evaluate(()=>{
  const host=document.querySelector('#opMap');
  if(!host) return {err:'no #opMap'};
  const paths=[...host.querySelectorAll('path')].map(p=>({stroke:p.getAttribute('stroke'),fill:p.getAttribute('fill'),sw:p.getAttribute('stroke-width'),fo:p.getAttribute('fill-opacity')}));
  const circles=paths.filter(p=>p.sw==='1.4'&&p.fo==='0.55').length;
  return {paths:paths.length, circles, sample:paths.slice(0,4)};
});
for (const khz of [14020,50150,21470]) {
  await sendFreq(khz); await new Promise(r=>setTimeout(r,800));
  await openOp();
  const band=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
  console.log('freq',khz,'band',String(band).trim(),JSON.stringify(await dump()));
}
await browser.close();
