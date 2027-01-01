// 4xx 场景：本地 HTTP 桩，任何 POST 都返回 400，用来验证自定义链路 4xx 也写 last_error。
import http from 'node:http';

const PORT = Number(process.env.DX_HTTP_PORT || 18888);
http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        console.log('HTTP-STUB ' + req.method + ' ' + req.url + ' ' + body.slice(0, 120));
        res.writeHead(400, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: false, error: 'bad-request', detail: 'stub rejects'}));
    });
}).listen(PORT, '127.0.0.1', () => console.log('http stub listening ' + PORT));
