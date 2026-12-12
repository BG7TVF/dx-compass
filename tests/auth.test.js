'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
