// 假继电器矩阵端点：POST /out 记一条日志并回 200，用来证明天线切换真的下发。
import http from 'node:http';
import fs from 'node:fs';

const LOG = '/tmp/dx-e2e/relay.log';
fs.writeFileSync(LOG, '');
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        fs.appendFileSync(LOG, JSON.stringify({at: new Date().toISOString(),
            method: req.method, url: req.url, body}) + '\n');
        res.writeHead(200, {'content-type': 'application/json'});
        res.end('{"ok":true}');
    });
});
server.listen(18841, '127.0.0.1', () => console.log('relay on 18841'));
