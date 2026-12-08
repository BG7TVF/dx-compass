'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MODULE_PATHS = [
    '/main.mjs',
    '/wall-page.mjs',
    '/wall-globe.mjs',
    '/wall-cards.mjs',
    '/wall-charts.mjs',
    '/wall-rig.mjs',
    '/wall-i18n.mjs',
    '/shared/opponents/opponents.mjs',
    '/js/i18n.js',
    '/shared/core/clock.mjs',
    '/shared/core/events.mjs',
    '/shared/core/transport.mjs',
    '/shared/data/settings.mjs',
    '/shared/data/propagation.mjs',
    '/shared/data/spots.mjs',
    '/shared/data/qsos.mjs',
    '/shared/data/devices.mjs',
    '/shared/data/station.mjs',
    '/shared/data/callsigns.mjs',
    '/shared/geo/coordinates.mjs',
    '/shared/geo/great-circle.mjs',
    '/shared/geo/maidenhead.mjs',
    '/shared/map/leaflet.mjs',
    '/shared/map/base-map.mjs',
    '/shared/map/layers.mjs',
    '/shared/map/borders.mjs',
    '/shared/map/surface.mjs',
    '/shared/map/markers.mjs',
    '/shared/map/terminator.mjs',
    '/shared/map/marker-life.mjs',
    '/shared/map/marker-fade.mjs',
    '/shared/settings/schema.js',
    '/shared/map/data/land.js',
    '/shared/monitoring/poller.mjs',
    '/shared/propagation/forecast-view.mjs'
];

let server, READ_API, STATIC, WS_PATHS;
let port;
/* 实时隧道的上游桩：/ws 的 upgrade 要真的接到一个上游才算数，而上游地址是在
 * require bigscreen/server.js 的那一刻从环境变量定死的。所以这里先把桩起来拿到
 * 随机端口，再改环境变量、再 require —— 否则测试会去打真机的 5758。 */
const stub = {requests: [], server: null};

function listen(target) {
    return new Promise((resolve, reject) => {
        target.once('error', reject);
        target.listen(0, '127.0.0.1', resolve);
    });
}

test.before(async () => {
    stub.server = net.createServer(socket => {
        socket.on('data', chunk => {
            stub.requests.push(chunk.toString('latin1'));
            socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
                'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
                'Sec-WebSocket-Accept: stub\r\n\r\n' + 'pushed-frame');
        });
    });
    await listen(stub.server);
    process.env.BIGSCREEN_UPSTREAM =
        'http://127.0.0.1:' + stub.server.address().port;
    ({server, READ_API, STATIC, WS_PATHS} = require('../bigscreen/server.js'));
    await listen(server);
    port = server.address().port;
});

test.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => stub.server.close(resolve));
});

function request(method, requestPath) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            method,
            path: requestPath,
            headers: {connection: 'close'}
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks)
            }));
        });
        req.on('error', reject);
        req.end();
    });
}

test('wall serves every local browser module with JavaScript MIME', async t => {
    for (const modulePath of MODULE_PATHS) {
        await t.test(modulePath, async () => {
            assert.ok(STATIC[modulePath], `${modulePath} must be individually whitelisted`);
            const response = await request('GET', modulePath);
            assert.equal(response.status, 200);
            assert.match(response.headers['content-type'], /^application\/javascript;\s*charset=utf-8$/);
            assert.ok(response.body.length > 0);
        });
    }
});

test('wall serves brand assets with image MIME', async t => {
    for (const [assetPath, mime] of [
        ['/brand/dx-compass-mark.svg', /^image\/svg\+xml;\s*charset=utf-8$/],
        ['/brand/dx-compass-favicon.svg', /^image\/svg\+xml;\s*charset=utf-8$/],
        ['/brand/favicon-32.png', /^image\/png$/],
        ['/brand/dx-compass-icon-256.png', /^image\/png$/]
    ]) {
        await t.test(assetPath, async () => {
            const response = await request('GET', assetPath);
            assert.equal(response.status, 200);
            assert.match(response.headers['content-type'], mime);
            assert.ok(response.body.length > 0);
        });
    }
});

test('wall serves the shared brand stylesheet', async () => {
    const response = await request('GET', '/css/brand-mark.css');
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /^text\/css; charset=utf-8$/);
    assert.match(response.body.toString(), /--brand-ring/);
});

test('wall serves the vendored 3D globe bundle and earth texture', async t => {
    for (const [assetPath, mime] of [
        ['/vendor/globe/globe.gl.min.js', /^application\/javascript;\s*charset=utf-8$/],
        ['/vendor/globe/earth-blue-marble.jpg', /^image\/jpeg$/]
    ]) {
        await t.test(assetPath, async () => {
            assert.ok(STATIC[assetPath], `${assetPath} must be individually whitelisted`);
            const response = await request('GET', assetPath);
            assert.equal(response.status, 200);
            assert.match(response.headers['content-type'], mime);
            assert.ok(response.body.length > 0);
        });
    }
});

/* Serving a module with HTTP 200 is not the same as the browser being able to
 * link it: one import of a name the file never exports aborts the whole wall
 * script before the globe is ever created, and every card stays blank. Node
 * resolves the same ESM graph, so importing each wall module here reproduces
 * that link-time failure and pins the exports the wall page relies on. */
test('wall modules link and expose the names the page imports', async t => {
    const wallModules = [
        'wall-i18n.mjs', 'wall-cards.mjs', 'wall-charts.mjs', 'wall-rig.mjs',
        'wall-globe.mjs', 'wall-page.mjs'
    ];
    const loaded = {};
    for (const name of wallModules) {
        await t.test(name, async () => {
            loaded[name] = await import('../public/bigscreen/' + name);
            assert.equal(typeof loaded[name], 'object');
        });
    }
    const required = {
        'wall-cards.mjs': ['renderBands', 'renderKpi', 'renderQsoLog', 'renderQsoStats',
            'renderSpaceWeather', 'renderOpponentMatrix', 'SEAT_COLORS', 'tickClock', 'tr',
            'bandOf', 'normalizeBand', 'seatColor', 'trimRows', 'HF_BANDS'],
        'wall-rig.mjs': ['buildSeats', 'renderBandOccupancy'],
        'wall-globe.mjs': ['createWallGlobe', 'SPIN_SPEED', 'GLOBE_COLORS', 'RING_LIFE_MS'],
        'wall-page.mjs': ['startWallPage'],
        'wall-charts.mjs': ['renderMinuteTrend', 'renderPointsCurve', 'drawCardSpark'],
        'wall-i18n.mjs': ['applyStatic', 'getLanguage', 'setLanguage', 't']
    };
    Object.keys(required).forEach(name => required[name].forEach(symbol => {
        assert.ok(loaded[name][symbol] !== undefined, `${name} must export ${symbol}`);
    }));

    /* The wall band strip has to stay in step with the operator view. */
    assert.deepEqual(loaded['wall-cards.mjs'].HF_BANDS, [
        '160M', '80M', '60M', '40M', '30M', '20M', '17M', '15M', '12M', '10M'
    ]);

    /* 球面栅格图层（MUF 场与极区辉光）已随 setOverlay 一起下线，源码层面的
     * 反向契约在下一条用例里用文件文本校验。 */
});

/* LAYER_ORDER 的键名同时是三处的词汇：设置里的 wallLayers 取值、球面图层的开关名、
 * 图例文案 wall.layer.* 的后缀。一旦分叉，观众在设置里勾了图层屏幕上就永远出不来，
 * 或者图例指着一个不存在的层。 */
test('the globe layers stay in step with the wall settings vocabulary', () => {
    const page = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/wall-page.mjs'), 'utf8');
    const declared = page.match(/const LAYER_ORDER = \[([^\]]*)\]/);
    assert.ok(declared, 'wall-page.mjs must declare LAYER_ORDER');
    const keys = declared[1].split(',')
        .map(part => part.trim().replace(/'/g, '')).filter(Boolean);
    assert.deepEqual(keys, ['qso', 'myspot', 'dxspot']);

    const schema = fs.readFileSync(
        path.join(ROOT, 'public/shared/settings/schema.js'), 'utf8');
    const allowed = schema.match(/const WALL_LAYERS = \[([^\]]*)\]/);
    assert.ok(allowed, 'the settings schema must list WALL_LAYERS');
    const values = allowed[1].split(',')
        .map(part => part.trim().replace(/'/g, '')).filter(Boolean);
    keys.forEach(key => assert.ok(values.includes(key),
        `${key} is not an accepted wallLayers value`));

    const dictionary = fs.readFileSync(
        path.join(ROOT, 'public/js/i18n.js'), 'utf8');
    keys.forEach(key => assert.ok(dictionary.includes(`'wall.layer.${key}'`),
        `wall.layer.${key} has no dictionary entry`));

    /* 球面栅格图层已下线：wall-globe 不再导出 setOverlay，wall-page 也不许再调用它，
     * 否则每轮 /api/prop 快照都会在已删的句柄上抛错，把整面墙打空。 */
    assert.ok(!/globe\.setOverlay\(/.test(page),
        'the globe overlay handle is gone');
    const globe = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/wall-globe.mjs'), 'utf8');
    assert.ok(!/setOverlay/.test(globe), 'wall-globe must not expose setOverlay');
    const sheet = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/bigscreen.css'), 'utf8');
    assert.match(sheet, /\.map-legend\s*\{/, 'the globe legend must stay styled');
});

/* 通联实况的行首色条已从「席位色」改成「呼号校验」三档，席位那一列只剩纯序号，
 * 形状模块整个下线。这是版面语义的契约：色条 class 必须是校验态，行内不能再出现
 * 席位形状或席位内联色，否则观众会把校验结论读成席位身份。 */
test('the QSO strip verifies callsigns instead of marking seats', () => {
    const cards = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/wall-cards.mjs'), 'utf8');
    ['SEAT_SHAPES', 'seatShape', 'seatMark'].forEach(symbol => assert.ok(
        !cards.includes(symbol), `${symbol} must stay off the wall`));
    assert.match(cards, /function verifyClass\(row, checks\)/);
    assert.match(cards, /' ' \+ verifyClass\(entry\.row, checks\)/);
    assert.match(cards, /export function renderQsoLog\(box, rows, model, checks\)/);
    assert.match(cards, /class="seat-cell"/, 'the seat column must be a bare number');

    const page = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/wall-page.mjs'), 'utf8');
    assert.match(page, /checkCallsign\(/, 'the wall must call the verifier');
    assert.match(page, /paintLog\(\);/, 'every log repaint must re-queue the checks');

    const sheet = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/bigscreen.css'), 'utf8');
    ['v-ok', 'v-bad', 'v-wait'].forEach(name => assert.ok(
        sheet.includes(`.qso-row.${name}`), `${name} has no verification colour`));
    assert.ok(!sheet.includes('.seat-mark'), 'seat shapes must not come back');
});

/* 波段占用只留三态图例，格子必须等高：空闲格只有一行波段名，占用格还多一行呼号，
 * 不锁行高就会一张格一个尺寸。 */
test('the band grid keeps equal cells and a three-state legend', () => {
    const rig = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/wall-rig.mjs'), 'utf8');
    assert.ok(!rig.includes('usedModes') && !rig.includes('occ-modes'),
        'the legend must not list in-use modes');
    const dictionary = fs.readFileSync(
        path.join(ROOT, 'public/js/i18n.js'), 'utf8');
    assert.ok(!dictionary.includes("'wall.bandocc.modes'"),
        'wall.bandocc.modes must be gone from every language');

    const sheet = fs.readFileSync(
        path.join(ROOT, 'public/bigscreen/bigscreen.css'), 'utf8');
    const grid = sheet.match(/\.bandocc-grid\s*\{([^}]*)\}/);
    assert.ok(grid && /grid-auto-rows:\s*1fr/.test(grid[1]),
        'band cells must share one row height');
    const names = sheet.match(/\.bandocc-names\s*\{([^}]*)\}/);
    assert.ok(names && /min-height:/.test(names[1]),
        'the band-name row must reserve its height on free cells');
});

test('wall keeps only the nine read API routes', () => {
    assert.deepEqual([...READ_API].sort(), [
        '/api/callsign/check',
        '/api/callsigns',
        '/api/devices',
        '/api/prop',
        '/api/qsos',
        '/api/qsos/count',
        '/api/settings',
        '/api/spots',
        '/api/station/state'
    ].sort());
});

test('wall exposes only an asset fingerprint so a stale tab can reload', async () => {
    const first = await request('GET', '/wall-build.json');
    assert.equal(first.status, 200);
    assert.match(first.headers['content-type'], /^application\/json;\s*charset=utf-8$/);
    assert.equal(first.headers['cache-control'], 'no-store');
    const body = JSON.parse(first.body.toString());
    assert.match(body.build, /^[0-9a-f]{16}$/);
    /* Stable between requests and across the five second cache. */
    const second = await request('GET', '/wall-build.json');
    assert.equal(JSON.parse(second.body.toString()).build, body.build);

    const head = await request('HEAD', '/wall-build.json');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
});

test('existing data and vendor whitelist entries remain exact', () => {
    for (const route of [
        '/shared/opponents/opponents.css',
        '/shared/map/data/land.js',
        '/css/brand-mark.css',
        '/brand/dx-compass-mark.svg',
        '/brand/dx-compass-favicon.svg',
        '/brand/favicon-32.png',
        '/brand/dx-compass-icon-256.png',
        '/vendor/leaflet/leaflet.css',
        '/vendor/leaflet/leaflet.js',
        '/vendor/leaflet/images/layers.png',
        '/vendor/leaflet/images/layers-2x.png',
        '/vendor/leaflet/images/marker-icon.png',
        '/vendor/leaflet/images/marker-icon-2x.png',
        '/vendor/leaflet/images/marker-shadow.png'
    ]) {
        assert.ok(STATIC[route], `${route} must remain whitelisted`);
    }
});

test('non-whitelist files and API writes return 404 before proxying', async () => {
    for (const requestPath of [
        '/bigscreen.js',
        '/shared/monitoring/client.mjs',
        '/shared/map/projection.mjs',
        '/shared/core/',
        '/api/settings/save',
        '/api/spots/clear'
    ]) {
        const response = await request('GET', requestPath);
        assert.equal(response.status, 404, requestPath);
    }
});

test('POST and other write methods receive 405 for API and static paths', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        for (const requestPath of ['/api/settings', '/main.mjs']) {
            const response = await request(method, requestPath);
            assert.equal(response.status, 405, `${method} ${requestPath}`);
            assert.equal(response.headers.allow, 'GET, HEAD');
        }
    }
});

test('HEAD returns headers and content length without a response body', async () => {
    for (const requestPath of ['/main.mjs', '/shared/propagation/forecast-view.mjs']) {
        const response = await request('HEAD', requestPath);
        assert.equal(response.status, 200, requestPath);
        assert.equal(response.body.length, 0, requestPath);
        const relative = requestPath === '/main.mjs'
            ? path.join('public', 'bigscreen', 'main.mjs')
            : path.join('public', 'shared', 'propagation', 'forecast-view.mjs');
        assert.equal(Number(response.headers['content-length']),
            fs.statSync(path.join(ROOT, relative)).size, requestPath);
    }
    const missing = await request('HEAD', '/not-whitelisted.mjs');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.length, 0);
});

test('index has one module entry and no legacy script', () => {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'bigscreen', 'index.html'), 'utf8');
    assert.match(html, /<script\s+type="module"\s+src="main\.mjs"><\/script>/);
    assert.doesNotMatch(html, /src="bigscreen\.js"/);
});

/* 实时通道的隧道走的是原始字节，不是 http.ClientRequest，所以这里也不能用上面
 * 那个 request()：得自己连一条 socket、手写握手、再把回包按 latin1 拼回来。
 * done 是结束条件——隧道是流，桩不会主动断连，必须由测试自己判断「够了」。 */
function rawUpgrade(requestPath, done) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let settled = false;
        const socket = net.connect(port, '127.0.0.1', () => {
            socket.write([
                'GET ' + requestPath + ' HTTP/1.1',
                'Host: 127.0.0.1:' + port,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                'Sec-WebSocket-Version: 13'
            ].join('\r\n') + '\r\n\r\n');
        });
        const finish = () => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(Buffer.concat(chunks).toString('latin1'));
        };
        socket.on('data', chunk => {
            chunks.push(chunk);
            if (done(Buffer.concat(chunks).toString('latin1'))) finish();
        });
        socket.on('error', reject);
        socket.setTimeout(5000, () => reject(new Error('upgrade timed out: ' + requestPath)));
    });
}

const headersDone = text => text.includes('\r\n\r\n');

test('the wall tunnels exactly one upstream websocket path', () => {
    assert.deepEqual([...WS_PATHS], ['/ws']);
});

test('an upgrade outside the whitelist is refused and never reaches upstream', async () => {
    const before = stub.requests.length;
    const text = await rawUpgrade('/api/spots', headersDone);
    assert.match(text, /^HTTP\/1\.1 404 /);
    assert.equal(stub.requests.length, before);
});

test('the /ws upgrade becomes a byte tunnel to upstream with Host rewritten', async () => {
    const text = await rawUpgrade('/ws', body => body.includes('pushed-frame'));
    assert.match(text, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.match(text, /Sec-WebSocket-Accept: stub/);
    /* 上游回包里的正文也原样送到了观众端，说明 pipe 双向接通了。 */
    assert.ok(text.endsWith('pushed-frame'));

    const frame = stub.requests[stub.requests.length - 1];
    assert.match(frame, /^GET \/ws HTTP\/1\.1\r\n/);
    assert.match(frame, /\r\nUpgrade: websocket\r\n/);
    assert.match(frame, /\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n/);
    assert.ok(frame.includes('\r\nHost: 127.0.0.1:' + stub.server.address().port + '\r\n'),
        'the Host must be rewritten to the upstream address');
    assert.doesNotMatch(frame, new RegExp('Host: 127\\.0\\.0\\.1:' + port + '\\r\\n'),
        'the wall proxy must not leak its own Host to upstream');
});

test('a query string on the upgrade path keeps working and is forwarded intact', async () => {
    const text = await rawUpgrade('/ws?client=wall', body => body.includes('pushed-frame'));
    assert.match(text, /^HTTP\/1\.1 101 /);
    assert.match(stub.requests[stub.requests.length - 1], /^GET \/ws\?client=wall HTTP\/1\.1\r\n/);
});
