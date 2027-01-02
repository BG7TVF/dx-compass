// HTTP 状态源：GET /state 返回一帧读数；进程被杀后即代表「有历史、随后失联」。
import http from 'node:http';

const PORT = Number(process.env.DX_HTTP_PORT || 18835);
const state = {data: {state: 'ok', ports: {in: 'ant1'}, position: 1}};

http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/state')) {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify(state));
        return;
    }
    res.writeHead(404, {'content-type': 'application/json'});
    res.end('{"error":"not-found"}');
}).listen(PORT, '127.0.0.1', () => console.log('http status source on ' + PORT));
