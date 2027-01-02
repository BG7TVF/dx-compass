import dgram from 'node:dgram';
import fs from 'node:fs';
const APPLOG='/tmp/dx-e2e/app.out', LOG='/tmp/dx-e2e/broker14.log';
const lines=f=>fs.existsSync(f)?fs.readFileSync(f,'utf8').split('\n'):[];
const raw=f=>new Promise((res,rej)=>{const s=dgram.createSocket('udp4');
  const xml='<RadioInfo><StationName>PC-A</StationName><ComputerName>PC-A</ComputerName><RadioNr>1</RadioNr><RadioName>IC-7610</RadioName><Freq>'+f+'</Freq><Mode>CW</Mode><OpCall>BG7TV</OpCall><IsTransmitting>False</IsTransmitting><IsSplit>False</IsSplit></RadioInfo>';
  s.send(Buffer.from(xml,'utf8'),12060,'127.0.0.1',e=>{s.close();e?rej(e):res()});});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
for (const seq of [['14020','基线20m'],['430000','raw 430000→70cm'],['144200','raw 144200→2m'],['14420000','raw 14420000→2m'],['14025000','raw 14025000→20m'],['7020000','raw 7020000→40m']]) {
  const c0=lines(APPLOG).length, b0=lines(LOG).length;
  await raw(seq[0]);
  await sleep(2500);
  const bl=lines(APPLOG).slice(c0).map(l=>{const m=l.match(/band-link: (S\d+) (\S+)->(\S+)/);return m?m[2]+'->'+m[3]:null}).filter(Boolean);
  const cmd=lines(LOG).slice(b0).filter(l=>/CMD sw-g/.test(l)).map(l=>l.replace(/^\d+ /,''));
  console.log(seq[0], seq[1], 'bands', JSON.stringify(bl), 'cmd', JSON.stringify(cmd));
}
