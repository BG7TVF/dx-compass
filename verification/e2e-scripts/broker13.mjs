// 假 WA4MCM 1x4 切换器（TCP 18850）：A? → 回当前口 A<n>；A<n> → 切到 n 并回 A<n>。
import net from 'node:net';
import fs from 'node:fs';

const PORT = Number(process.env.DX_BROKER13_PORT || 18850);
const LOG = '/tmp/dx-e2e/broker13.log';
let current = 1;
fs.writeFileSync(LOG, '');
const log = line => fs.appendFileSync(LOG, line + '\n');

net.createServer(socket => {
    let buffer = '';
    log('CONNECT ' + Date.now());
    socket.on('data', chunk => {
        buffer += chunk.toString('latin1');
        for (;;) {
            const index = buffer.indexOf('\r\n');
            if (index < 0) break;
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            log('RX ' + Date.now() + ' ' + JSON.stringify(line));
            const select = /^A([1-4])$/.exec(line);
            if (select) {
                current = Number(select[1]);
                socket.write('A' + current + '\r\n');
                log('TX ' + Date.now() + ' A' + current + ' select');
                continue;
            }
            if (line === 'A?') {
                socket.write('A' + current + '\r\n');
                log('TX ' + Date.now() + ' A' + current + ' query');
                continue;
            }
            if (line === 'M?') {
                socket.write('MM\r\n');
                log('TX ' + Date.now() + ' MM');
            }
        }
    });
    socket.on('error', () => {});
}).listen(PORT, '127.0.0.1', () => console.log('broker13 wa4mcm on ' + PORT));
process.on('SIGTERM', () => process.exit(0));
