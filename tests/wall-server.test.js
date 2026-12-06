'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {server, READ_API, STATIC} = require('../bigscreen/server.js');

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

let port;

test.before(async () => {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    port = server.address().port;
});

test.after(async () => {
    await new Promise(resolve => server.close(resolve));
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
            'bandOf', 'normalizeBand', 'seatColor', 'seatMark', 'trimRows', 'HF_BANDS'],
        'wall-rig.mjs': ['buildSeats', 'renderBandOccupancy', 'renderSeatRoster'],
        'wall-globe.mjs': ['createWallGlobe', 'SPIN_SPEED', 'GLOBE_COLORS', 'RING_LIFE_MS'],
        'wall-page.mjs': ['startWallPage'],
        'wall-charts.mjs': ['renderMinuteTrend', 'renderPointsCurve', 'renderSpaceTrend', 'setSpaceDwell'],
        'wall-i18n.mjs': ['applyStatic', 'getLanguage', 'setLanguage', 't']
    };
    Object.keys(required).forEach(name => required[name].forEach(symbol => {
        assert.ok(loaded[name][symbol] !== undefined, `${name} must export ${symbol}`);
    }));

    /* The wall band strip has to stay in step with the operator view. */
    assert.deepEqual(loaded['wall-cards.mjs'].HF_BANDS, [
        '160M', '80M', '60M', '40M', '30M', '20M', '17M', '15M', '12M', '10M'
    ]);
});

test('wall keeps only the eight read API routes', () => {
    assert.deepEqual([...READ_API].sort(), [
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
