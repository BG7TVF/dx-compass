'use strict';

/**
 * QSO 外部同步的门面（lib/index.js 的 dx.sync 指向这里）。
 *
 * flow.json 里的 function 节点只允许是薄适配器，所以所有「编排 + 校验 + 组装响应」
 * 都收在这里：节点只做 `dx.sync.api.xxx(...)`，把返回的 SQL 交给 sqlite 节点执行。
 * 状态机与调度在 engine.js，SQL 文本在 storage/sync-sql.js，报文在 uploaders.js。
 */

const config = require('./config.js');
const catalog = config.catalog;
const engine = require('./engine.js');
const adif = require('./adif.js');
const http = require('./http.js');
const lotw = require('./lotw.js');
const probe = require('./probe.js');
const uploaders = require('./uploaders.js');
const syncSql = require('../storage/sync-sql.js');
const history = require('../storage/history-sql.js');

const MIN_TICK_SEC = 10;

function stamp(global, key) {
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
    } catch (e) { /* 单元测试没有 context */ }
}

function bad(error, extra) {
    return {statusCode: 400, payload: Object.assign({ok: false, error: error}, extra || {})};
}

/** 站点设置（myCall / grid / contestName…）——薄节点不该重复这套取值。 */
function settingsOf(global) {
    try {
        const dx = global.get('dx');
        const got = dx && dx.settings ? dx.settings.get(global) : null;
        return (got && got.settings) || {};
    } catch (e) {
        return {};
    }
}

function contextOf(global) {
    return {global, settings: settingsOf(global), log: () => {}};
}

/** 某平台的生效目标配置（合并了目录默认值）。 */
function targetOf(provider) {
    if (!catalog.byId(provider)) return null;
    return config.read().targets[provider] || catalog.defaultTarget(provider);
}

const api = {};

/**
 * 把多条语句拼成一份能交给 sqlite 节点（batch 模式 = db.exec）跑的脚本。
 * sync-sql 生成的语句不带结尾分号，history 的带，统一去掉再分隔，
 * 否则两条会粘成一条非法语句。
 */
function scriptSql(parts) {
    const list = [];
    for (const part of parts) {
        const text = String(part || '').trim().replace(/;+$/, '');
        if (text) list.push(text);
    }
    return list.length ? list.join('; ') + ';' : '';
}

/**
 * 推送结果入黑匣子（system_events）。
 *
 * qso_sync 一行只是「某条 QSO 在某平台的最新状态」，重试会把上一次的失败原因冲掉；
 * 所以每批另外留一行记录：这批传了哪些呼号、成功/失败/熔断/跳过各多少、错在哪。
 * 外部站拒绝的理由（例如 Club Log 的 duplicate、LoTW 的呼号未注册）只有这里留得住。
 */
function uploadEventSql(provider, result, rows, at) {
    const byId = new Map();
    for (const row of rows) byId.set(Number(row.id), row);
    const tag = item => {
        const row = byId.get(Number(item.id)) || {};
        const call = String(row.call || '').toUpperCase() || ('#' + item.id);
        return [call, row.band, row.mode].filter(Boolean).join(' ');
    };
    const calls = [];
    const errors = [];
    let blocked = 0;
    let skipped = 0;
    for (const item of result.results || []) {
        if (item.status === 'ok') calls.push(tag(item));
        else if (item.status === 'skipped') skipped++;
        else {
            if (item.status === 'blocked') blocked++;
            errors.push({qso: tag(item), status: item.status, error: String(item.error || '').slice(0, 200)});
        }
    }
    const detail = {
        sent: (result.results || []).length, ok: calls.length,
        failed: errors.length - blocked, blocked, skipped,
        calls: calls.slice(0, 25), errors: errors.slice(0, 10)
    };
    /* 平台整批回执（LoTW 只有一行 .UPLMESSAGE.，逐条 error 里装不下）。 */
    if (result.note) detail.note = String(result.note).slice(0, 260);
    if (result.block) detail.block = String(result.block.reason || 'blocked').slice(0, 200);
    return history.systemEventInsert({
        ts: at, kind: 'sync-upload', source: 'sync', subject: provider,
        severity: result.block ? 'error' : (errors.length ? 'warn' : 'info'),
        detail
    }) || '';
}

/** 手动改队列的动作留痕：重置、标记已上传这类动作事后要能查到是何时谁触发的。 */
function actionEventSql(action, provider, extra) {
    return history.systemEventInsert({
        ts: engine.nowIso(), kind: 'sync-action', source: 'sync', subject: provider || 'all',
        severity: action === 'clear' || action === 'reset' ? 'warn' : 'info',
        detail: Object.assign({action}, extra || {})
    }) || '';
}

/**
 * tick 门：inject 的周期是写死的，tickSec 由这里生效（未到间隔不发 SQL）。
 * @returns {object|null} null = 本轮什么都不做
 */
api.tickGate = function tickGate(global) {
    const doc = config.read();
    if (!doc.global.enabled) return null;
    const interval = Math.max(MIN_TICK_SEC, Number(doc.global.tickSec) || MIN_TICK_SEC) * 1000;
    const at = Date.parse(String(stamp(global, 'syncTickAt').at || ''));
    const now = Date.now();
    if (Number.isFinite(at) && now - at < interval) return null;
    putStamp(global, 'syncTickAt', {at: new Date(now).toISOString()});
    return {doc, at: engine.nowIso()};
};

/** 建表 SQL（幂等）：同步关掉时也要跑一次，否则读统计的接口会失败。 */
api.ensureSql = function ensureSql() {
    return syncSql.ensureSql();
};

/** 本轮入队 SQL（没有启用的平台就返回 ''，节点据此短路）。 */
api.enqueueSql = function enqueueSql(global) {
    const ctx = contextOf(global);
    const plan = engine.plan(ctx);
    if (!plan.enqueue.length) return '';
    putStamp(global, 'syncPlan', {at: plan.at, providers: plan.enqueue.map(x => x.provider)});
    return syncSql.enqueueSql(plan.enqueue, plan.at);
};

/** 本轮真正要推的平台：[{provider, limit}]，一个平台一条消息。 */
api.dueList = function dueList(global) {
    const plan = engine.plan(contextOf(global));
    return plan.due.map(item => ({provider: item.provider, limit: item.limit, reason: item.reason}));
};

/** 取某平台的待推 QSO SQL。 */
api.pendingSql = function pendingSql(global, provider, limit) {
    const doc = config.read();
    const target = doc.targets[provider] || catalog.defaultTarget(provider);
    return syncSql.pendingSql(provider, target, limit, engine.nowIso());
};

/**
 * 推送一批并生成回写 SQL。外部站慢/挂不影响本函数返回：结果一律落库。
 * @returns {{sent:boolean, sql:string, ok:number, failed:number, blocked:string|null}}
 */
api.dispatch = async function dispatch(global, provider, rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!syncSql.ident(provider) || !list.length) return {sent: false, sql: '', ok: 0, failed: 0, blocked: null};
    const result = await engine.dispatch(contextOf(global), provider, list);
    engine.consumeRun(global, provider);
    engine.markFlushed(global, provider);
    let ok = 0;
    let failed = 0;
    for (const item of result.results) {
        if (item.status === 'ok') ok++;
        else if (item.status === 'failed' || item.status === 'blocked') failed++;
    }
    const at = engine.nowIso();
    return {
        sent: result.results.length > 0,
        // 状态回写与结果留痕同一批执行：外部站的答复既然已经拿到，就不该有只记一半的可能。
        sql: scriptSql([syncSql.commitSql(result.results, at), uploadEventSql(provider, result, list, at)]),
        ok,
        failed,
        blocked: result.block ? String(result.block.reason || 'blocked') : null
    };
};

/** 汇总统计 SQL（tick 尾与 GET /api/sync/status 共用）。 */
api.summarySql = function summarySql() {
    return syncSql.summarySql();
};

/** 把统计行组装成浏览器视图，并写进 global 供节点状态显示。 */
api.rememberStatus = function rememberStatus(global, rows) {
    const view = withCertificates(engine.status(contextOf(global), rows), global);
    putStamp(global, 'syncSummary', view);
    return view;
};

api.statusView = function statusView(global, rows) {
    return withCertificates(engine.status(contextOf(global), Array.isArray(rows) ? rows : []), global);
};

/**
 * 给需要证书的平台挂上证书摘要（呼号/序列号/有效期），供设置页显示徽章。
 * 每个 tick 都会走这里，所以按「密文没变」缓存，避免反复解析 PEM。
 */
const certCache = new Map();
function withCertificates(view, global) {
    if (!view || !Array.isArray(view.providers)) return view;
    const doc = config.read();
    for (const p of view.providers) {
        if (!p.signed) continue;
        const pem = String((doc.secrets[p.id] || {}).cert || '');
        let info = pem ? null : {imported: false};
        if (pem) {
            const hit = certCache.get(p.id);
            if (hit && hit.pem === pem) info = hit.info;
            else {
                info = uploaders[p.id] && uploaders[p.id].cert
                    ? uploaders[p.id].cert({target: doc.targets[p.id], secrets: doc.secrets[p.id] || {}})
                    : {imported: false};
                certCache.set(p.id, {pem, info});
            }
        } else if (certCache.has(p.id)) certCache.delete(p.id);
        p.cert = info || {imported: false};
    }
    return view;
};

/** POST /api/sync/config：只改开关与普通字段，口令走 /api/sync/credentials。
 *  必填只在平台启用时校验：关闭状态允许先选上传方式、暂不填凭据。 */
api.saveConfig = function saveConfig(global, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('invalid-body');
    const targets = body.targets && typeof body.targets === 'object' ? body.targets : {};
    const doc = config.read();
    for (const id of Object.keys(targets)) {
        const known = catalog.byId(id);
        if (!known) continue;
        const merged = catalog.mergeTarget(id, targets[id], doc.targets[id]);
        if (!merged.enabled) continue;
        const bag = doc.secrets[id] || {};
        for (const f of known.fields) {
            if (!f.required) continue;
            /* 密钥类字段不在请求体里，读已保存的密钥袋：启用但未配置同样拒绝。 */
            const present = f.secret
                ? !!String(bag[f.key] || '').trim()
                : !!String((merged.values || {})[f.key] || '').trim();
            if (!present) {
                return bad('required-missing', {fields: [f.key]});
            }
        }
    }
    config.saveTargets(body);
    return {payload: config.publicView()};
};

/**
 * POST /api/sync/test：按平台上真实上传用的方式探测地址 / API key / 账号口令。
 * body 里可以带当前表单还没保存的 values / secrets，只用于这次探测，不落盘。
 */
api.testProvider = async function testProvider(global, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('invalid-body');
    const provider = String(body.provider || '');
    if (!catalog.byId(provider)) return bad('unknown-provider');
    const overrides = {
        values: body.values && typeof body.values === 'object' ? body.values : {},
        secrets: body.secrets && typeof body.secrets === 'object' ? body.secrets : {}
    };
    return {payload: await probe.run(provider, overrides)};
};

/** POST /api/sync/credentials：空串 = 清除该项，同时解除该平台的熔断。 */
api.saveCredentials = function saveCredentials(global, body) {
    if (!body || typeof body !== 'object') return bad('invalid-body');
    const provider = String(body.provider || '');
    if (!catalog.byId(provider)) return bad('unknown-provider');
    const values = Object.assign({}, body.values && typeof body.values === 'object' ? body.values : {});
    /* 证书只能由 /api/sync/certificate 写入（服务端负责解 .p12），这里只允许清空。 */
    if (catalog.secretKeys(provider).includes('cert')) {
        if (String(values.cert == null ? '' : values.cert).trim()) {
            return bad('证书请在「导入证书」处上传 .p12 文件');
        }
        values.cert = '';
    }
    const result = config.saveSecrets(provider, values);
    if (!result.ok) return bad(result.error);
    if (result.cleared.length) engine.clearBlock(global, provider);
    return {payload: Object.assign({provider}, config.publicView().secrets[provider] || {})};
};

/**
 * POST /api/sync/certificate：导入 LoTW 呼号证书（PKCS#12 .p12）。
 * body = {provider:'lotw', p12:'<base64/dataURL/PEM>', passphrase:'导出时设的口令'}
 * 服务端解析成 PEM 束后写入 0600 的 secrets；原始 p12 与口令都不落盘、也不回传浏览器。
 * multipart 直传 File 时也支持（body.file 是 Node-RED 的 buffer）。
 */
api.importCertificate = function importCertificate(global, body) {
    if (!body || typeof body !== 'object') return bad('invalid-body');
    const provider = String(body.provider || 'lotw');
    const known = catalog.byId(provider);
    if (!known) return bad('unknown-provider');
    if (!known.signed) return bad('该平台不需要证书');
    let buf = null;
    if (Buffer.isBuffer(body.file)) buf = body.file;
    else if (body.file && body.file.data) buf = Buffer.from(body.data);
    const text = String(body.p12 || body.base64 || '');
    if ((!buf || !buf.length) && text) {
        const stripped = text.replace(/^data:[^,]+,/i, '');
        buf = /^-----BEGIN/i.test(stripped)
            ? Buffer.from(stripped, 'utf8')
            : Buffer.from(stripped, 'base64');
    }
    if (!buf || !buf.length) return bad('没有收到证书文件');
    const parsed = lotw.importPkcs12(buf, String(body.passphrase || ''));
    if (!parsed.ok) return bad(parsed.error || '证书解析失败');
    const saved = config.saveSecrets(provider, {cert: parsed.certPem + parsed.keyPem});
    if (!saved.ok) return bad(saved.error);
    const usable = lotw.certUsable(parsed);
    engine.clearBlock(global, provider);
    return {
        payload: {
            action: 'certificate', provider, ok: true, configured: true,
            callsign: parsed.callsign, dxcc: parsed.dxcc, serial: parsed.serial,
            notBefore: parsed.notBefore, notAfter: parsed.notAfter,
            qsoStart: parsed.qsoStart, qsoEnd: parsed.qsoEnd, bits: parsed.bits,
            usable: usable.usable, reason: usable.reason
        }
    };
};

/** 证书摘要（不含私钥），给状态接口和设置页显示「谁的证书、到什么时候」。 */
api.certificateView = function certificateView(global, provider) {
    const id = String(provider || 'lotw');
    if (!catalog.byId(id)) return {imported: false};
    return uploaders[id] && uploaders[id].cert ? uploaders[id].cert(contextOf(global)) : {imported: false};
};

/**
 * POST /api/sync/action：run / unblock / retry / mark / reset。
 * @returns {{payload:object, sql?:string, provider?:string}} sql 交给 sqlite 节点执行
 */
api.action = function action(global, body) {
    const kind = String((body && body.action) || '');
    const provider = String((body && body.provider) || '');
    const single = provider && provider !== 'all' ? provider : '';
    if (single && !catalog.byId(single)) return bad('unknown-provider');
    const now = engine.nowIso();
    if (kind === 'run') {
        const doc = config.read();
        if (!doc.global.enabled) return bad('sync-disabled');
        // 「立即上传」不能对未启用的平台谎报排队成功。
        if (single && !(doc.targets[single] && doc.targets[single].enabled)) return bad('provider-disabled');
        const r = engine.requestRun(global, single || 'all');
        if (!r.ok) return bad(r.error);
        // 手动「立即上传」要绕开 batchSec：清掉上次 flush 的时间戳。
        const last = stamp(global, 'syncLastFlush');
        if (single) delete last[single];
        else putStamp(global, 'syncLastFlush', {});
        return {payload: Object.assign({action: kind}, r)};
    }
    if (kind === 'unblock') {
        const r = engine.clearBlock(global, single || 'all');
        const statements = [];
        for (const id of (single ? [single] : catalog.providerIds())) {
            const sql = syncSql.retrySql(id, now, false);
            if (sql) statements.push(sql);
        }
        // 熔断时间戳可能早已过期，但队列重置仍然生效；只有「清掉了活动熔断」才算 cleared。
        const payload = {action: kind, ok: true, provider: r.provider, clearedBlock: r.ok === true};
        if (single) global.set('syncRun', null);
        return {payload, sql: scriptSql(statements.concat(actionEventSql('unblock', single || 'all',
            {clearedBlock: r.ok === true})))};
    }
    if (kind === 'retry') {
        if (!single) return bad('provider-required');
        const includeSkipped = body.includeSkipped === true;
        engine.clearBlock(global, single);
        return {
            payload: {action: kind, provider: single, ok: true},
            sql: scriptSql([syncSql.retrySql(single, now, includeSkipped),
                actionEventSql('retry', single, {includeSkipped})])
        };
    }
    if (kind === 'mark') {
        if (!single) return bad('provider-required');
        const includeSkipped = body.includeSkipped === true;
        return {
            payload: {action: kind, provider: single, ok: true},
            sql: scriptSql([syncSql.markUploadedSql(single, now, includeSkipped),
                actionEventSql('mark', single, {includeSkipped})])
        };
    }
    if (kind === 'reset') {
        if (!single) return bad('provider-required');
        return {
            payload: {action: kind, provider: single, ok: true},
            sql: scriptSql([syncSql.resetProviderSql(single), actionEventSql('reset', single)])
        };
    }
    if (kind === 'clear') {
        if (!single) return bad('provider-required');
        const r = config.clearProvider(single);
        if (!r.ok) return bad(r.error);
        engine.clearBlock(global, single);
        return {
            payload: Object.assign({action: kind}, r),
            sql: scriptSql([syncSql.resetProviderSql(single), actionEventSql('clear', single)])
        };
    }
    return bad('unknown-action');
};

/** POST /api/sync/export：给出取数 SQL（body.scope=pending 时只导该平台未上传的）。 */
api.exportSql = function exportSql(global, body) {
    const provider = String((body && body.provider) || '');
    const scope = String((body && body.scope) || 'all');
    const limit = Math.max(1, Math.min(50000, Number(body && body.limit) || 5000));
    const target = targetOf(provider);
    const parts = [syncSql.exportFilter(Object.assign({}, target || {}, {
        from: String((body && body.from) || '') || (target && target.from) || ''
    }))];
    if (scope === 'pending') {
        const clause = syncSql.pendingClause(provider);
        if (!clause) return '';
        parts.push(clause);
    }
    return syncSql.exportSql(parts.filter(Boolean).join(' AND '), limit);
};

/** 把导出的行序列化成 ADIF 文本。 */
api.exportAdif = function exportAdif(global, rows, body) {
    const provider = String((body && body.provider) || '');
    const opts = engine.adifOptions(
        {global, settings: settingsOf(global), doc: config.read()}, provider || 'clublog');
    const list = Array.isArray(rows) ? rows : [];
    /* format=tq8：直接导出已签名的 LoTW 上传文件（本机不联网也能拿到成品）。 */
    if (String((body && body.format) || '') === 'tq8') {
        const id = provider && catalog.byId(provider) ? provider : 'lotw';
        const got = uploaders[id] && uploaders[id].tq8
            ? uploaders[id].tq8({
                target: config.read().targets[id] || catalog.defaultTarget(id),
                secrets: config.read().secrets[id] || {},
                settings: settingsOf(global), adifLib: adif, adif: opts
            }, list)
            : {error: '该平台不支持 TQ8'};
        if (!got.tq8) return {ok: false, error: got.error || 'TQ8 生成失败'};
        return {
            ok: true, count: got.signed, skipped: got.skipped,
            filename: 'dxcompass-lotw-' + (got.callsign || 'QSO') + '-' +
                engine.nowIso().slice(0, 19).replace(/[:T]/g, '') + '.tq8',
            text: got.tq8
        };
    }
    const text = adif.serialize(list, Object.assign({}, opts, {
        extraHeader: provider ? 'Uploaded via DX-Compass (' + provider + ')' : ''
    }));
    return {
        ok: true,
        count: list.length,
        filename: 'dxcompass-' + (provider || 'all') + '-' +
            engine.nowIso().slice(0, 19).replace(/[:T]/g, '') + '.adi',
        text
    };
};

module.exports = {
    catalog,
    config,
    engine,
    adif,
    http,
    lotw,
    uploaders,
    syncSql,
    api,
    plan: engine.plan,
    dispatch: engine.dispatch,
    status: engine.status,
    nowIso: engine.nowIso
};
