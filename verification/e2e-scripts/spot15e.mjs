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
const dump=()=>page.evaluate(()=>[...document.querySelectorAll('#opMap path')].map(p=>({s:p.getAttribute('stroke'),f:p.getAttribute('fill'),w:p.getAttribute('stroke-width'),o:p.getAttribute('fill-opacity'),d:(p.getAttribute('d')||'').slice(0,24)})));
for (const khz of [14020,50150,21470]) {
  await sendFreq(khz); await new Promise(r=>setTimeout(r,800));
  await openOp();
  const band=await page.evaluate(()=>(document.querySelector('.op-station-band')||{}).textContent);
  const paths=(await dump()).filter(p=>p.s==="#8fe3ff" && p.w==="1.4").map(p=>p.d);
  const api=await page.evaluate(async()=>{const r=await fetch('/api/spots?call=BG7TVF&limit=300',{credentials:'same-origin'});const j=await r.json();return {status:r.status,n:Array.isArray(j)?j.length:j};});
  console.log('freq',khz,'band',String(band).trim(),'paths',paths.length, JSON.stringify(paths));
  console.log('   api', JSON.stringify(api));
}
await browser.close();
