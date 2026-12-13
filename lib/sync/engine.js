'use strict';

/**
 * 同步引擎：调度判断 + 上传结果记账。
 *
 * 借鉴 Wavelog 的三点，避掉它的历史包袱：
 *   1. 「状态即队列」—— qso_sync 一行就是一个平台的一条 QSO，没有独立 job 表，
 *      新 QSO 由 enqueue 自动补行，删除的 QSO 自动清孤儿，重启/导入后自愈；
 *   2. 失败分三类：可重试(failed + 指数退避)、永久拒绝(skipped)、认证/配额熔断
 *      (blocked，整平台停手直到人工解除)，而不是像 Wavelog 那样用 -1/1/M/N 混写；
 *   3. 不在「保存 QSO」的请求里同步推外部站点，只由 tick 循环推送，外部站慢或挂
 *      了不会拖住录入链路。
 */

const config = require('./config.js');
const catalog = config.catalog;
const adif = require('./adif.js');
const uploaders = require('./uploaders.js');
const syncSql = require('../storage/sync-sql.js');

const MAX_BACKOFF_SEC = 6 * 3600;

const nowIso = () => new Date().toISOString();

function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/** 与 lib/storage/sync-sql.js 的 SIG_EXPR 逐项对应。 */
function sigOf(row) {
    const f = key => String(row && row[key] == null ? '' : row[key]);
    return [f('call'), f('timestamp'), f('band'), f('mode'), f('rst_snt'), f('rst_rcv'), f('exchange')].join('|');
}

function stampOf(global, key) {
    try {
        const raw = global.get(key);
        return raw && typeof raw === 'object' ? raw : {};
    } catch (e) {
        return {};
    }
}

function putStamp(global, key, value) {
    try {
        global.set(key, value);
    } catch (e) { /* context unavailable in unit tests */ }
}

/**
 * ADIF 序列化所需的台站身份信息：平台自身 > 全局同步设置 > 站点设置。
 * 平台里必填的 callsign 就是该账号的本台呼号，所以它优先于全局 stationCallsign；
 * 全局值只给没有呼号字段的接收端（wavelog / 纯导出）兜底。
 */
function adifOptions(ctx, provider) {
    const doc = ctx.doc;
    const target = doc.targets[provider] || catalog.defaultTarget(provider);
    const settings = ctx.settings || {};
    const values = target.values || {};
    const first = value => Array.isArray(value) ? String(value[0] || '') : String(value || '');
    return {
        stationCallsign: String(values.callsign || doc.global.stationCallsign
            || settings.myCall || '').toUpperCase(),
        operator: String(values.operator || doc.global.operator || first(settings.opCalls)
            || settings.myCall || '').toUpperCase(),
        gridsquare: String(values.gridsquare || doc.global.gridsquare || settings.grid || '').toUpperCase(),
        rstSent: String(doc.global.rstSent || '599').trim(),
        rstRcvd: String(doc.global.rstRcvd || '599').trim(),
        sendExchangeComment: !!doc.global.sendExchangeComment,
        sendContestFields: !!doc.global.sendContestFields,
        contestId: String(settings.contestName || values.contestId || '').toUpperCase(),
        programVersion: String(ctx.version || ''),
        provider
    };
}

/**
 * 本轮要做哪些平台。
 * @param {object} ctx {global, settings, version}
 */
function plan(ctx) {
    const doc = config.read();
    const empty = {enabled: !!doc.global.enabled, enqueue: [], due: [], skipped: [], at: nowIso()};
    if (!doc.global.enabled) return empty;
    const last = stampOf(ctx.global, 'syncLastFlush');
    const run = stampOf(ctx.global, 'syncRun');
    const block = stampOf(ctx.global, 'syncBlock');
    const now = Date.now();
    for (const p of catalog.PROVIDERS) {
        const target = doc.targets[p.id];
        if (!target || !target.enabled) continue;
        const ready = catalog.readiness(doc, doc.secrets, p.id);
        if (!ready.ready) {
            empty.skipped.push({provider: p.id, reason: 'credentials', detail: ready.detail || ready.reason});
            continue;
        }
        /* 只导出的平台（LoTW）：入队让待办可见，但永远不自动推。 */
        if (p.exportOnly) {
            empty.enqueue.push({provider: p.id, target});
            continue;
        }
        if (block[p.id]) {
            empty.skipped.push({provider: p.id, reason: 'blocked', detail: String(block[p.id].reason || '')});
            continue;
        }
        /* 入队让「待上传」计数对任何模式都可见；是否真的推由 due 决定。 */
        empty.enqueue.push({provider: p.id, target});
        const requested = !!run[p.id];
        let due = requested;
        if (!due && target.mode === 'realtime') due = true;
        if (!due && target.mode === 'batch') {
            const interval = Math.max(10, num(doc.global.batchSec, 300)) * 1000;
            const at = Date.parse(String(last[p.id] || ''));
            due = !Number.isFinite(at) || now - at >= interval;
        }
        if (!due) continue;
        const inherit = Math.max(1, Math.min(5000, num(doc.global.batchMax, 200)));
        const limit = Math.max(1, Math.min(5000, num(target.batchMax, 0) || inherit));
        empty.due.push({
            provider: p.id, target, limit, reason: requested ? 'manual' : target.mode
        });
    }
    return empty;
}

function buildCtx(ctx, provider) {
    const doc = config.read();
    return {
        provider,
        doc,
        target: doc.targets[provider] || catalog.defaultTarget(provider),
        secrets: doc.secrets[provider] || {},
        settings: ctx.settings || {},
        adif: adifOptions({doc, settings: ctx.settings, version: ctx.version}, provider),
        adifLib: adif,
        nowIso,
        log: ctx.log || (() => {})
    };
}

function retryDelaySec(doc, attempts) {
    const base = Math.max(5, num(doc.global.backoffSec, 120));
    const exp = Math.pow(2, Math.max(0, Math.min(10, attempts - 1)));
    return Math.min(MAX_BACKOFF_SEC, Math.round(base * exp));
}

/**
 * 推送一批（同一平台）。返回可以直接喂给 commitSql 的行。
 * @param {object} ctx {global, settings, version, log}
 * @param {string} provider
 * @param {Array<object>} rows pendingSql 的查询结果
 */
async function dispatch(ctx, provider, rows) {
    const list = Array.isArray(rows) ? rows : [];
    const at = nowIso();
    const doc = config.read();
    const retryMax = Math.max(1, num(doc.global.retryMax, 8));
    if (!list.length) return {results: [], block: null};
    const uploader = uploaders[provider];
    if (!uploader) {
        return {
            results: list.map(row => ({
                id: row.id, provider, status: 'failed', attempts: 1, error: '未实现的平台',
                nextRetryAt: new Date(Date.now() + MAX_BACKOFF_SEC * 1000).toISOString(), syncedAt: '', sig: sigOf(row)
            })),
            block: null
        };
    }
    let pushed;
    try {
        pushed = await uploader.push(buildCtx(ctx, provider), list);
    } catch (e) {
        pushed = {
            results: list.map(row => ({id: row.id, status: 'failed', error: String((e && e.message) || e)})),
            block: null
        };
    }
    const byId = new Map();
    for (const r of (pushed && pushed.results) || []) {
        if (r && r.id != null) byId.set(Number(r.id), r);
    }
    const results = [];
    for (const row of list) {
        const id = Number(row.id);
        const r = byId.get(id) || {status: 'failed', error: '无结果'};
        const prior = Math.max(0, num(row.attempts, 0));
        let status = ['ok', 'failed', 'skipped', 'blocked'].includes(r.status) ? r.status : 'failed';
        const error = String(r.error || '').slice(0, 300);
        let attempts = prior;
        let nextRetryAt = '';
        let syncedAt = String(row.synced_at || '');
        if (status === 'ok') {
            attempts = 0;
            syncedAt = at;
        } else if (status === 'skipped') {
            attempts = prior;
            syncedAt = '';
        } else {
            attempts = prior + 1;
            if (status === 'blocked' || attempts >= retryMax) {
                status = 'blocked';
                attempts = Math.max(attempts, retryMax);
            } else {
                nextRetryAt = new Date(Date.now() + retryDelaySec(doc, attempts) * 1000).toISOString();
            }
        }
        results.push({
            id, provider, status, attempts,
            error: status === 'ok' ? '' : (error || (status === 'skipped' ? '平台永久拒绝' : '')),
            nextRetryAt,
            syncedAt: status === 'ok' ? syncedAt : '',
            sig: sigOf(row)
        });
    }
    if (pushed && pushed.block) {
        const reason = String(pushed.block.reason || '认证或配额被拒').slice(0, 200);
        const block = stampOf(ctx.global, 'syncBlock');
        block[provider] = {at, reason};
        putStamp(ctx.global, 'syncBlock', block);
        for (const item of results) {
            if (item.status === 'failed') {
                item.status = 'blocked';
                item.error = reason;
                item.nextRetryAt = '';
            }
        }
    }
    return {
        results,
        block: (pushed && pushed.block) || null,
        /* 平台级的整批回执文字（LoTW 只有一句 UPLMESSAGE，没有逐条结果），
         * 单条 error 装不下它，交给上层写进 system_events 留痕。 */
        note: String((pushed && pushed.note) || '').slice(0, 300)
    };
}

/** 组合出浏览器需要的完整视图（GET /api/sync/status）。 */
function status(ctx, summaryRows) {
    const doc = config.read();
    const settings = ctx.settings || {};
    const block = stampOf(ctx.global, 'syncBlock');
    const last = stampOf(ctx.global, 'syncLastFlush');
    const counts = {};
    for (const row of summaryRows || []) {
        if (!row || !row.provider) continue;
        counts[row.provider] = {
            pending: num(row.pending, 0), ok: num(row.ok, 0), failed: num(row.failed, 0),
            blocked: num(row.blocked, 0), skipped: num(row.skipped, 0),
            lastOk: String(row.last_ok || ''), lastError: String(row.last_error || ''),
            lastFailAt: String(row.last_fail_at || '')
        };
    }
    const live = {};
    for (const id of catalog.providerIds()) {
        const c = counts[id] || {pending: 0, ok: 0, failed: 0, blocked: 0, skipped: 0, lastOk: '', lastError: ''};
        const b = block[id];
        live[id] = Object.assign({}, c, {
            blockedReason: b ? String(b.reason || '') : '',
            blockedAt: b ? String(b.at || '') : '',
            lastFlush: String(last[id] || '')
        });
    }
    return {
        ok: true,
        version: catalog.SYNC_VERSION,
        enabled: !!doc.global.enabled,
        global: doc.global,
        targets: doc.targets,
        secrets: doc.secrets && Object.fromEntries(Object.keys(doc.secrets)
            .filter(id => Object.keys(doc.secrets[id] || {}).length).map(id => [id, true])),
        providers: catalog.describe(doc, doc.secrets, live),
        summary: counts,
        blocked: Object.fromEntries(Object.keys(block).map(id => [id, block[id]])),
        lastFlush: last,
        readiness: Object.fromEntries(catalog.providerIds()
            .map(id => [id, catalog.readiness(doc, doc.secrets, id)])),
        station: {
            myCall: String(settings.myCall || ''), grid: String(settings.grid || ''),
            contestName: String(settings.contestName || '')
        }
    };
}

function requestRun(global, provider) {
    const run = stampOf(global, 'syncRun');
    if (provider === 'all' || !provider) {
        for (const id of catalog.providerIds()) run[id] = nowIso();
    } else if (catalog.byId(provider)) {
        run[provider] = nowIso();
    } else {
        return {ok: false, error: 'unknown-provider'};
    }
    putStamp(global, 'syncRun', run);
    return {ok: true, queued: Object.keys(run)};
}

function consumeRun(global, provider) {
    const run = stampOf(global, 'syncRun');
    if (!run[provider]) return;
    delete run[provider];
    putStamp(global, 'syncRun', run);
}

function markFlushed(global, provider) {
    const last = stampOf(global, 'syncLastFlush');
    last[provider] = nowIso();
    putStamp(global, 'syncLastFlush', last);
}

function clearBlock(global, provider) {
    const block = stampOf(global, 'syncBlock');
    if (!provider || provider === 'all') {
        putStamp(global, 'syncBlock', {});
        return {ok: true, cleared: Object.keys(block)};
    }
    const had = !!block[provider];
    delete block[provider];
    putStamp(global, 'syncBlock', block);
    return {ok: had, provider};
}

module.exports = {
    nowIso,
    sigOf,
    plan,
    dispatch,
    status,
    adifOptions,
    requestRun,
    consumeRun,
    markFlushed,
    clearBlock,
    retryDelaySec,
    syncSql
};
