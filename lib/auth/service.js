'use strict';

/**
 * 管理员认证。
 *
 * 目标边界：
 *   - 只保护“设置页 / 设备页”使用的写端点，读接口保持公开，
 *     这样 OP、QSO、记录、大屏和摄像头流在未登录时仍然完整可用；
 *   - 密码用 scrypt 加盐哈希，存 var/auth.json（已被 .gitignore 忽略），
 *     绝不写进 flow.json / git；
 *   - 登录成功后下发 HttpOnly + SameSite=Strict 的会话 Cookie，
 *     会话只存在内存里，服务重启即全部失效。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const AUTH_FILE = process.env.DX_AUTH_FILE
    ? path.resolve(process.env.DX_AUTH_FILE)
    : path.resolve(__dirname, '..', '..', 'var', 'auth.json');

const COOKIE_NAME = 'dx_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const IDLE_TTL_MS = 2 * 60 * 60 * 1000;
const MIN_PASSWORD_LEN = 6;
const MAX_PASSWORD_LEN = 200;
const SCRYPT = {N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024};

/* 写端点白名单：这些是设置页 / 设备页的配置写入，必须登录。 */
const PROTECTED_EXACT = new Set([
    '/api/settings',
    '/api/settings/patch',
    '/api/settings/reset',
    '/api/adif/import',
    '/api/callsigns',
    '/api/qrz/config',
    '/api/reset',
    '/api/config',
    '/api/cameras/discover',
    '/api/alert-rules',
    '/api/update/check',
    // 安装/回滚会改磁盘并重启服务；progress 用 POST 是因为 httpMiddleware 放行所有
    // GET，而它的响应里有安装日志尾巴与绝对路径，不该对未登录的局域网主机敞开。
    '/api/update/apply',
    '/api/update/rollback',
    '/api/update/progress'
]);
const PROTECTED_RE = [
    /^\/api\/devices(?:\/|$)/,
    /^\/api\/alert-rules\/[^/]+$/,
    // 日志平台同步：状态是只读的，其余写端点改配置、存凭据、触发上传，必须登录。
    /^\/api\/sync\/(?!status(?:$|\?))/
];

/* 机器对机器与兼容端点：不走管理员会话。 */
const PUBLIC_WRITES = new Set([
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/status',
    '/api/n1mm/ingest',
    '/api/devices/report',
    '/api/devices/tx',
    '/api/monitoring'
]);

/* token -> {user, rev, createdAt, lastSeen, expiresAt} */
const sessions = new Map();

let cachedRecord = null;
let cachedMtime = -1;

function readRecord() {
    let stat;
    try {
        stat = fs.statSync(AUTH_FILE);
    } catch (error) {
        cachedRecord = null;
        cachedMtime = -1;
        return null;
    }
    if (cachedRecord && stat.mtimeMs === cachedMtime) return cachedRecord;
    try {
        const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
        if (!parsed || parsed.algo !== 'scrypt' || !parsed.salt || !parsed.hash) {
            cachedRecord = null;
        } else {
            cachedRecord = parsed;
        }
    } catch (error) {
        cachedRecord = null;
    }
    cachedMtime = stat.mtimeMs;
    return cachedRecord;
}

function setupRequired() {
    return !readRecord();
}

function scrypt(password, salt) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(
            String(password),
            Buffer.from(salt, 'base64'),
            SCRYPT.keylen,
            {N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem},
            (error, key) => (error ? reject(error) : resolve(key))
        );
    });
}

function safeEqualText(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

async function verifyPassword(password, record) {
    if (!record || !password) return false;
    try {
        const key = await scrypt(password, record.salt);
        const expected = Buffer.from(record.hash, 'base64');
        if (expected.length !== key.length) return false;
        return crypto.timingSafeEqual(expected, key);
    } catch (error) {
        return false;
    }
}

function writeRecord(record) {
    fs.mkdirSync(path.dirname(AUTH_FILE), {recursive: true});
    const temp = AUTH_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(temp, AUTH_FILE);
    try {
        fs.chmodSync(AUTH_FILE, 0o600);
    } catch (error) {
        /* Windows 上 chmod 不生效，忽略。 */
    }
    cachedRecord = record;
    try {
        cachedMtime = fs.statSync(AUTH_FILE).mtimeMs;
    } catch (error) {
        cachedMtime = -1;
    }
    return record;
}

/** CLI 与首次部署共用：写入（或覆盖）管理员凭据并递增 rev。 */
async function setCredentials(user, password) {
    const name = String(user || '').trim() || 'admin';
    const pass = String(password === undefined || password === null ? '' : password);
    if (pass.length < MIN_PASSWORD_LEN) {
        throw new Error(`password must be at least ${MIN_PASSWORD_LEN} characters`);
    }
    if (pass.length > MAX_PASSWORD_LEN) {
        throw new Error(`password must be at most ${MAX_PASSWORD_LEN} characters`);
    }
    const salt = crypto.randomBytes(16).toString('base64');
    const key = await scrypt(pass, salt);
    const previous = readRecord();
    const record = {
        v: 1,
        algo: 'scrypt',
        N: SCRYPT.N,
        r: SCRYPT.r,
        p: SCRYPT.p,
        keylen: SCRYPT.keylen,
        salt,
        hash: key.toString('base64'),
        user: name,
        rev: previous && Number.isInteger(previous.rev) ? previous.rev + 1 : 1,
        updatedAt: new Date().toISOString()
    };
    writeRecord(record);
    /* 改密码后旧会话全部失效。 */
    sessions.clear();
    return {user: name, rev: record.rev, file: AUTH_FILE};
}

function parseCookies(req) {
    if (req && req.cookies && typeof req.cookies === 'object') return req.cookies;
    const header = String((req && req.headers && req.headers.cookie) || '');
    const out = {};
    header.split(';').forEach(part => {
        const index = part.indexOf('=');
        if (index < 0) return;
        const key = part.slice(0, index).trim();
        if (!key) return;
        try {
            out[key] = decodeURIComponent(part.slice(index + 1).trim());
        } catch (error) {
            out[key] = part.slice(index + 1).trim();
        }
    });
    return out;
}

function tokenFrom(req) {
    const cookies = parseCookies(req);
    return String(cookies[COOKIE_NAME] || '');
}

/** 校验会话；命中时滑动空闲时间。 */
function sessionOf(req) {
    const token = tokenFrom(req);
    if (!token) return null;
    const record = readRecord();
    if (!record) return null;
    const session = sessions.get(token);
    if (!session) return null;
    const now = Date.now();
    if (now >= session.expiresAt || now - session.lastSeen >= IDLE_TTL_MS || session.rev !== record.rev) {
        sessions.delete(token);
        return null;
    }
    session.lastSeen = now;
    return {token, session};
}

function isProtectedPath(pathname) {
    if (PROTECTED_EXACT.has(pathname)) return true;
    return PROTECTED_RE.some(pattern => pattern.test(pathname));
}

function pathnameOf(req) {
    if (typeof req.path === 'string') return req.path;
    try {
        return new URL(req.url || '', 'http://nored.invalid').pathname;
    } catch (error) {
        return String(req.url || '').split('?')[0];
    }
}

function deny(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(body);
}

/** Node-RED httpNodeMiddleware：只拦设置页 / 设备页的写操作。 */
function httpMiddleware(req, res, next) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    const pathname = pathnameOf(req);
    if (PUBLIC_WRITES.has(pathname)) return next();
    if (!isProtectedPath(pathname)) return next();
    if (sessionOf(req)) return next();
    if (setupRequired()) {
        return deny(res, 503, {ok: false, error: 'auth-not-configured'});
    }
    return deny(res, 401, {ok: false, error: 'auth-required'});
}

const loginFailures = new Map();

function rateLimited(ip) {
    const now = Date.now();
    const entry = loginFailures.get(ip);
    if (!entry || now >= entry.resetAt) {
        loginFailures.delete(ip);
        return false;
    }
    return entry.count >= 5;
}

function noteFailure(ip) {
    const now = Date.now();
    const entry = loginFailures.get(ip);
    if (!entry || now >= entry.resetAt) {
        loginFailures.set(ip, {count: 1, resetAt: now + 5 * 60 * 1000});
    } else {
        entry.count += 1;
    }
}

function clientIp(req) {
    return String((req && req.ip) || (req && req.socket && req.socket.remoteAddress) || 'unknown');
}

async function login(body, req) {
    if (setupRequired()) {
        return {statusCode: 503, payload: {ok: false, error: 'auth-not-configured'}};
    }
    const ip = clientIp(req);
    if (rateLimited(ip)) {
        return {statusCode: 429, payload: {ok: false, error: 'too-many-attempts'}};
    }
    const record = readRecord();
    const user = String((body && body.username) || '').trim();
    const password = String((body && body.password) || '');
    const userOk = safeEqualText(user, record.user || 'admin');
    const passOk = await verifyPassword(password, record);
    if (!userOk || !passOk) {
        noteFailure(ip);
        return {statusCode: 401, payload: {ok: false, error: 'invalid-credentials'}};
    }
    loginFailures.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    sessions.set(token, {
        user: record.user || 'admin',
        rev: record.rev,
        createdAt: now,
        lastSeen: now,
        expiresAt: now + SESSION_TTL_MS
    });
    return {
        statusCode: 200,
        payload: {ok: true, user: record.user || 'admin'},
        cookie: {
            name: COOKIE_NAME,
            value: token,
            options: {
                httpOnly: true,
                sameSite: 'strict',
                path: '/',
                maxAge: SESSION_TTL_MS
            }
        }
    };
}

function logout(req) {
    const token = tokenFrom(req);
    if (token) sessions.delete(token);
    return {
        statusCode: 200,
        payload: {ok: true},
        cookie: {name: COOKIE_NAME, value: null, options: {path: '/'}}
    };
}

function status(req) {
    const found = sessionOf(req);
    return {
        statusCode: 200,
        payload: {
            ok: true,
            authenticated: Boolean(found),
            user: found ? found.session.user : null,
            setupRequired: setupRequired()
        }
    };
}

const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) {
        if (now >= session.expiresAt || now - session.lastSeen >= IDLE_TTL_MS) sessions.delete(token);
    }
    for (const [ip, entry] of loginFailures) {
        if (now >= entry.resetAt) loginFailures.delete(ip);
    }
}, 10 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

module.exports = {
    COOKIE_NAME,
    AUTH_FILE,
    setupRequired,
    setCredentials,
    readRecord,
    verifyPassword,
    sessionOf,
    isProtectedPath,
    httpMiddleware,
    login,
    logout,
    status
};
