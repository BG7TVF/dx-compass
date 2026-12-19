'use strict';

const storage = require('../storage');
const position = require('./position.js');
const {cleanGrid, gridCenter, gridAccuracy} = require('../radio/maidenhead.js');

function txt(v) {
    if (v === null || v === undefined) return '';
    return typeof v === 'object' ? (v._ || '') : String(v);
}

/**
 * 从 QRZ 的一条 Callsign 记录里取可用坐标，优先订阅返回的经纬度，
 * 其次用声明网格反算中心点。两条路都拿不到就返回 null（即 nocoords）。
 * 经纬度成对出现且不能是 0/0 占位；网格走 cleanGrid，AA00aa 一律不认。
 */
/** QRZ 的 XML 解析结果里字段是数组，库里还原出来的行是字符串，两种都吃。 */
function field(v) {
    return Array.isArray(v) ? txt(v[0]) : txt(v);
}

function coordsFor(cs) {
    if (!cs) return null;
    const lat = parseFloat(field(cs.lat));
    const lon = parseFloat(field(cs.lon));
    if (isFinite(lat) && isFinite(lon) && (lat !== 0 || lon !== 0)
        && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        return {lat, lon, basis: 'latlon', accuracy: 'exact'};
    }
    const grid = cleanGrid(field(cs.grid));
    const center = grid ? gridCenter(grid) : null;
    if (center) return {lat: center.lat, lon: center.lon, basis: 'grid', grid, accuracy: gridAccuracy(grid)};
    return null;
}

/* QRZ 查询结果缓存：QSO 地图的坐标回填和 OP 视图的呼号复核查的是同一个
 * 呼号，没必要打两次接口。地图侧写完缓存后，复核请求直接复用；如果复核
 * 先到，会等地图侧这一条查询完成（见 waitForLookup）。只缓存明确的
 * found/not-found，会话或网络错误不缓存，避免把临时故障记成结论。
 * 同一份结论同时落库（见 storage.qrz），进程重启后由 primeCache 读回内存。
 * 呼号的国家和坐标与波段无关，一场比赛内不会变，查到坐标给 12 小时；
 * not-found 和「查到人但没坐标」（nocoords）只留 30 分钟：新登记的呼号、
 * 以及主人回头补了网格的情况，都能在半小时内被重新查到。 */
const FOUND_TTL_MS = 12 * 60 * 60 * 1000;
const MISS_TTL_MS = 30 * 60 * 1000;
const LOOKUP_CACHE_MAX = 2000;
const lookupCache = new Map();
const lookupWaiters = new Map();

function cacheKey(call) {
    return String(call || '').trim().toUpperCase();
}

function classify(result) {
    if (!result) return null;
    if (result.status === 'not-found') return 'not-found';
    if (result.status !== 'found') return null;
    return result.coords ? 'found' : 'nocoords';
}

function ttlFor(result) {
    return classify(result) === 'found' ? FOUND_TTL_MS : MISS_TTL_MS;
}

function normalizeLookup(payload) {
    const db = payload && payload.QRZDatabase;
    const cs = db && db.Callsign && db.Callsign[0];
    const sess = db && db.Session && db.Session[0];
    if (cs) {
        const coords = coordsFor(cs);
        return {
            status: 'found',
            coords,
            coordsSource: coords ? coords.basis : 'none',
            callsign: {
                call: txt(cs.call && cs.call[0]),
                fname: txt(cs.fname && cs.fname[0]),
                name: txt(cs.name && cs.name[0]),
                country: txt(cs.country && cs.country[0]),
                grid: txt(cs.grid && cs.grid[0]),
                dxcc: txt(cs.dxcc && cs.dxcc[0]),
                cqzone: txt(cs.cqzone && cs.cqzone[0]),
                ituzone: txt(cs.ituzone && cs.ituzone[0]),
                class: txt(cs.class && cs.class[0]),
                aliases: txt(cs.aliases && cs.aliases[0]),
                lat: txt(cs.lat && cs.lat[0]),
                lon: txt(cs.lon && cs.lon[0]),
                qslmgr: txt(cs.qslmgr && cs.qslmgr[0])
            }
        };
    }
    const error = sess ? txt(sess.Error && sess.Error[0]) : '';
    if (/not found|no match|no such/i.test(error)) {
        return {status: 'not-found', error};
    }
    if (/session|timeout|invalid|denied|alert/i.test(error) || !db) {
        return {status: 'error', error: error || 'invalid QRZ response'};
    }
    return {status: 'not-found', error};
}

function rememberLookup(call, result, at) {
    const key = cacheKey(call);
    if (!key || !result || result.status === 'error') return;
    lookupCache.delete(key);
    lookupCache.set(key, {result, at: isFinite(Number(at)) ? Number(at) : Date.now()});
    while (lookupCache.size > LOOKUP_CACHE_MAX) {
        lookupCache.delete(lookupCache.keys().next().value);
    }
    const waiters = lookupWaiters.get(key);
    if (waiters) {
        lookupWaiters.delete(key);
        waiters.forEach(resolve => resolve(result));
    }
}

/** 结论的入库语句；flow 侧交给 SQLite 节点执行，同一呼号换波段不用再查。 */
function upsertSql(call, result) {
    return storage.qrz.upsert(call, result);
}

/** Fresh cached QRZ result for one call, or null. */
function cachedLookup(call) {
    const key = cacheKey(call);
    if (!key) return null;
    const hit = lookupCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > ttlFor(hit.result)) {
        lookupCache.delete(key);
        return null;
    }
    return hit.result;
}

/** Wait briefly for the QSO map's in-flight QRZ lookup, avoiding a second request. */
function waitForLookup(call, timeoutMs = 2500) {
    const key = cacheKey(call);
    if (!key) return Promise.resolve(null);
    const cached = cachedLookup(key);
    if (cached) return Promise.resolve(cached);
    return new Promise(resolve => {
        let timer = null;
        const done = result => {
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        const waiters = lookupWaiters.get(key) || [];
        waiters.push(done);
        lookupWaiters.set(key, waiters);
        timer = setTimeout(() => {
            const current = lookupWaiters.get(key) || [];
            const next = current.filter(fn => fn !== done);
            if (next.length) lookupWaiters.set(key, next);
            else lookupWaiters.delete(key);
            resolve(null);
        }, Math.max(0, Number(timeoutMs) || 0));
    });
}

/** 库里的 qrz_calls 行还原成与 normalizeLookup 同形的结论。 */
function rowToResult(row) {
    if (!row || !row.status) return null;
    if (row.status === 'not-found') return {status: 'not-found', error: txt(row.error)};
    if (row.status !== 'found') return null;
    const callsign = {
        call: txt(row.call), fname: txt(row.fname), name: txt(row.name),
        country: txt(row.country), grid: txt(row.grid), dxcc: txt(row.dxcc),
        cqzone: txt(row.cqzone), ituzone: txt(row.ituzone), class: txt(row.class),
        aliases: txt(row.aliases), lat: txt(row.lat), lon: txt(row.lon),
        qslmgr: txt(row.qslmgr)
    };
    /* 库里只存数字经纬度，网格是原始声明；两者都能还原成可用的坐标结论。 */
    const lat = parseFloat(row.lat);
    const lon = parseFloat(row.lon);
    const coords = isFinite(lat) && isFinite(lon)
        ? {lat, lon, basis: txt(row.source) === 'grid' ? 'grid' : 'latlon',
            accuracy: txt(row.source) === 'grid' ? gridAccuracy(callsign.grid) : 'exact'}
        : coordsFor(callsign);
    return {status: 'found', coords, coordsSource: coords ? coords.basis : 'none', callsign};
}

/** 启动时把 qrz_calls 读回内存缓存，重启后同一批呼号不用再查 QRZ。 */
function primeCache(rows) {
    const list = Array.isArray(rows) ? rows : [];
    for (const row of list) {
        const result = rowToResult(row);
        if (!result) continue;
        const at = Date.parse(txt(row.last_seen) || txt(row.first_seen));
        if (!isFinite(at)) continue;
        rememberLookup(row.call, result, at);
    }
    return lookupCache.size;
}

/**
 * 复用已有结论回填坐标。三种明确结局都要给出可路由的 kind：
 * coords 直接用；nocoords（查到人但没坐标）与 fallback（查无此人）都要
 * 交给降级链继续，绝不能返回 null 让调用方再打一次接口——订阅量很贵。
 */
function applyCached(qso, result) {
    if (!qso || !result) return null;
    const kind = classify(result);
    if (kind === 'not-found') return {kind: 'fallback', qso, result};
    if (kind === 'nocoords') return {kind: 'nocoords', qso, result};
    if (kind !== 'found') return null;
    return {kind: 'coords', qso, result, topic: position.adopt(qso, result.coords, 'qrz')};
}

function callsignQuery(qso, key) {
    if (!qso || !key) return null;
    return {
        url: 'https://xmldata.qrz.com/xml/current/?s=' + encodeURIComponent(key) +
            ';callsign=' + encodeURIComponent(qso.call),
        headers: {'User-Agent': 'dx-compass/1.0'}
    };
}

function login(user, pass) {
    if (!user || !pass) return null;
    return {
        url: 'https://xmldata.qrz.com/xml/current/?username=' + encodeURIComponent(user) +
            ';password=' + encodeURIComponent(pass) + ';agent=dxcompass10',
        headers: {'User-Agent': 'dx-compass/1.0'}
    };
}

function parseResult(payload, qso) {
    if (!qso) return null;
    const result = normalizeLookup(payload);
    if (result.status === 'found') {
        rememberLookup(qso.call, result);
        if (result.coords) {
            return {kind: 'coords', qso, result, topic: position.adopt(qso, result.coords, 'qrz')};
        }
        /* 呼号有效但没坐标：负缓存已经落下，接下来交给降级链，别再重复查。 */
        return {kind: 'nocoords', qso, result};
    }
    if (result.status === 'not-found') return {kind: 'fallback', qso, result};
    if (/session|timeout|invalid|limit/i.test(result.error || '')) {
        // 会话失效说明手里的 key 已经不能用，标掉让路由改走降级链。
        if (/session|invalid|limit/i.test(result.error || '')) invalidateSession();
        return {kind: 'sessionError', error: result.error, result};
    }
    return {kind: 'fallback', qso, result};
}

/** QRZ callsign metadata lookup used by the OP view's call sanity check. */
function lookupQuery(call, key) {
    const target = String(call || '').trim().toUpperCase();
    if (!target || !key) return null;
    return {
        url: 'https://xmldata.qrz.com/xml/current/?s=' + encodeURIComponent(key) +
            ';callsign=' + encodeURIComponent(target),
        headers: {'User-Agent': 'dx-compass/1.0'}
    };
}

/** Parse one QRZ lookup without touching any QSO row; cache it for the map side. */
function parseLookup(payload, call) {
    const result = normalizeLookup(payload);
    const target = call || (result.status === 'found' && result.callsign.call) || '';
    rememberLookup(target, result);
    return result;
}

function parseKey(payload) {
    const db = payload && payload.QRZDatabase;
    const sess = db && db.Session && db.Session[0];
    if (sess) {
        const key = txt(sess.Key && sess.Key[0]);
        const error = txt(sess.Error && sess.Error[0]);
        if (key) {
            noteLoginOk();
            return {key, expire: txt(sess.SubExp && sess.SubExp[0]), error: ''};
        }
        noteLoginFail(error || 'login failed');
        return {key: null, expire: null, error: error || 'login failed'};
    }
    /* 拿不到 Session 节点通常是网络或对端异常，同样按失败计入退避，
     * 否则密码被改错的账号会每 5 分钟撞一次 QRZ 的登录接口。 */
    noteLoginFail('no session in QRZ login response');
    return {key: null, expire: null, error: ''};
}

/*
 * 登录退避：账号密码错了、订阅到期了或者 QRZ 侧异常时，Node-RED 的重连定时器
 * 会一遍遍撞同一个接口，既没用也可能被对端封。这里按失败次数指数退避
 * （1 → 5 → 30 分钟封顶），期间 flow 侧的登录节点直接跳过，降级链照常用 S2→S5。
 * 只记一个全站共用的状态：整个部署只有一个 QRZ 账号。
 */
const LOGIN_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000];
const loginState = {fails: 0, retryAt: 0, error: ''};
let sessionValid = false;

function stamp(now) {
    return isFinite(Number(now)) ? Number(now) : Date.now();
}

/** 记录一次登录失败，退避窗口按次数递增（超出表长就停在封顶的 30 分钟）。 */
function noteLoginFail(error, now) {
    const at = stamp(now);
    loginState.fails += 1;
    const wait = LOGIN_BACKOFF_MS[Math.min(loginState.fails - 1, LOGIN_BACKOFF_MS.length - 1)];
    loginState.retryAt = at + wait;
    loginState.error = String(error || '').slice(0, 160);
    sessionValid = false;
    return loginStatus(at);
}

/** 登录成功即清零，下次再出问题从头开始退避。 */
function noteLoginOk(now) {
    loginState.fails = 0;
    loginState.retryAt = 0;
    loginState.error = '';
    sessionValid = true;
    return loginStatus(stamp(now));
}

/** 清空凭据或更换账号时重置登录失败元数据，避免旧错误继续显示。 */
function resetLoginState() {
    loginState.fails = 0;
    loginState.retryAt = 0;
    loginState.error = '';
    sessionValid = false;
}

/** 查询接口回报会话失效：key 已经不能用，等下一轮登录，但不动退避计数。 */
function invalidateSession() {
    sessionValid = false;
}

/** 现在是否该跳过登录尝试；到点的这一次要放行，否则永远出不去退避。 */
function loginBlocked(now) {
    return loginState.retryAt > stamp(now);
}

function loginStatus(now) {
    const at = stamp(now);
    return {
        fails: loginState.fails,
        retryAt: loginState.retryAt ? new Date(loginState.retryAt).toISOString() : null,
        blocked: loginBlocked(at),
        waitMs: Math.max(0, loginState.retryAt - at),
        error: loginState.error,
        sessionValid
    };
}

module.exports = {
    txt, coordsFor, classify, callsignQuery, login,
    parseResult, parseKey, lookupQuery, parseLookup, cachedLookup, waitForLookup,
    applyCached, primeCache, upsertSql,
    noteLoginFail, noteLoginOk, loginBlocked, loginStatus, invalidateSession, resetLoginState
};
