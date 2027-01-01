// 发一条 N1MM+ RadioInfo UDP 报文（12060），把假电台调到指定频率。
import dgram from 'node:dgram';

/** kHz → 报文里的频率写法：≥100 MHz 用 Hz，其余直接写 kHz（与 toKhz 的三种单位兼容）。 */
export function freqField(khz) {
    const n = Number(khz);
    if (!Number.isFinite(n) || n <= 0) return '0';
    return n >= 100000 ? String(Math.round(n * 1000)) : String(Math.round(n));
}

export function radioInfoXml({freqKhz, mode = 'CW', opCall = 'BG7TV', radioNr = '1',
    station = 'PC-A', radioName = 'IC-7610', transmitting = false}) {
    return '<?xml version="1.0" encoding="utf-8"?>' +
        '<RadioInfo>' +
        `<StationName>${station}</StationName>` +
        `<ComputerName>${station}</ComputerName>` +
        `<RadioNr>${radioNr}</RadioNr>` +
        `<RadioName>${radioName}</RadioName>` +
        `<Freq>${freqField(freqKhz)}</Freq>` +
        `<Mode>${mode}</Mode>` +
        `<OpCall>${opCall}</OpCall>` +
        `<IsTransmitting>${transmitting ? 'True' : 'False'}</IsTransmitting>` +
        '<IsSplit>False</IsSplit>' +
        '</RadioInfo>';
}

export function sendFreq(freqKhz, options = {}) {
    const xml = radioInfoXml(Object.assign({}, options, {freqKhz}));
    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket('udp4');
        socket.send(Buffer.from(xml, 'utf8'), 12060, '127.0.0.1', error => {
            socket.close();
            if (error) reject(error); else resolve(xml);
        });
    });
}

const direct = process.argv[1] || '';
if (direct.endsWith('radioinfo.mjs')) {
    const freq = Number(process.argv[2]);
    const mode = process.argv[3] || 'CW';
    const xml = await sendFreq(freq, {mode});
    console.log('sent', xml);
}
