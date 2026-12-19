'use strict';

/**
 * 降级链 S4：不依赖 QRZ 订阅的免费 Callbook 客户端。
 *
 * 只两家，都是白名单式的公开接口：
 * - Callook（callook.info）：免注册，但库里只有美国（含 VE 少量）呼号的 QTH，
 *   非美国实体查了也是白费一次请求，所以调用前先按前缀判实体，只放美国过去。
 * - HamQTH（hamqth.com/xml.php）：全球覆盖，但必须自备账号；返回的 session_id
 *   可以在有效期内复用，免得每次查询都要带明文密码（沿用 55 分钟，留出余量）。
 *
 * 两家都按「XML 树里找经纬度，找不到就退回网格反算」的通用方式解析：
 * 字段名大小写和层级在两个服务之间并不一致，逐层硬编码很脆，直接遍历更稳。
 *
 * 外部服务不可用（连续 HTTP 失败）时开熔断 10 分钟，期间不再发请求，
 * 让降级链直接落到 S5，避免网络抖动把每个 QSO 都拖成两次超时。
 */

const {cleanGrid, gridCenter, gridAccuracy} = require('../radio/maidenhead.js');

const BREAKER_THRESHOLD = 3;
const BREAKER_OPEN_MS = 10 * 60 * 1000;
const HAMQTH_SESSION_MS = 55 * 60 * 1000;
const USER_AGENT = 'dx-compass/1.0';

const breaker = {fails: 0, openUntil: 0, lastError: ''};
const hamqthSession = {id: '', at: 0};
/* HamQTH 登录失败状态：与 QRZ 的 loginBlocked 对齐，供设置页显示「登录失败」。
 * 下一次握手成功（拿到 session_id）或换账号时清掉。 */
const hamqthLogin = {failedAt: 0, error: ''};

function stamp(now) {
    return isFinite(Number(now)) ? Number(now) : Date.now();
}

/** 遍历 xml2js 解析出的树，取第一个非空的同名字段（大小写不敏感）。 */
function walk(node, visit) {
    if (Array.isArray(node)) {
        for (const item of node) walk(item, visit);
        return;
    }
    if (!node || typeof node !== 'object') return;
    visit(node);
    for (const key of Object.keys(node)) walk(node[key], visit);
}

function valueOf(raw) {
    if (raw === null || raw === undefined) return '';
    if (Array.isArray(raw)) return valueOf(raw[0]);
    if (typeof raw === 'object') return String(raw._ === undefined ? '' : raw._).trim();
    return String(raw).trim();
}

function fieldOf(node, ...names) {
    const wanted = names.map(name => String(name).toLowerCase());
    let out = '';
    walk(node, obj => {
        if (out) return;
        for (const key of Object.keys(obj)) {
            if (!wanted.includes(key.toLowerCase())) continue;
            const value = valueOf(obj[key]);
            if (value) {
                out = value;
                return;
            }
        }
    });
    return out;
}

/** 服务端明确报错（未知呼号、账号失效等）时不要当成坐标缺失重试。 */
function errorText(payload) {
    return fieldOf(payload, 'error', 'errormessage', 'message');
}

/**
 * 从任意一家 Callbook 的 XML 里取坐标：优先经纬度，其次网格反算。
 * 返回形状与 qrz.coordsFor 一致，便于降级链统一处理。
 */
function parseCoords(payload) {
    const lat = parseFloat(fieldOf(payload, 'latitude', 'lat'));
    const lon = parseFloat(fieldOf(payload, 'longitude', 'long', 'lon', 'lng'));
    if (isFinite(lat) && isFinite(lon) && (lat !== 0 || lon !== 0)
        && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        return {lat, lon, basis: 'latlon', accuracy: 'exact'};
    }
    const grid = cleanGrid(fieldOf(payload, 'grid', 'gridsquare', 'locator'));
    const center = grid ? gridCenter(grid) : null;
    if (center) return {lat: center.lat, lon: center.lon, basis: 'grid', grid, accuracy: gridAccuracy(grid)};
    return null;
}

function parseLookup(provider, payload) {
    const error = errorText(payload);
    if (error && /unknown|not found|no such|invalid|bad|expired/i.test(error)) {
        return {ok: false, reason: error.slice(0, 120)};
    }
    const coords = parseCoords(payload);
    if (!coords) return {ok: false, reason: 'no coords', error};
    return {ok: true, coords, provider};
}

/** 该呼号是否值得查 Callbook：总开关 + 各家自己的适用条件。 */
function providers(call, ctx) {
    const settings = (ctx && ctx.settings) || {};
    if (!settings.callbookS4Enabled) return [];
    if (breakerOpen(ctx && ctx.now)) return [];
    const creds = (ctx && ctx.creds) || {};
    const list = [];
    /* Callook 只有美国库，非美国实体直接跳过。 */
    if (ctx && ctx.usOnly) list.push('callook');
    if (creds.hamqthUser && creds.hamqthPass) list.push('hamqth');
    return list;
}

function request(provider, call, ctx) {
    const target = String(call || '').trim().toUpperCase();
    if (!target) return null;
    const creds = (ctx && ctx.creds) || {};
    if (provider === 'callook') {
        return {
            url: 'https://callook.info/' + encodeURIComponent(target) + '/xml',
            headers: {'User-Agent': USER_AGENT}
        };
    }
    if (provider !== 'hamqth' || !creds.hamqthUser || !creds.hamqthPass) return null;
    const now = stamp(ctx && ctx.now);
    const fresh = hamqthSession.id && now - hamqthSession.at < HAMQTH_SESSION_MS;
    let url = 'https://www.hamqth.com/xml.php?callsign=' + encodeURIComponent(target);
    /* session 还新鲜就复用，避免每次查询都带明文账密。 */
    url += fresh ? '&session_id=' + encodeURIComponent(hamqthSession.id)
        : '&u=' + encodeURIComponent(creds.hamqthUser) + '&p=' + encodeURIComponent(creds.hamqthPass);
    return {url, headers: {'User-Agent': USER_AGENT}};
}

/** HamQTH 返回的 session_id 缓存起来（QRZ 是 4 小时，这里保守取 55 分钟）。 */
function noteLookupResult(provider, payload, now) {
    if (provider !== 'hamqth') return;
    const id = fieldOf(payload, 'sid', 'session_id', 'sessionid');
    if (id) {
        hamqthSession.id = id;
        hamqthSession.at = stamp(now);
        hamqthLogin.failedAt = 0;
        hamqthLogin.error = '';
        return;
    }
    /* HamQTH 用 <error> 说明账号/口令问题（Incorrect password 等）。 */
    const error = errorText(payload);
    if (error && /login|password|username|user name|unauthor|incorrect|invalid/i.test(error)) {
        hamqthLogin.failedAt = stamp(now);
        hamqthLogin.error = error.slice(0, 120);
    }
}

/** 换账号时作废 HamQTH 会话：下一次查询重新用账密握手，不再复用旧 session_id。 */
function resetSession() {
    hamqthSession.id = '';
    hamqthSession.at = 0;
    hamqthLogin.failedAt = 0;
    hamqthLogin.error = '';
}

function breakerOpen(now) {
    return breaker.openUntil > stamp(now);
}

function noteSuccess() {
    breaker.fails = 0;
    breaker.openUntil = 0;
    breaker.lastError = '';
}

/** 连续失败到达阈值才熔断，单次偶发超时不值得关掉整条 S4。 */
function noteFailure(error, now) {
    const at = stamp(now);
    breaker.fails += 1;
    breaker.lastError = String(error || '').slice(0, 120);
    if (breaker.fails >= BREAKER_THRESHOLD) breaker.openUntil = at + BREAKER_OPEN_MS;
    return status(at);
}

function status(now) {
    const at = stamp(now);
    return {
        enabled: true,
        failing: breaker.fails,
        open: breakerOpen(at),
        openUntil: breaker.openUntil ? new Date(breaker.openUntil).toISOString() : null,
        lastError: breaker.lastError,
        hamqthSession: !!(hamqthSession.id && at - hamqthSession.at < HAMQTH_SESSION_MS),
        hamqthLoginFailed: !!hamqthLogin.failedAt,
        hamqthLoginError: hamqthLogin.error
    };
}

module.exports = {
    BREAKER_THRESHOLD, BREAKER_OPEN_MS, HAMQTH_SESSION_MS,
    fieldOf, parseCoords, parseLookup, providers, request,
    noteLookupResult, noteSuccess, noteFailure, resetSession, breakerOpen, status
};
