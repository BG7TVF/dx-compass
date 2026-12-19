'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Readable} = require('node:stream');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxcompass-auth-'));
process.env.DX_AUTH_FILE = path.join(dir, 'auth.json');
const auth = require('../lib/auth');

function fakeRes() {
    return {
        statusCode: 200,
        headers: {},
        body: '',
        setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
        end(chunk) { this.body = chunk === undefined ? '' : String(chunk); }
    };
}

function run(method, pathname, cookie) {
    const res = fakeRes();
    let nexted = false;
    const headers = cookie ? {cookie: `dx_sid=${cookie}`} : {};
    auth.httpMiddleware({method, path: pathname, url: pathname, headers, cookies: cookie ? {dx_sid: cookie} : {}},
        res, () => { nexted = true; });
    return {res, nexted};
}

/** 带 JSON body 的请求：httpMiddleware 会先收完 body 再判动作。 */
function runWithBody(method, pathname, payload, cookie) {
    return new Promise(resolve => {
        const req = new Readable({read() {}});
        req.method = method;
        req.path = pathname;
        req.url = pathname;
        req.headers = {cookie: cookie ? `dx_sid=${cookie}` : ''};
        req.cookies = cookie ? {dx_sid: cookie} : {};
        const res = fakeRes();
        let nexted = false;
        const finish = () => resolve({res, nexted, req});
        const end = res.end.bind(res);
        res.end = chunk => {
            end(chunk);
            finish();
        };
        auth.httpMiddleware(req, res, () => {
            nexted = true;
            finish();
        });
        req.push(JSON.stringify(payload));
        req.push(null);
    });
}

test('scrypt credentials are salted, hashed and never stored in clear', async () => {
    const result = await auth.setCredentials('admin', 'correct horse battery');
    const record = auth.readRecord();
    assert.equal(result.user, 'admin');
    assert.equal(record.algo, 'scrypt');
    assert.ok(record.salt.length >= 16);
    assert.ok(record.hash.length >= 40);
    assert.ok(!JSON.stringify(record).includes('correct horse battery'));
    assert.equal(await auth.verifyPassword('correct horse battery', record), true);
    assert.equal(await auth.verifyPassword('wrong password', record), false);
    assert.equal(auth.setupRequired(), false);
});

test('login issues an HttpOnly SameSite=Strict cookie without Secure on HTTP', async () => {
    const wrong = await auth.login({username: 'admin', password: 'nope'}, {ip: '10.0.0.1'});
    assert.equal(wrong.statusCode, 401);
    const result = await auth.login({username: 'admin', password: 'correct horse battery'}, {ip: '10.0.0.2'});
    assert.equal(result.statusCode, 200);
    assert.equal(result.cookie.name, 'dx_sid');
    assert.ok(result.cookie.value.length >= 32);
    assert.equal(result.cookie.options.httpOnly, true);
    assert.equal(result.cookie.options.sameSite, 'strict');
    assert.equal(result.cookie.options.secure, undefined);
});

test('a valid session passes protected writes and dies on logout', async () => {
    const login = await auth.login({username: 'admin', password: 'correct horse battery'}, {ip: '10.0.0.3'});
    const token = login.cookie.value;
    assert.equal(auth.status({cookies: {dx_sid: token}}).payload.authenticated, true);

    const allowed = run('POST', '/api/settings', token);
    assert.equal(allowed.nexted, true);
    assert.equal(allowed.res.statusCode, 200);

    auth.logout({cookies: {dx_sid: token}});
    const denied = run('POST', '/api/settings', token);
    assert.equal(denied.nexted, false);
    assert.equal(denied.res.statusCode, 401);
    assert.deepEqual(JSON.parse(denied.res.body), {ok: false, error: 'auth-required'});
});

test('the login rate limit stops repeated failures', async () => {
    for (let i = 0; i < 5; i += 1) {
        const result = await auth.login({username: 'admin', password: 'bad'}, {ip: '10.0.0.9'});
        assert.equal(result.statusCode, 401);
    }
    const blocked = await auth.login({username: 'admin', password: 'correct horse battery'}, {ip: '10.0.0.9'});
    assert.equal(blocked.statusCode, 429);
});

test('write policy protects only settings/devices config endpoints', () => {
    const expectsProtected = [
        ['POST', '/api/settings'],
        ['POST', '/api/settings/patch'],
        ['POST', '/api/settings/reset'],
        ['POST', '/api/adif/import'],
        ['POST', '/api/callsigns'],
        ['POST', '/api/qrz/config'],
        ['POST', '/api/reset'],
        ['POST', '/api/devices'],
        ['POST', '/api/devices/ant-1/command'],
        ['POST', '/api/cameras/discover'],
        ['POST', '/api/update/check'],
        ['POST', '/api/update/apply'],
        ['POST', '/api/update/progress'],
        ['POST', '/api/update/rollback'],
        ['PUT', '/api/alert-rules/r1'],
        ['DELETE', '/api/alert-rules/r1']
    ];
    for (const [method, pathname] of expectsProtected) {
        const {res, nexted} = run(method, pathname);
        assert.equal(nexted, false, `${method} ${pathname} must require sign-in`);
        assert.equal(res.statusCode, 401, `${method} ${pathname} should answer 401`);
    }
});

test('device configuration writes stay behind sign-in even with a body', async () => {
    const writes = [
        {action: 'save', device: {id: 'ant-9'}},
        {action: 'delete', id: 'ant-9'},
        {action: 'layout', layouts: []},
        {action: 'save-batch', devices: []},
        {action: 'rf-link', link: {}},
        {action: 'ctl-link', link: {}},
        {action: 'tx-source', source: {}},
        {action: 'preview'}
    ];
    for (const payload of writes) {
        const {res, nexted} = await runWithBody('POST', '/api/devices', payload);
        assert.equal(nexted, false, `action ${payload.action} must require sign-in`);
        assert.equal(res.statusCode, 401, `action ${payload.action} should answer 401`);
    }
    const probe = await runWithBody('POST', '/api/devices/ser-1/command', {
        command: 'probe-access',
        connection: {host: '10.0.0.1', port: 4001}
    });
    assert.equal(probe.nexted, false, 'probe-access must require sign-in');
    assert.equal(probe.res.statusCode, 401);
});

test('OP device control works without sign-in but only for control actions', async () => {
    const controls = [
        ['/api/devices/rot-1/command', {command: 'rotate', azimuth: 120}],
        ['/api/devices/rot-1/command', {command: 'stop'}],
        ['/api/devices/sw-1/command', {command: 'select', port: 'ant1'}],
        ['/api/devices/an-1/command', {command: 'route', device_id: 'an-1'}],
        ['/api/devices/tw-1/command', {command: 'tower_hold', direction: 'up'}],
        ['/api/devices/tw-1/command', {command: 'tower_release'}],
        ['/api/devices/tw-1/command', {command: 'tower_stop'}],
        ['/api/devices/pa-1/command', {command: 'amp_set', action: 'operate'}],
        ['/api/devices', {action: 'band-link', seat: 'OP1', enabled: true}]
    ];
    for (const [pathname, payload] of controls) {
        const {nexted, req} = await runWithBody('POST', pathname, payload);
        assert.equal(nexted, true, `${pathname} ${payload.command || payload.action} must stay open`);
        // body-parser 在下游会跳过，function 节点直接拿我们解析好的对象。
        assert.equal(req._body, true);
        assert.deepEqual(req.body, payload);
    }
});

test('path matching follows the router: case-insensitive and trailing slash optional', async () => {
    /* 管理端点：任意大小写/尾斜杠变体都必须 401。 */
    const denied = [
        ['/API/settings', undefined],
        ['/Api/Update/Check', undefined],
        ['/API/SYNC/CONFIG', {targets: {}}],
        ['/API/devices', {action: 'preview'}],
        ['/API/devices', {action: 'layout', layouts: []}],
        ['/API/devices', {action: 'save', device: {id: 'x'}}],
        ['/Api/Devices/', {action: 'delete', id: 'an-1'}],
        ['/API/devices/rot-1/command', {command: 'probe-access'}],
        ['/Api/Devices/Rot-1/Command', {command: 'probe-access'}],
        ['/API/devices/sw-2/command', {command: 'custom', action: 'set'}],
        ['/API/devices/rot-1/command/', {command: 'probe-access'}]
    ];
    for (const [pathname, payload] of denied) {
        const result = payload === undefined
            ? run('POST', pathname)
            : await runWithBody('POST', pathname, payload);
        assert.equal(result.nexted, false, `POST ${pathname} must require sign-in`);
        assert.equal(result.res.statusCode, 401, `POST ${pathname} should answer 401`);
    }

    /* 白名单动作：大小写变体与尾斜杠依旧放行，body 原样交给下游。 */
    const allowed = [
        ['/API/devices/rot-1/command', {command: 'ROTATE', azimuth: 90}],
        ['/Api/Devices/Rot-1/Command', {command: 'stop'}],
        ['/API/devices/rot-1/command/', {command: 'rotate', azimuth: 10}],
        ['/API/Devices', {action: 'BAND-LINK', seat: 'OP1', enabled: true}],
        ['/api/devices/', {action: 'band-link', seat: 'OP1', enabled: false}]
    ];
    for (const [pathname, payload] of allowed) {
        const {nexted, req} = await runWithBody('POST', pathname, payload);
        assert.equal(nexted, true, `POST ${pathname} must stay open`);
        assert.equal(req._body, true);
        assert.deepEqual(req.body, payload);
    }
});

test('reads, machine ingress and other pages keep working without sign-in', () => {
    const shouldPass = [
        ['GET', '/api/settings'],
        ['GET', '/api/devices'],
        ['GET', '/api/prop'],
        ['POST', '/api/monitoring'],
        ['POST', '/api/n1mm/ingest'],
        ['POST', '/api/devices/report'],
        ['POST', '/api/devices/tx'],
        ['POST', '/api/frequency-claims/claim'],
        ['POST', '/api/seats'],
        ['POST', '/api/recording'],
        ['POST', '/api/spots/clear'],
        ['GET', '/api/update/status'],
        ['GET', '/api/cameras/cam-1/stream']
    ];
    for (const [method, pathname] of shouldPass) {
        const {nexted} = run(method, pathname);
        assert.equal(nexted, true, `${method} ${pathname} must stay public`);
    }
});

test('without a credentials file protected writes fail closed and login explains setup', async () => {
    fs.rmSync(process.env.DX_AUTH_FILE);
    assert.equal(auth.setupRequired(), true);
    const read = run('GET', '/api/settings');
    assert.equal(read.nexted, true);
    const write = run('POST', '/api/settings');
    assert.equal(write.nexted, false);
    assert.equal(write.res.statusCode, 503);
    assert.deepEqual(JSON.parse(write.res.body), {ok: false, error: 'auth-not-configured'});
    const status = auth.status({});
    assert.equal(status.payload.setupRequired, true);
});

test.after(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});
