'use strict';

const schema = require('../../public/shared/settings/schema.js');
const logger = require('../logger');
const derive = require('../qsos/derive.js');
const callbooks = require('../qsos/callbooks.js');
const qrz = require('../qsos/qrz.js');

const DOMAIN_KEYS = new Set(schema.DOMAINS.map(d => d.key));

/*
 * 竞赛画像不再可配：组别 / 功率组别 / 允许模式 / 多人台角色
 * 全部由 lib/qsos/derive 从 N1MM 报文派生，在这里统一叠加到设置出口，
 * 服务端规则引擎（runtime）与设置页（get）因此看到同一套数值。
 * 允许波段不平铺，随 contestProfile.bands 给出（设置页只读块读的是这个）。
 * 发射功率不在这里下发：可通研判用的 50W 说的是邻台与远方台的标称假设，
 * 由 lib/analysis/paths.js 自己持有；本台的功率组别走 powerClass。
 */
function applyProfile(settings, global) {
    let profile = null;
    try { profile = derive.profile(global); } catch (e) { profile = null; }
    if (!profile) return settings;
    settings.powerClass = profile.powerClass;
    settings.category = profile.category;
    settings.contestModes = profile.contestModes;
    settings.msRole = profile.msRole;
    settings.contestProfile = profile;
    return settings;
}

function isPlain(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function logWarnings(scope, warnings) {
    if (!warnings || !warnings.length) return;
    logger.warn(`[settings] ${scope}: ${warnings.slice(0, 20).join(' | ')}`);
}

function nextRev(base) {
    const current = isPlain(base) && Number.isInteger(base._rev) ? base._rev : 0;
    return current + 1;
}

/** Browser-local keys must never be persisted or broadcast server-side. */
function stripLocalOnly(settings) {
    for (const field of schema.FIELDS) {
        if (field.storage !== 'shared') delete settings[field.key];
    }
    return settings;
}

function get(global) {
    const stored = global.get('uiSettings');
    if (!stored || typeof stored !== 'object') return {settings: null};
    const result = schema.sanitize(stored);
    logger.setLevel(result.settings.logLevel);
    logWarnings('read', result.warnings);
    return {settings: applyProfile(stripLocalOnly(result.settings), global)};
}

function save(global, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return {statusCode: 400, payload: {success: false, error: 'invalid settings body'}};
    }
    const isPatch = isPlain(body.__patch);
    const patch = isPatch ? body.__patch : body;
    const current = global.get('uiSettings');
    const base = isPlain(current) ? current : {};
    const merged = schema.mergeDeep(base, patch);
    delete merged.__patch;
    delete merged.__domain;

    const result = schema.sanitize(merged);
    const settings = stripLocalOnly(result.settings);
    settings._rev = nextRev(base);
    global.set('uiSettings', settings);
    // 本台呼号变了要重新回填历史 SPOT：只靠启动时的 init 会漏掉运行中改呼号。
    const beforeCall = String((isPlain(base) && base.myCall) || '').trim().toUpperCase();
    const afterCall = String(settings.myCall || '').trim().toUpperCase();
    if (afterCall && afterCall !== beforeCall) {
        global.set('pendingMyCallBackfill', {call: afterCall, attempts: 0, next_ms: 0});
    }
    logger.setLevel(settings.logLevel);
    logWarnings('save', result.warnings);

    /* 回包与广播都带上派生画像，但落库的 uiSettings 仍然只有可配项，
     * 避免派生值被写进配置存储。 */
    const echoed = applyProfile(Object.assign({}, settings), global);
    return {
        payload: {
            success: true,
            partial: isPatch,
            settings: echoed,
            rev: settings._rev,
            warnings: result.warnings,
            rejected: result.rejected
        },
        broadcast: {type: 'settings', settings: echoed, rev: settings._rev},
        warnings: result.warnings
    };
}

/** Reset one domain (or all) to schema defaults and broadcast the result. */
function resetDomain(global, domain, body) {
    const target = String(domain || (body && body.domain) || '').trim();
    if (target !== 'all' && !DOMAIN_KEYS.has(target)) {
        return {
            statusCode: 400,
            payload: {success: false, error: `unknown settings domain: ${target || '(empty)'}`}
        };
    }
    const current = global.get('uiSettings');
    const base = isPlain(current) ? current : {};
    const settings = target === 'all'
        ? schema.defaultSettings()
        : schema.sanitize(schema.mergeDeep(base, schema.defaultsForDomain(target))).settings;
    stripLocalOnly(settings);
    settings._rev = nextRev(base);
    global.set('uiSettings', settings);

    const echoed = applyProfile(Object.assign({}, settings), global);
    return {
        payload: {success: true, domain: target, settings: echoed, rev: settings._rev},
        broadcast: {type: 'settings', settings: echoed, rev: settings._rev}
    };
}

/** Sanitize an already-read settings bag; never throws and always fills defaults. */
function effective(stored) {
    if (!isPlain(stored)) return schema.defaultSettings();
    try {
        return schema.sanitize(stored).settings;
    } catch (e) {
        return schema.defaultSettings();
    }
}

/** Effective settings for runtime consumers; never throws and always fills defaults. */
function runtime(global) {
    let stored = null;
    try { stored = global.get('uiSettings'); } catch (e) { stored = null; }
    /* Async context mocks (tests, custom hosts) hand back a promise: fall back
     * to defaults rather than treating the promise as the settings object. */
    if (stored && typeof stored.then === 'function') return schema.defaultSettings();
    const settings = effective(stored);
    /* 比赛名称不再在设置页手工填写：由 N1MM 报文（Score/ContactInfo）写入
     * global.lastContest，运行期叠加进来，标题倒计时与建议引擎沿用 settings.contestName。 */
    let liveContest = '';
    try { liveContest = String(global.get('lastContest') || '').trim(); } catch (e) { liveContest = ''; }
    if (liveContest) settings.contestName = liveContest;
    return applyProfile(settings, global);
}

function getCallsigns(global) {
    return global.get('monitoredCalls') || [];
}

function saveCallsigns(global, input) {
    let calls = input;
    if (typeof calls === 'string') {
        try { calls = JSON.parse(calls); }
        catch (e) { calls = calls.split(',').map(c => c.trim()).filter(Boolean); }
    }
    if (!Array.isArray(calls)) calls = [];
    const limit = runtime(global).maxCallsigns;
    calls = calls.map(c => String(c).toUpperCase().trim()).filter(Boolean).slice(0, limit);
    const prev = (global.get('monitoredCalls') || []).map(c => String(c).toUpperCase());
    const fresh = calls.filter(c => !prev.includes(c));
    global.set('monitoredCalls', calls);
    return {calls, fresh, payload: {success: true, calls, backfill: fresh}};
}

function saveQrz(flow, body) {
    body = body || {};
    const user = String(body.username || '').trim();
    const pass = String(body.password || '').trim();
    const hqUser = String(body.hamqthUser || '').trim();
    const hqPass = String(body.hamqthPass || '').trim();
    /* 两组凭据互相独立，设置页也是两张卡片各存各的：
     * 只提交出现过的字段，避免「保存 HamQTH」把 QRZ 账号顺手清空。
     * 同一组里用户名与口令必须成对（都填或都留空=清除）。 */
    const hasQrz = body.username !== undefined || body.password !== undefined;
    const hasHq = body.hamqthUser !== undefined || body.hamqthPass !== undefined;
    if (!hasQrz && !hasHq) {
        return {statusCode: 400, payload: {ok: false, error: 'username and password required'}};
    }
    if (hasQrz && ((user && !pass) || (pass && !user))) {
        return {statusCode: 400, payload: {ok: false, error: 'QRZ username and password must be saved together'}};
    }
    if (hasHq && ((hqUser && !hqPass) || (hqPass && !hqUser))) {
        return {statusCode: 400, payload: {ok: false, error: 'HamQTH username and password must be saved together'}};
    }
    if (hasQrz) {
        flow.set('qrzuser', user || null);
        flow.set('qrzpass', pass || null);
        /* 换账号、换口令或清空都让旧会话作废；清空时连过期时间一起清掉，
         * 避免只剩 qrzkey 时页面误显示「已登录」。 */
        flow.set('qrzkey', null);
        if (!user) {
            flow.set('qrzkeyexpire', null);
            /* 清空凭据时连同失败计数、退避和最后错误一起归零。 */
            qrz.resetLoginState();
            callbooks.resetSession();
        }
    }
    // HamQTH 的 session id 跟着账号走，换账号就作废，由 callbooks 侧重新握手。
    // 会话缓存在 callbooks 模块内存里（不是 flow 变量），必须直接调它作废。
    if (hasHq) {
        flow.set('hamqthuser', hqUser || null);
        flow.set('hamqthpass', hqPass || null);
        callbooks.resetSession();
    }
    return {
        payload: {
            ok: true,
            configured: !!(flow.get('qrzuser') && flow.get('qrzpass')),
            hamqthConfigured: !!(flow.get('hamqthuser') && flow.get('hamqthpass')),
            username: flow.get('qrzuser') || '',
            hamqthUsername: flow.get('hamqthuser') || ''
        },
        login: hasQrz && !!user && !!pass
    };
}

function qrzState(flow) {
    const login = qrz.loginStatus();
    /* 状态以实际可用配置为准：账号或口令缺失时不算已配置，也不再报告会话。 */
    const user = flow.get('qrzuser') || '';
    const pass = flow.get('qrzpass') || '';
    const configured = !!(user && pass);
    return {
        configured,
        username: user,
        session: configured && !!flow.get('qrzkey'),
        sessionExpire: configured ? (flow.get('qrzkeyexpire') || '') : '',
        loginBlocked: configured && !!login.blocked,
        loginError: configured ? (login.error || '') : '',
        loginRetryAt: configured ? (login.retryAt || null) : null,
        hamqthConfigured: !!(flow.get('hamqthuser') && flow.get('hamqthpass')),
        hamqthUsername: flow.get('hamqthuser') || '',
        hamqthSession: callbooks.status().hamqthSession,
        hamqthLoginFailed: callbooks.status().hamqthLoginFailed,
        hamqthLoginError: callbooks.status().hamqthLoginError
    };
}

function reset(global, flow) {
    global.set('recording', {active: false, manual: false, startedAt: null, schedule: null});
    // 采集/监听固定常开：恢复出厂设置也不会关闭采集。
    global.set('monitoring', true);
    global.set('monitorClients', {});
    global.set('uiSettings', null);
    flow.set('lastSpotId', 0);
    flow.set('seenIds', {});
    flow.set('dedupKeys', {});
    global.set('radioState', null);
    global.set('radioStates', {});
    global.set('operatorSessions', {});
    // 操作员记录（换人历史）也属运行态：全部重置须一并清空，否则记录页仍显示旧名单。
    global.set('operatorHistory', []);
    global.set('scoreState', null);
    /* 席位识别：计算机名称/电台型号就存在这里。localfilesystem 上下文跨重启持久化，
     * 不重置的话点完「全部重置」席位卡片仍显示旧的 ComputerName / RadioName。 */
    global.set('seatRegistry', {});
    global.set('seatSources', {});
    global.set('seatUnidentified', {});
    global.set('seatHistory', []);
    /* 设备/链路运行态：旋转器角度、频率、TX 判定、塔按住、频率认领、频段联动、
     * 写租约都来自设备实时上报，重置后一律回到「无上报」的空态。 */
    global.set('deviceRuntime', {});
    global.set('deviceLeases', {});
    global.set('txRuntime', {});
    global.set('deviceTowerHolds', {});
    global.set('frequencyClaims', {});
    global.set('bandLink', {version: 1, seats: {}});
    // 比赛名称由 N1MM 报文写入，重置后连同待回填的呼号一并清空。
    global.set('lastContest', '');
    global.set('pendingMyCallBackfill', null);
    // 建议引擎的告警冷却也属运行态。
    global.set('adviceCooldown', {});
    /* 传播采集缓存（global）：清空后页面回到「无采集值」，由 30s 采集链自愈补回，
     * 同时让 propFlatPrev 失效，下一轮采集重新作为基线写入黑匣子历史。 */
    global.set('propData', null);
    global.set('propGeo', null);
    global.set('propFlatPrev', null);
    flow.set('qrzuser', null);
    flow.set('qrzpass', null);
    flow.set('qrzkey', null);
    flow.set('qrzkeyexpire', null);
}

module.exports = {
    get,
    save,
    resetDomain,
    getCallsigns,
    saveCallsigns,
    saveQrz,
    qrzState,
    reset,
    runtime,
    effective,
    schema
};
