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
const fs = require('fs');
const path = require('path');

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
    '/api/devices'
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

function sendStatic(req, res, meta) {
    const [name, type, base] = meta;
    const dir = base ? BASES[base] : ROOT;
    fs.readFile(path.join(dir, name), (err, buf) => {
        if (err) {
            log(req, 500);
            sendJson(res, 500, {error: 'cannot read ' + name});
            return;
        }
        res.writeHead(200, {
            'content-type': type,
            'cache-control': 'no-cache',
            'content-length': buf.length
        });
        log(req, 200);
        res.end(req.method === 'HEAD' ? undefined : buf);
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
        sendStatic(req, res, meta);
        return;
    }

    log(req, 404);
    sendJson(res, 404, {error: 'not found'});
});

if (require.main === module) {
    server.listen(PORT, () => {
        console.log('DX-Compass wall display: http://0.0.0.0:' + PORT +
            '  (read-only, upstream ' + UPSTREAM.origin + ')');
    });
}

module.exports = {server, READ_API, STATIC};
