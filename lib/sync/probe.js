'use strict';

/**
 * 「在线日志」平台配置测试。
 *
 * 每个平台的测试都走它真实上传用的那条路，只把「写入 QSO」换成不会入库的
 * 空批次 / 查询型请求，因此测的是地址、账号、API key 是否真的被平台接受，
 * 而不是本地猜一遍字段齐不齐：
 *
 *   Club Log   realtime.php 空 ADIF（认证被拒会回 Login rejected / Upload denied）
 *   QRZ        Logbook API ACTION=STATUS（只查 API key 状态，不写日志）
 *   HRDLog     newentry.aspx 空 ADIFData（Unknown user / Invalid token = 凭据错）
 *   eQSL       importADIF.cfm 只带 EQSL_USER / EQSL_PSWD 头，无 QSO 记录
 *   LoTW       本地解析 .p12/PEM 证书并判有效期（LoTW 没有免上传的鉴权接口）
 *   Wavelog    按配置的载荷格式发一份只有头的 ADIF，看地址与鉴权头是否被接受
 *
 * 返回 {ok, provider, name, code, detail}；code 由前端翻译，detail 是平台原话，
 * 用于定位问题（不要把 detail 当成稳定文案）。
 */

const http = require('./http.js');
const adif = require('./adif.js');
const lotw = require('./lotw.js');
const uploaders = require('./uploaders.js');
const config = require('./config.js');

const catalog = config.catalog;
const {AUTH_RE} = uploaders._internal;
const PROGRAM_ID = 'DX-Compass';

function value(target, key) {
    const values = (target && target.values) || {};
    return String(values[key] == null ? '' : values[key]).trim();
}

function secret(secrets, key) {
    return String((secrets && secrets[key]) || '');
}

/** 端点优先级与 uploaders 一致：平台 url 字段 > 目录固定端点；"-" = 不外发。 */
function endpoint(target, fallback) {
    const custom = value(target, 'url');
    if (custom === '-') return '';
    return custom || String((target && target.endpoint) || '').trim() || fallback || '';
}

function snippet(res) {
    const raw = String((res && res.text) || (res && res.error) || '');
    /* 平台偶发返回整页 HTML（维护页 / WAF）：直接显示会撑破卡片，
     * 这里一律剥标签、去实体、压空白；整页 HTML 只留状态码给上层做人话映射。 */
    if (/<(?:!doctype|html|head|body)\b/i.test(raw)) return '';
    const flat = raw.trim();
    /* 平台把错误写成 KEY=VALUE&… 的参数串时不要直出（如 QRZ 的 STATUS=AUTH&REASON=）。 */
    if (flat && /^(?:[A-Za-z_]+=[^&]*(?:&|$))+$/.test(flat)) return '';
    return raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&[a-z#0-9]+;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
}

function done(provider, ok, code, detail) {
    const known = catalog.byId(provider);
    return {
        ok: !!ok,
        provider,
        name: known ? known.name : provider,
        code: ok ? 'ok' : code,
        detail: String(detail == null ? '' : detail).slice(0, 300)
    };
}

function missing(provider, field) {
    /* 字段名不直接回英文：只回字段 key，前端用 i18n 标签渲染，
     * 平台原始响应仍放在 detail 里原样保留。 */
    const out = done(provider, false, 'config', '');
    out.field = String(field || '');
    return out;
}

/** 传输层先分流：连不上、被 401/403 拒绝、地址不存在，含义完全不同。
 * 403 不是「API Key 被拒」，而是平台/WAF 拒绝这次访问（常见于 IP 或地区限制）。 */
function transportCode(res) {
    if (!res || res.status === 0) return 'network';
    if (res.status === 401) return 'auth';
    if (res.status === 403) return 'denied';
    if (res.status === 405) return 'method';
    if (res.status === 404) return 'endpoint';
    return '';
}

function overrideContext(provider, overrides) {
    const doc = config.read();
    const saved = doc.targets[provider] || catalog.defaultTarget(provider);
    /* config.read() 返回缓存对象，mergeTarget 会原地改它：测试不能污染内存里的
     * 已保存配置，所以先复制一层。 */
    const base = Object.assign({}, saved, {values: Object.assign({}, saved.values)});
    const values = overrides && overrides.values && typeof overrides.values === 'object'
        ? overrides.values : null;
    const target = values ? catalog.mergeTarget(provider, {values}, base) : base;
    const secrets = Object.assign({}, doc.secrets[provider] || {});
    const given = overrides && overrides.secrets && typeof overrides.secrets === 'object'
        ? overrides.secrets : {};
    for (const key of catalog.secretKeys(provider)) {
        const raw = String(given[key] == null ? '' : given[key]).trim();
        /* 与保存语义一致：留空 = 沿用已存值，测试时不能把已存口令清掉。 */
        if (raw && key !== 'cert') secrets[key] = raw;
    }
    return {target, secrets};
}

/* --------------------------------------------------------------- Club Log */

async function probeClublog(target, secrets) {
    const provider = 'clublog';
    const url = endpoint(target, 'https://clublog.org/realtime.php');
    const callsign = value(target, 'callsign');
    const key = secret(secrets, 'apikey');
    if (!url) return missing(provider, 'url');
    if (!callsign) return missing(provider, 'callsign');
    if (!key) return missing(provider, 'apikey');
    const res = await http.request({
        url,
        form: {
            callsign, key, mode: 'QSO', 'software-name': PROGRAM_ID,
            'software-version': 'probe', adif: ''
        },
        timeoutMs: 20000
    });
    const bad = transportCode(res);
    if (bad) return done(provider, false, bad, snippet(res) || ('HTTP ' + res.status));
    /* 5xx/维护页不能被当成「可用」：整页 HTML 已在 snippet 里剥掉，只留状态码。 */
    if (!res || res.status >= 500) return done(provider, false, 'server', 'HTTP ' + ((res && res.status) || 0));
    const body = String(res.text || '');
    if (AUTH_RE.test(body) || /login rejected|upload denied/i.test(body)) {
        return done(provider, false, 'auth', snippet(res));
    }
    if (!body.trim()) return done(provider, false, 'endpoint', 'HTTP ' + res.status + ' 空响应');
    return done(provider, true, 'ok', snippet(res));
}

/* -------------------------------------------------------------------- QRZ */

async function probeQrz(target, secrets) {
    const provider = 'qrz';
    const url = endpoint(target, 'https://logbook.qrz.com/api');
    const key = secret(secrets, 'apikey');
    if (!url) return missing(provider, 'url');
    if (!key) return missing(provider, 'apikey');
    /* ACTION=STATUS 只返回账号与 key 的状态，不会写入任何 QSO。 */
    const res = await http.request({
        url, form: {KEY: key, ACTION: 'STATUS'}, timeoutMs: 20000
    });
    const bad = transportCode(res);
    if (bad) {
        /* 401/403 只回 code，平台原始参数串不进 detail。 */
        const detail = bad === 'auth' || bad === 'denied' ? '' : (snippet(res) || ('HTTP ' + res.status));
        return done(provider, false, bad, detail);
    }
    const body = String(res.text || '');
    if (/RESULT=OK/i.test(body)) return done(provider, true, 'ok', snippet(res));
    if (/RESULT=FAIL/i.test(body)) {
        const reason = (/REASON=([^&]*)/i.exec(body) || [])[1] || '';
        /* 只把结论交给前端翻译：原始 KEY=VALUE 串（STATUS=AUTH&REASON=…）不展示。 */
        if (AUTH_RE.test(reason) || /key|auth|login|token|invalid/i.test(reason)) {
            return done(provider, false, 'auth', '');
        }
        return done(provider, false, 'endpoint', 'HTTP ' + res.status);
    }
    if (AUTH_RE.test(body) || /(?:RESULT|STATUS)=AUTH|invalid api key/i.test(body)) {
        return done(provider, false, 'auth', '');
    }
    return done(provider, false, 'endpoint', snippet(res) || ('HTTP ' + res.status));
}

/* ----------------------------------------------------------------- HRDLog */

async function probeHrdlog(target, secrets) {
    const provider = 'hrdlog';
    const url = endpoint(target, 'https://robot.hrdlog.net/newentry.aspx');
    const callsign = value(target, 'callsign');
    const code = secret(secrets, 'code');
    if (!url) return missing(provider, 'url');
    if (!callsign) return missing(provider, 'callsign');
    if (!code) return missing(provider, 'code');
    const res = await http.request({
        url, form: {Callsign: callsign, Code: code, ADIFData: ''}, timeoutMs: 20000
    });
    const bad = transportCode(res);
    if (bad) return done(provider, false, bad, snippet(res) || ('HTTP ' + res.status));
    if (!res || res.status >= 500) return done(provider, false, 'server', 'HTTP ' + ((res && res.status) || 0));
    const body = String(res.text || '');
    if (/Unknown user|Invalid token/i.test(body)) return done(provider, false, 'auth', snippet(res));
    /* 账号有效时空 ADIFData 会得到 0 条入库或数据错误，都说明凭据已通过。 */
    return done(provider, true, 'ok', snippet(res) || ('HTTP ' + res.status));
}

/* ------------------------------------------------------------------- eQSL */

async function probeEqsl(target, secrets) {
    const provider = 'eqsl';
    const callsign = value(target, 'callsign');
    const password = secret(secrets, 'password');
    if (!callsign) return missing(provider, 'callsign');
    if (!password) return missing(provider, 'password');
    /* 用只读的「收件箱下载」接口验证账号：ADIF 导入接口在凭据错误时也可能
     * 只回 “0 out of 1 records added”，分不清是口令错还是 QSO 数据错。 */
    const url = 'https://www.eqsl.cc/qslcard/DownloadInBox.cfm?'
        + 'Username=' + encodeURIComponent(callsign)
        + '&Password=' + encodeURIComponent(password);
    const res = await http.request({url, timeoutMs: 25000});
    const bad = transportCode(res);
    if (bad) return done(provider, false, bad, snippet(res) || ('HTTP ' + res.status));
    const raw = String(res.text || '');
    const body = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/No such Username\/Password|No match on eQSL_User|invalid (?:password|username|login)/i.test(body)) {
        return done(provider, false, 'auth', body.slice(0, 220));
    }
    if (/Download InBox/i.test(body) || /<ADIF|<EOH>/i.test(raw)) {
        return done(provider, true, 'ok', callsign);
    }
    return done(provider, false, 'endpoint', body.slice(0, 220) || ('HTTP ' + res.status));
}

/* -------------------------------------------------------------------- LoTW */

async function probeLotw(target, secrets) {
    const provider = 'lotw';
    const cqz = value(target, 'cqz');
    const ituz = value(target, 'ituz');
    if (!cqz) return missing(provider, 'cqz');
    if (!ituz) return missing(provider, 'ituz');
    const pem = secret(secrets, 'cert');
    if (!pem) return missing(provider, 'cert');
    const cert = lotw.fromPemBundle(pem);
    if (!cert) return done(provider, false, 'cert', '证书无法解析，请重新导入 .p12');
    const usable = lotw.certUsable(cert);
    if (!usable.usable) return done(provider, false, 'cert', usable.reason || '证书不可用');
    /* LoTW 没有「只验凭据、不提交」的接口：证书能签名且在有效期内即为可用。 */
    const until = String(cert.notAfter || '').slice(0, 10);
    /* 只回呼号与 ISO 到期日，前端按界面语言本地化；不再拼接中文字样。 */
    return done(provider, true, 'ok', [cert.callsign, until]
        .filter(Boolean).join(' · '));
}

/* --------------------------------------------------- Wavelog / ADIF 接收端 */

async function probeWavelog(target, secrets) {
    const provider = 'wavelog';
    const url = endpoint(target, '');
    const token = secret(secrets, 'token');
    if (!url) return missing(provider, 'url');
    if (!/^https?:\/\//i.test(url)) return done(provider, false, 'endpoint', 'URL 必须是 http(s)');
    if (!token) return missing(provider, 'token');
    const header = 'Authorization';
    const format = value(target, 'format') || 'adif';
    const headers = {};
    if (token) headers[header] = 'Bearer ' + token;
    /* 只有头的 ADIF：不会写入 QSO，但会完整走一遍地址与鉴权头。 */
    const body = adif.serialize([], {programVersion: 'probe', provider});
    let res;
    if (format === 'form') {
        res = await http.request({
            url, headers, timeoutMs: 30000,
            files: {file: {filename: 'dxcompass-probe.adi', content: body, type: 'text/plain'}}
        });
    } else if (format === 'dxcompass') {
        res = await http.request({
            url, headers, timeoutMs: 30000, json: true,
            method: 'POST', body: JSON.stringify({filename: 'dxcompass-probe.adi', text: body})
        });
    } else {
        headers['Content-Type'] = 'text/plain; charset=utf-8';
        res = await http.request({url, headers, method: 'POST', body, json: false, timeoutMs: 30000});
    }
    const bad = transportCode(res);
    if (bad) return done(provider, false, bad, snippet(res) || ('HTTP ' + res.status));
    const resBody = String(res.text || '');
    const json = res.json && typeof res.json === 'object' ? res.json : null;
    if (json && (json.ok === false || json.success === false || json.error)) {
        const err = String(json.error || json.message || snippet(res));
        if (/auth|token|key|forbidden|unauthor|login|password/i.test(err)) {
            return done(provider, false, 'auth', err);
        }
        /* 空批次被拒（no-records）反而证明鉴权与地址都通了。 */
        if (/no[-_ ]?records|empty/i.test(err)) return done(provider, true, 'ok', err);
        return done(provider, false, 'endpoint', err);
    }
    if (/no[-_ ]?records|empty (?:file|batch)/i.test(resBody)) {
        return done(provider, true, 'ok', snippet(res));
    }
    if (res.status >= 400) return done(provider, false, 'endpoint', snippet(res) || ('HTTP ' + res.status));
    if (AUTH_RE.test(resBody)) return done(provider, false, 'auth', snippet(res));
    return done(provider, true, 'ok', snippet(res) || ('HTTP ' + res.status));
}

const PROBES = {
    clublog: probeClublog,
    qrz: probeQrz,
    hrdlog: probeHrdlog,
    eqsl: probeEqsl,
    lotw: probeLotw,
    wavelog: probeWavelog
};

async function run(provider, overrides) {
    const id = String(provider || '');
    if (!catalog.byId(id)) return done(id, false, 'config', 'unknown-provider');
    const probe = PROBES[id];
    if (!probe) return done(id, false, 'config', 'not-testable');
    const {target, secrets} = overrideContext(id, overrides);
    try {
        return await probe(target, secrets);
    } catch (e) {
        return done(id, false, 'network', String((e && e.message) || e));
    }
}

module.exports = {run, overrideContext};
