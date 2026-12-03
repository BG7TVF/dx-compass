'use strict';

const schema = require('../../public/shared/settings/schema.js');
const logger = require('../logger');

const DOMAIN_KEYS = new Set(schema.DOMAINS.map(d => d.key));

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
    return {settings: stripLocalOnly(result.settings)};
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

    return {
        payload: {
            success: true,
            partial: isPatch,
            settings,
            rev: settings._rev,
            warnings: result.warnings,
            rejected: result.rejected
        },
        broadcast: {type: 'settings', settings, rev: settings._rev},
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

    return {
        payload: {success: true, domain: target, settings, rev: settings._rev},
        broadcast: {type: 'settings', settings, rev: settings._rev}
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
    return settings;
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
    if (!user || !pass) {
        return {statusCode: 400, payload: {ok: false, error: 'username and password required'}};
    }
    flow.set('qrzuser', user);
    flow.set('qrzpass', pass);
    flow.set('qrzkey', null);
    return {payload: {ok: true, configured: true}, login: true};
}

function qrzState(flow) {
    return {
        configured: !!flow.get('qrzuser'),
        username: flow.get('qrzuser') || '',
        session: !!flow.get('qrzkey')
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
