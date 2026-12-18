'use strict';

/**
 * DX-Compass - read-only wall display server.
 *
 * Serves public/bigscreen/ on port 5859 (BIGSCREEN_PORT) and proxies a short
 * whitelist of GET requests to the running Node-RED dashboard
 * (BIGSCREEN_UPSTREAM, default http://127.0.0.1:5758).
 *
 * The wall screen is a viewer, never a console:
 *   - only GET/HEAD are accepted, every other method is answered 405;
 *   - only the seven read endpoints below are proxied, everything else 404s
 *     here instead of reaching Node-RED;
 *   - only explicitly whitelisted static files are served, so no path can
 *     escape their configured roots;
 *   - /wall-build.json exposes only a fingerprint of the served asset files,
 *     so a long-running wall tab can reload itself after a deploy;
 *   - nothing writes to the database, the flow or the global context. The
 *     device snapshot is read-only from the wall side: it never issues a
 *     rotator or switch command, it only mirrors what the main dashboard
 *     already keeps in the devices table.
 *
 * Start it next to Node-RED:
 *     node bigscreen/server.js
 */

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.BIGSCREEN_PORT || 5859);
const UPSTREAM = new URL(process.env.BIGSCREEN_UPSTREAM || 'http://127.0.0.1:5758');
const ROOT = path.join(__dirname, '..', 'public', 'bigscreen');
const UPSTREAM_TIMEOUT = 30 * 1000;

/* Read-only endpoints the wall screen is allowed to see. Anything else --
 * settings saves, spot clearing, monitoring toggles, resets -- is refused. */
const READ_API = new Set([
    '/api/prop',
    '/api/spots',
    '/api/qsos',
    '/api/qsos/count',
    '/api/station/state',
    '/api/settings',
    '/api/callsigns',
    /* 呼号校验：流水表左侧那条色 bar 现在表达的是「这个呼号查过没有、查得对不对」，
     * 而不是席位颜色。上游 5758 的 /api/callsign/check 是 GET，语义与 OP 视图用的
     * 完全同一个接口，大屏只是把可见行里的呼号送去查一遍。 */
    '/api/callsign/check',
    '/api/devices'
]);

/* 实时通道白名单。这面墙原先只能靠 GET 轮询，一条刚打通的 QSO 要等上半分钟才上墙；
 * 上游 5758 的 /ws 本来就在推 qso/qsoDelete/radio/score/frequencyClaims/settings/
 * devices/spot，大屏拿不到它只是因为以前没有转发 upgrade。这里只放行下面这几个
 * 路径的 upgrade，其余一律断开。墙这一侧仍然是只读的：大屏只订阅、只收，
 * 不会经由这条通道向上游发任何业务帧（subscribeWS 的 send 在本页没有调用点），
 * 双向管道只是为了让 WebSocket 自己的 ping/pong 与 close 握手能正常走完。 */
const WS_PATHS = new Set([
    '/ws'
]);

/* Static whitelist: name -> [file, content type, base]. "data" points at the
 * shared land/border outlines the propagation page also draws from, "leaflet"
 * at the vendored Leaflet build and "globe" at the vendored globe.gl bundle +
 * earth texture (served locally so the wall never depends on an external CDN).
 * No directory walking anywhere. */
const JS = 'application/javascript; charset=utf-8';
const STATIC = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/bigscreen.css': ['bigscreen.css', 'text/css; charset=utf-8'],
    '/css/brand-mark.css': ['css/brand-mark.css', 'text/css; charset=utf-8', 'public'],
    '/main.mjs': ['main.mjs', JS],
    '/wall-page.mjs': ['wall-page.mjs', JS],
    '/wall-globe.mjs': ['wall-globe.mjs', JS],
    '/wall-cards.mjs': ['wall-cards.mjs', JS],
    '/wall-rig.mjs': ['wall-rig.mjs', JS],
    '/wall-charts.mjs': ['wall-charts.mjs', JS],
    '/wall-i18n.mjs': ['wall-i18n.mjs', JS],
    /* Brand assets used by the wall header and the browser tab. */
    '/brand/dx-compass-mark.svg': ['brand/dx-compass-mark.svg', 'image/svg+xml; charset=utf-8', 'public'],
    '/brand/dx-compass-favicon.svg': ['brand/dx-compass-favicon.svg', 'image/svg+xml; charset=utf-8', 'public'],
    '/brand/favicon-32.png': ['brand/favicon-32.png', 'image/png', 'public'],
    '/brand/dx-compass-icon-256.png': ['brand/dx-compass-icon-256.png', 'image/png', 'public'],
    '/js/i18n.js': ['js/i18n.js', JS, 'public'],
    '/shared/core/clock.mjs': ['core/clock.mjs', JS, 'shared'],
    '/shared/core/events.mjs': ['core/events.mjs', JS, 'shared'],
    '/shared/core/transport.mjs': ['core/transport.mjs', JS, 'shared'],
    '/shared/data/settings.mjs': ['data/settings.mjs', JS, 'shared'],
    '/shared/data/propagation.mjs': ['data/propagation.mjs', JS, 'shared'],
    '/shared/data/spots.mjs': ['data/spots.mjs', JS, 'shared'],
    '/shared/data/qsos.mjs': ['data/qsos.mjs', JS, 'shared'],
    '/shared/data/station.mjs': ['data/station.mjs', JS, 'shared'],
    '/shared/data/devices.mjs': ['data/devices.mjs', JS, 'shared'],
    '/shared/data/callsigns.mjs': ['data/callsigns.mjs', JS, 'shared'],
    '/shared/geo/coordinates.mjs': ['geo/coordinates.mjs', JS, 'shared'],
    '/shared/geo/great-circle.mjs': ['geo/great-circle.mjs', JS, 'shared'],
    '/shared/geo/maidenhead.mjs': ['geo/maidenhead.mjs', JS, 'shared'],
    '/shared/map/leaflet.mjs': ['map/leaflet.mjs', JS, 'shared'],
    '/shared/map/base-map.mjs': ['map/base-map.mjs', JS, 'shared'],
    '/shared/map/layers.mjs': ['map/layers.mjs', JS, 'shared'],
    '/shared/map/borders.mjs': ['map/borders.mjs', JS, 'shared'],
    '/shared/map/surface.mjs': ['map/surface.mjs', JS, 'shared'],
    '/shared/map/markers.mjs': ['map/markers.mjs', JS, 'shared'],
    '/shared/map/terminator.mjs': ['map/terminator.mjs', JS, 'shared'],
    /* 标记的 TTL / 淡出/剪章节拍（marker-life）与淡出登记器（marker-fade）：
     * 大屏地图要靠它们让 qsoTtl、ttl[模式]、fadeSec、pruneSec 真正生效。
     * marker-life 会副作用导入 settings/schema.js 取 ttl 的默认值，所以这个
     * 只读的默认值模块也必须一起放行，否则整张大屏地图的脚本都会 404 挂掉。 */
    '/shared/map/marker-life.mjs': ['map/marker-life.mjs', JS, 'shared'],
    '/shared/map/marker-fade.mjs': ['map/marker-fade.mjs', JS, 'shared'],
    '/shared/settings/schema.js': ['settings/schema.js', JS, 'shared'],
    '/shared/monitoring/poller.mjs': ['monitoring/poller.mjs', JS, 'shared'],
    '/shared/opponents/opponents.mjs': ['opponents/opponents.mjs', JS, 'shared'],
    '/shared/opponents/opponents.css': ['opponents/opponents.css', 'text/css; charset=utf-8', 'shared'],
    '/shared/propagation/forecast-view.mjs': ['propagation/forecast-view.mjs', JS, 'shared'],
    '/shared/map/data/land.js': ['map/data/land.js', JS, 'shared'],
    '/vendor/leaflet/leaflet.css': ['leaflet.css', 'text/css; charset=utf-8', 'leaflet'],
    '/vendor/leaflet/leaflet.js': ['leaflet.js', 'application/javascript; charset=utf-8', 'leaflet'],
    '/vendor/leaflet/images/layers.png': ['layers.png', 'image/png', 'leaflet-img'],
    '/vendor/leaflet/images/layers-2x.png': ['layers-2x.png', 'image/png', 'leaflet-img'],
    '/vendor/leaflet/images/marker-icon.png': ['marker-icon.png', 'image/png', 'leaflet-img'],
    '/vendor/leaflet/images/marker-icon-2x.png': ['marker-icon-2x.png', 'image/png', 'leaflet-img'],
    '/vendor/leaflet/images/marker-shadow.png': ['marker-shadow.png', 'image/png', 'leaflet-img'],
    /* 3D 地球：globe.gl 的 UMD 包（自带 three.js + three-globe）与 NASA Blue
     * Marble 贴图，全部本地 vendor，大屏不联网也能开球。 */
    '/vendor/globe/globe.gl.min.js': ['globe.gl.min.js', 'application/javascript; charset=utf-8', 'globe'],
    '/vendor/globe/earth-blue-marble.jpg': ['earth-blue-marble.jpg', 'image/jpeg', 'globe']
};

const BASES = {
    leaflet: path.join(ROOT, '..', 'vendor', 'leaflet'),
    'leaflet-img': path.join(ROOT, '..', 'vendor', 'leaflet', 'images'),
    globe: path.join(ROOT, '..', 'vendor', 'globe'),
    shared: path.join(ROOT, '..', 'shared'),
    public: path.join(ROOT, '..')
};

/* The wall runs unattended for days, so a browser that keeps its tab open can
 * still be executing yesterday's modules. /wall-build.json fingerprints the
 * files a wall page actually loads (size + mtime, five second cache); the page
 * compares it on a timer and reloads once it changes. No file contents are
 * read and nothing is written. */
const BUILD_DIRS = [ROOT, BASES.shared, path.join(BASES.public, 'brand')];
const BUILD_FILES = [path.join(BASES.public, 'js', 'i18n.js')];
const BUILD_TTL = 5 * 1000;
let buildCache = {id: '', at: 0};

function collectFiles(dir, out) {
    let entries;
    try {
        entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch (error) {
        return out;
    }
    entries.forEach(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collectFiles(full, out);
        else if (entry.isFile()) out.push(full);
    });
    return out;
}

function wallBuildId(now) {
    if (buildCache.id && now - buildCache.at < BUILD_TTL) return buildCache.id;
    const files = BUILD_FILES.slice();
    BUILD_DIRS.forEach(dir => collectFiles(dir, files));
    const hash = crypto.createHash('sha1');
    files.sort().forEach(file => {
        const relative = path.relative(BASES.public, file);
        try {
            const stat = fs.statSync(file);
            hash.update(relative + ':' + stat.size + ':' + Math.round(stat.mtimeMs) + '\n');
        } catch (error) {
            /* A file disappearing still needs to change the fingerprint. */
            hash.update(relative + ':missing\n');
        }
    });
    buildCache = {id: hash.digest('hex').slice(0, 16), at: now};
    return buildCache.id;
}

function log(req, status) {
    const t = new Date().toISOString().slice(11, 19);
    console.log(t + ' ' + status + ' ' + req.method + ' ' + req.url);
}

function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
    });
    res.end(text);
}

/* ---------- 静态资源：gzip/br + 缓存 ----------
 * 大屏首屏要等 i18n.js（约 670KB）与 globe.gl（约 1MB），慢链路下未压缩
 * 会空白几十秒。这里按 Accept-Encoding 协商 br/gzip，并缓存压缩结果；
 * 带版本号的 vendor 资源长缓存，页面模块用 ETag 重新验证，部署后不会卡在旧文件。 */
const COMPRESSIBLE = /^(?:text\/|application\/(?:javascript|json|xml)|image\/svg\+xml)/;
const BR_QUALITY = 5;
const compressedCache = new Map();
const COMPRESSED_CACHE_LIMIT = 48;

function cacheControlFor(pathname) {
    if (pathname.startsWith('/vendor/globe/')) return 'public, max-age=604800, immutable';
    if (pathname.startsWith('/vendor/')) return 'public, max-age=86400';
    if (pathname === '/' || pathname.endsWith('.html')) return 'no-cache';
    return 'public, max-age=0, must-revalidate';
}

function pickEncoding(req, type, size) {
    if (size < 1024 || !COMPRESSIBLE.test(type)) return null;
    const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (/(?:^|,)\s*br\s*(?:;|,|$)/.test(accept)) return 'br';
    if (/(?:^|,)\s*gzip\s*(?:;|,|$)/.test(accept)) return 'gzip';
    return null;
}

function compressBody(key, buf, encoding) {
    const cacheKey = key + ':' + encoding;
    const hit = compressedCache.get(cacheKey);
    if (hit) return hit;
    const body = encoding === 'br'
        ? zlib.brotliCompressSync(buf, {
            params: {[zlib.constants.BROTLI_PARAM_QUALITY]: BR_QUALITY}
        })
        : zlib.gzipSync(buf, {level: 6});
    compressedCache.set(cacheKey, body);
    if (compressedCache.size > COMPRESSED_CACHE_LIMIT) {
        const oldest = compressedCache.keys().next().value;
        compressedCache.delete(oldest);
    }
    return body;
}

function sendStatic(req, res, meta, pathname) {
    const [name, type, base] = meta;
    const dir = base ? BASES[base] : ROOT;
    const file = path.join(dir, name);
    fs.stat(file, (statError, stat) => {
        if (statError || !stat.isFile()) {
            log(req, 500);
            sendJson(res, 500, {error: 'cannot read ' + name});
            return;
        }
        const etag = '"' + stat.size.toString(16) + '-' + Math.round(stat.mtimeMs).toString(16) + '"';
        const cacheControl = cacheControlFor(pathname);
        const baseHeaders = {
            'cache-control': cacheControl,
            etag,
            'last-modified': stat.mtime.toUTCString(),
            vary: 'accept-encoding'
        };
        if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, baseHeaders);
            log(req, 304);
            res.end();
            return;
        }
        fs.readFile(file, (err, buf) => {
            if (err) {
                log(req, 500);
                sendJson(res, 500, {error: 'cannot read ' + name});
                return;
            }
            const encoding = pickEncoding(req, type, buf.length);
            const body = encoding ? compressBody(file + ':' + stat.size + ':' + stat.mtimeMs, buf, encoding) : buf;
            const headers = Object.assign({}, baseHeaders, {
                'content-type': type,
                'content-length': body.length
            });
            if (encoding) headers['content-encoding'] = encoding;
            res.writeHead(200, headers);
            log(req, 200);
            res.end(req.method === 'HEAD' ? undefined : body);
        });
    });
}

/* Forward the query string untouched: /api/spots?limit=300 keeps working. */
function proxy(req, res, url) {
    const target = new URL(url.pathname + url.search, UPSTREAM);
    const up = http.request(target, {
        method: 'GET',
        headers: {accept: 'application/json'},
        timeout: UPSTREAM_TIMEOUT
    }, r => {
        res.writeHead(r.statusCode || 502, {
            'content-type': r.headers['content-type'] || 'application/json; charset=utf-8',
            'cache-control': 'no-store'
        });
        log(req, r.statusCode || 502);
        if (req.method === 'HEAD') {
            r.resume();
            res.end();
        } else {
            r.pipe(res);
        }
    });
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, {error: 'upstream unavailable'});
        else res.destroy();
    });
    up.end();
}

/* ---------- 实时通道：把 /ws 的 upgrade 原样接到上游 ----------
 * Node 已经把请求头解析完了，这里不能再交给 http.request（它不会替我们完成
 * WebSocket 握手），所以走「原始字节隧道」：按 req.rawHeaders 重发握手请求，
 * 只把 Host 换成上游的地址，其余头（Upgrade / Connection / Sec-WebSocket-Key /
 * Version / Protocol）逐字保留，握手响应和之后的每一帧都在两个 socket 之间直
 * 通。这样上游那套 ws 库看到的就是一个正常的客户端，大屏不需要在这里再实现
 * 一次 WebSocket 协议。 */
function wsUpgrade(req, socket, head) {
    let pathname = req.url;
    const mark = pathname.indexOf('?');
    if (mark >= 0) pathname = pathname.slice(0, mark);
    if (!WS_PATHS.has(pathname)) {
        log(req, 404);
        socket.end('HTTP/1.1 404 Not Found\r\n' +
            'Connection: close\r\n\r\n');
        return;
    }

    const secure = UPSTREAM.protocol === 'https:';
    const port = Number(UPSTREAM.port) || (secure ? 443 : 80);
    const upstream = secure
        ? tls.connect({host: UPSTREAM.hostname, port, servername: UPSTREAM.hostname})
        : net.connect({host: UPSTREAM.hostname, port});
    socket.setNoDelay(true);
    upstream.setNoDelay(true);

    const lines = ['GET ' + req.url + ' HTTP/1.1'];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        if (/^host$/i.test(name)) continue;
        lines.push(name + ': ' + req.rawHeaders[i + 1]);
    }
    lines.push('Host: ' + UPSTREAM.host);
    const handshake = lines.join('\r\n') + '\r\n\r\n';

    let settled = false;
    const fail = () => {
        if (settled) return;
        settled = true;
        upstream.destroy();
        socket.destroy();
    };
    const open = () => {
        if (settled) return;
        settled = true;
        log(req, 101);
        upstream.write(handshake);
        /* head 是 Node 在解析完请求头之后已经收到、但还没交给任何人的那一段字节，
         * 握手请求之后它可能已经带着客户端的第一帧，必须原样补发。 */
        if (head && head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
    };
    upstream.once(secure ? 'secureConnect' : 'connect', open);
    upstream.on('error', fail);
    upstream.on('close', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
}

const server = http.createServer((req, res) => {
    let url;
    try {
        url = new URL(req.url, 'http://127.0.0.1');
    } catch (e) {
        sendJson(res, 400, {error: 'bad request'});
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {allow: 'GET, HEAD', 'content-type': 'text/plain'});
        log(req, 405);
        res.end('read-only wall display');
        return;
    }

    /* /api/history/<table> 是只读黑匣子查询，表名由上游按 QUERYABLE 白名单校验，
     * 这里只放行 GET/HEAD（上面已拒绝其它方法），允许前缀匹配以带 ?limit 等查询串。 */
    if (READ_API.has(url.pathname) || url.pathname.startsWith('/api/history/')) {
        proxy(req, res, url);
        return;
    }

    if (url.pathname === '/wall-build.json') {
        log(req, 200);
        sendJson(res, 200, {build: wallBuildId(Date.now())});
        return;
    }

    const meta = STATIC[url.pathname];
    if (meta) {
        sendStatic(req, res, meta, url.pathname);
        return;
    }

    log(req, 404);
    sendJson(res, 404, {error: 'not found'});
});

/* 挂了 upgrade 监听之后，Node 才不会再按默认行为把 'upgrade' 请求直接断连，
 * 而是交给隧道。必须在 listen 之前挂上。 */
server.on('upgrade', wsUpgrade);

if (require.main === module) {
    server.listen(PORT, () => {
        console.log('DX-Compass wall display: http://0.0.0.0:' + PORT +
            '  (read-only, upstream ' + UPSTREAM.origin + ')');
    });
}

module.exports = {server, READ_API, STATIC, WS_PATHS, wsUpgrade};
