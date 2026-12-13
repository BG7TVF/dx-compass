'use strict';

/**
 * 各日志平台的推送实现（协议细节按 Wavelog 生产代码核实）。
 *
 * 统一约定（lib/sync/engine.js 依赖它）：
 *   push(ctx, rows) -> {results: [{id, status, error}], block: {reason} | null}
 *   status: ok（平台接受）| failed（可重试）| skipped（平台永久拒绝这一条）
 *           | blocked（凭据被拒，engine 会把整平台降级并熔断）
 *   block 非空 = 整平台停手，直到用户在设置里手工「解除熔断」。
 *
 * 三条硬规则（都来自外部站的实际行为，不是猜测）：
 *   - 响应一律是纯文本/伪 XML，不能按 JSON 解析，也不能「HTTP 200 就算成功」；
 *   - 「duplicate / 已存在」必须算成功，否则重推会永远堵在队列里；
 *   - 凭据被拒（Login rejected / STATUS=AUTH / Invalid token）必须熔断整平台，
 *     继续发只会换来封禁（Club Log 对 403 之后的连发有风控）。
 */

const http = require('./http.js');

const PROGRAM_ID = 'DX-Compass';

function val(ctx, key) {
    const values = (ctx.target && ctx.target.values) || {};
    return String(values[key] == null ? '' : values[key]).trim();
}

function sec(ctx, key) {
    return String((ctx.secrets && ctx.secrets[key]) || '');
}

/** 端点优先级：平台 url 字段 > 目录里的固定端点。url 填 "-" 表示不外发。 */
function endpoint(ctx, fallback) {
    const custom = val(ctx, 'url');
    if (custom === '-') return '';
    return custom || String(ctx.target.endpoint || '').trim() || fallback || '';
}

function allRows(rows, status, error) {
    return (rows || []).map(row => ({id: row.id, status, error: error || ''}));
}

/** 传输层/HTTP 层的通用判定：返回 null 表示业务层还要看响应体。 */
function transport(res) {
    if (!res) return {status: 'failed', detail: 'no response', retry: true};
    if (res.status === 0) return {status: 'failed', detail: res.error || 'network down', retry: true};
    if (res.status === 401 || res.status === 403) return {stop: true, detail: 'HTTP ' + res.status};
    if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
        return {status: 'failed', detail: 'HTTP ' + res.status, retry: true};
    }
    if (res.status >= 400) return {status: 'failed', detail: 'HTTP ' + res.status};
    return null;
}

function snippet(res) {
    const text = String((res && res.text) || (res && res.error) || '').replace(/\s+/g, ' ').trim();
    return text.slice(0, 180) || ('HTTP ' + ((res && res.status) || 0));
}

/* 单条内容类错误：重试没有意义，永久跳过才不会堵住整个队列。 */
const REJECT_RE = /invalid (?:callsign|date|band|mode|qso)|not a valid|malformed|outside date range|required field missing|cannot determine|could not be determined|wrong station_callsign|unsupported/i;
const AUTH_RE = /login rejected|status=auth|invalid login|api key not found|unknown user|invalid token|wrong password|incorrect password|not authorized|unauthorized|bad (?:login|key|token)|banned|upload denied|account (?:not found|disabled)/i;
const BUSY_RE = /temporar|try again|too many|rate limit|throttl|maintenance|unavailable|overload|busy|queued|page request limit/i;
const DUP_RE = /dupe|duplicat|already (?:been )?(?:received|logged|uploaded|in the log)|checksum duplicate|updated qso/i;

/** 单条循环推送：一旦认证被拒就停手（其余交给 engine 熔断）。 */
async function perRecord(ctx, rows, send, classify) {
    const results = [];
    let block = null;
    for (const row of rows) {
        let res;
        try {
            res = await send(row);
        } catch (e) {
            res = {status: 0, text: '', error: String((e && e.message) || e)};
        }
        const verdict = classify(res, row);
        if (verdict.stop) {
            block = {reason: verdict.reason || verdict.detail || '平台拒绝凭据'};
            results.push({id: row.id, status: 'blocked', error: verdict.detail || block.reason});
            break;
        }
        results.push({id: row.id, status: verdict.status || 'failed', error: verdict.detail || ''});
    }
    return {results, block};
}

/* 通用的「文本响应」判定：先看成功标记，再看重复，再看认证，再看拥塞，最后看拒绝。 */
function textVerdict(res, okRe) {
    const t = transport(res);
    if (t) return t;
    const body = String(res.text || '');
    if (okRe.test(body)) return {status: 'ok'};
    if (DUP_RE.test(body)) return {status: 'ok', detail: '平台已有此条，视为已上传'};
    if (AUTH_RE.test(body)) {
        return {stop: true, detail: snippet(res), reason: '平台拒绝凭据：' + snippet(res)};
    }
    if (BUSY_RE.test(body)) return {status: 'failed', detail: snippet(res), retry: true};
    if (REJECT_RE.test(body)) return {status: 'skipped', detail: snippet(res)};
    if (/\b(error|fail)\b/i.test(body)) return {status: 'failed', detail: snippet(res)};
    return {status: 'failed', detail: snippet(res)};
}

/* ------------------------------------------------------------------ Club Log */

/*
 * Club Log Realtime Log Importing Protocol：一条 QSO 一次 form POST 到
 * realtime.php，字段 callsign / key / mode=QSO / software-name /
 * software-version / adif（无头部的单条 ADIF）。
 * 响应是纯文本：OK = 已入队；Dupe / Updated QSO 同样算成功；
 * HTTP 403 或 "Login rejected" / "Upload denied" = 凭据被拒（继续发有封号风险）。
 * 平台没有批量端点，batch 模式只是把一轮里的若干条串起来发。
 */
async function pushClublog(ctx, rows) {
    const url = endpoint(ctx, 'https://realtime.clublog.org/realtime.php');
    const callsign = val(ctx, 'callsign');
    const key = sec(ctx, 'apikey');
    if (!url) return {results: allRows(rows, 'skipped', '已设为不外发（URL 填 “-”）'), block: null};
    if (!callsign || !key) {
        return {results: allRows(rows, 'failed', '缺少 Club Log 呼号或 API key'), block: {reason: 'Club Log 凭据不完整'}};
    }
    const lib = ctx.adifLib;
    const opts = ctx.adif || {};
    return perRecord(ctx, rows, row => http.request({
        url,
        form: {
            callsign,
            key,
            mode: 'QSO',
            'software-name': PROGRAM_ID,
            'software-version': String(opts.programVersion || ''),
            adif: lib.single(row, opts)
        },
        timeoutMs: 25000
    }), res => textVerdict(res, /(^|\W)OK(\W|$)/i));
}

/* --------------------------------------------------------------------- QRZ */

/*
 * QRZ Logbook API：POST https://logbook.qrz.com/api，字段
 * KEY（用户在 logbook.qrz.com 账号里申请的 API Key，形如 XXXX-XXXX-XXXX-XXXX）、
 * ACTION=INSERT、FNAME=<程序名>、ADIF=<单条>。
 * 响应是 & 分隔的键值串：RESULT=OK 成功；STATUS=FAIL&REASON=...duplicate 也算成功；
 * STATUS=AUTH* / "API key not found" 是凭据问题，必须熔断。
 * 这里不做 login 换 session key：现用的 Logbook Key 是长期密钥，直接可用。
 */
async function pushQrz(ctx, rows) {
    const url = endpoint(ctx, 'https://logbook.qrz.com/api');
    const key = sec(ctx, 'apikey');
    const callsign = val(ctx, 'callsign');
    if (!url) return {results: allRows(rows, 'skipped', '已设为不外发（URL 填 “-”）'), block: null};
    if (!key) {
        return {results: allRows(rows, 'failed', '缺少 QRZ Logbook API key'), block: {reason: 'QRZ 凭据不完整'}};
    }
    const lib = ctx.adifLib;
    const opts = ctx.adif || {};
    return perRecord(ctx, rows, row => http.request({
        url,
        form: {
            KEY: key, ACTION: 'INSERT', FNAME: PROGRAM_ID,
            ADIF: lib.single(row, opts)
        },
        timeoutMs: 25000
    }), res => {
        const t = transport(res);
        if (t) return t;
        const body = String(res.text || '');
        if (/RESULT=OK|RESULT=REPLACE/i.test(body)) return {status: 'ok'};
        if (DUP_RE.test(body)) return {status: 'ok', detail: '平台已有此条，视为已上传'};
        if (/STATUS=AUTH|API key not found|Invalid login/i.test(body)) {
            return {stop: true, detail: snippet(res), reason: 'QRZ 拒绝凭据：' + snippet(res)};
        }
        if (BUSY_RE.test(body) || /retry/i.test(body)) return {status: 'failed', detail: snippet(res), retry: true};
        if (/STATUS=FAIL/i.test(body)) {
            const reason = (/REASON=([^&]*)/i.exec(body) || [])[1] || snippet(res);
            if (REJECT_RE.test(reason)) return {status: 'skipped', detail: String(reason).slice(0, 180)};
            if (/quota|limit|per day|too many/i.test(reason)) {
                return {stop: true, detail: String(reason).slice(0, 180),
                    reason: 'QRZ 配额用尽：' + String(reason).slice(0, 160)};
            }
            return {status: 'failed', detail: String(reason).slice(0, 180)};
        }
        if (!callsign && /station_callsign/i.test(body)) {
            return {status: 'failed', detail: 'QRZ 要求 StationCallsign，请在平台设置里填本台呼号'};
        }
        return {status: 'failed', detail: snippet(res)};
    });
}

/* ------------------------------------------------------------------ HRDLog */

/*
 * HRDLog robot API：form POST 到 newentry.aspx，字段
 * Callsign（HRDLog 账号名）、Code（网站里生成的 robot/API code，不是登录口令）、
 * ADIFData（单条 ADIF）。响应 XML 片段：<insert>1 = 入库，<insert>0 = 重复，
 * Unknown user / Invalid token = 凭据被拒。
 */
async function pushHrdlog(ctx, rows) {
    const url = endpoint(ctx, 'https://robot.hrdlog.net/newentry.aspx');
    const callsign = val(ctx, 'callsign');
    const code = sec(ctx, 'code');
    if (!url) return {results: allRows(rows, 'skipped', '已设为不外发（URL 填 “-”）'), block: null};
    if (!callsign || !code) {
        return {results: allRows(rows, 'failed', '缺少 HRDLog 账号或 robot code'), block: {reason: 'HRDLog 凭据不完整'}};
    }
    const lib = ctx.adifLib;
    const opts = ctx.adif || {};
    return perRecord(ctx, rows, row => http.request({
        url,
        form: {Callsign: callsign, Code: code, ADIFData: lib.single(row, opts)},
        timeoutMs: 25000
    }), res => {
        const t = transport(res);
        if (t) return t;
        const body = String(res.text || '');
        if (/<insert>\s*1/i.test(body)) return {status: 'ok'};
        if (/<insert>\s*0/i.test(body)) return {status: 'ok', detail: '平台已有此条，视为已上传'};
        if (/Unknown user|Invalid token/i.test(body)) {
            return {stop: true, detail: snippet(res), reason: 'HRDLog 拒绝凭据：' + snippet(res)};
        }
        if (BUSY_RE.test(body)) return {status: 'failed', detail: snippet(res), retry: true};
        const err = (/<error>([^<]*)</i.exec(body) || [])[1] || snippet(res);
        if (DUP_RE.test(err)) return {status: 'ok', detail: '平台已有此条，视为已上传'};
        if (REJECT_RE.test(err)) return {status: 'skipped', detail: String(err).slice(0, 180)};
        return {status: 'failed', detail: String(err).slice(0, 180) || ('HTTP ' + res.status)};
    });
}

/* ------------------------------------------------------------------- eQSL */

/*
 * eQSL 的入库接口是 importADIF.cfm，按各上传器的既有用法：GET 请求，整段
 * ADIF（头部带 EQSL_USER / EQSL_PSWD）作为唯一的 ADIFData 查询参数，且
 * eQSL 要求把所有非字母数字都百分号转义（连 '-' '.' '_' 都要）。
 * 一条一次请求：批量拼进 URL 会被 IIS 截断成 "Missing ADIFData"。
 * 响应文本判定："Result: 1 out of 1 records added" = 成功；
 * "Bad record: Duplicate" = 重复也算已上传；
 * "No match on eQSL_User/eQSL_Pswd" = 口令错（熔断）；
 * "No match on APP_EQSL_QTH_NICKNAME" = 昵称错（本条永久拒绝）。
 */
function eqslEscape(text) {
    return String(text).replace(/[^A-Za-z0-9]/g,
        ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

async function pushEqsl(ctx, rows) {
    const base = endpoint(ctx, 'https://www.eqsl.cc/qslcard/importADIF.cfm');
    const callsign = val(ctx, 'callsign');
    const password = sec(ctx, 'password');
    if (!base) return {results: allRows(rows, 'skipped', '已设为不外发（URL 填 “-”）'), block: null};
    if (!callsign || !password) {
        return {results: allRows(rows, 'failed', '缺少 eQSL 呼号或口令'), block: {reason: 'eQSL 凭据不完整'}};
    }
    const lib = ctx.adifLib;
    const opts = ctx.adif || {};
    const qth = val(ctx, 'qthnick');
    const head = [
        lib.field('EQSL_USER', callsign),
        lib.field('EQSL_PSWD', password),
        qth ? lib.field('APP_EQSL_QTH_NICKNAME', qth) : ''
    ].filter(Boolean).join('\r\n');
    return perRecord(ctx, rows, row => {
        const adif = head + '\r\n' + lib.record(row, opts);
        return http.request({
            url: base + '?ADIFData=' + eqslEscape(PROGRAM_ID + 'Upload ') + eqslEscape(adif),
            timeoutMs: 30000
        });
    }, res => {
        const t = transport(res);
        if (t) return t;
        const body = String(res.text || '').replace(/<[^>]*>/g, ' ');
        if (/records added/i.test(body) && /Result:\s*[1-9]/i.test(body)) return {status: 'ok'};
        if (/Bad record:\s*Duplicate/i.test(body)) return {status: 'ok', detail: '平台已有此条，视为已上传'};
        if (/No match on eQSL_User\/eQSL_Pswd|eQSL_User|eQSL_Pswd/i.test(body) && /error/i.test(body)) {
            return {stop: true, detail: snippet(res), reason: 'eQSL 拒绝凭据：' + snippet(res)};
        }
        if (/No match on APP_EQSL_QTH_NICKNAME/i.test(body)) {
            return {status: 'skipped', detail: 'eQSL QTH 昵称不存在：' + qth};
        }
        if (/Missing ADIFData/i.test(body)) {
            return {status: 'skipped', detail: 'eQSL 拒绝了请求（URL 被截断），请用页面下方“ADIF 导出”手工上传'};
        }
        if (res.status === 200 && !body.trim()) return {status: 'skipped', detail: 'eQSL 返回空响应'};
        if (BUSY_RE.test(body)) return {status: 'failed', detail: snippet(res), retry: true};
        if (/Result:\s*0\s+out/i.test(body)) return {status: 'skipped', detail: snippet(res)};
        if (res.status === 200) return {status: 'ok'};
        return {status: 'failed', detail: snippet(res)};
    });
}

/* -------------------------------------------------------------------- LoTW */

/*
 * ARRL LoTW 的机器上传只有 TQ8 一条路：ADIF 里要插入 CERT 块并用 .p12k 私钥
 * 做 RSA-SHA1 签名（<SIGN_LOTW_V2.0:1:6>），再 gzencode 成 .tq8 用 multipart
 * 字段 upfile POST 到 https://lotw.arrl.org/lotw/upload。Node 侧要解析 PKCS#12
 * 需要额外的原生依赖，本机不保证有，所以本平台第一版只做「攒批 + 导出 ADIF」：
 * 队列照常记账，导出按钮给出可直接在 lotw.arrl.org 网页上传的文件。
 */
async function pushLotw(ctx, rows) {
    return {
        results: allRows(rows, 'skipped', 'LoTW 需要 TQ8 签名上传：请用「ADIF 导出」后到 lotw.arrl.org 手工上传'),
        block: null
    };
}

/* ------------------------------------------- Wavelog / 任意 ADIF 接收端 */

/*
 * 通用 ADIF 接收端：整批 ADIF 发出去，鉴权头名字/方案可配。
 * 三种载荷格式：
 *   dxcompass -> JSON {filename, text}（另一台 DX-Compass 的 /dx/api/adif/import）
 *   adif      -> 原始 ADIF 体，text/plain（Wavelog webADIF 风格的接收端）
 *   form      -> multipart 的 file 部分（网站导入接口）
 * 成功判定放宽为「2xx 且响应里没有失败标记」，有 count 就回显。
 */
async function pushWavelog(ctx, rows) {
    const url = endpoint(ctx, '');
    const token = sec(ctx, 'token');
    if (!url) return {results: allRows(rows, 'skipped', '未配置接收端 URL'), block: null};
    if (!/^https?:\/\//i.test(url)) return {results: allRows(rows, 'failed', 'URL 必须是 http(s)'), block: null};
    const header = val(ctx, 'header') || 'Authorization';
    const scheme = val(ctx, 'scheme') || 'bearer';
    const format = val(ctx, 'format') || 'dxcompass';
    const headers = {};
    if (token && header && scheme !== 'none') {
        headers[header] = scheme === 'bearer' ? 'Bearer ' + token : token;
    }
    const lib = ctx.adifLib;
    const body = lib.serialize(rows, ctx.adif || {});
    let res;
    if (format === 'form') {
        res = await http.request({
            url, headers, timeoutMs: 90000,
            files: {file: {filename: 'dxcompass.adi', content: body, type: 'text/plain'}}
        });
    } else if (format === 'dxcompass') {
        res = await http.request({
            url, method: 'POST', headers, json: true, timeoutMs: 90000,
            body: JSON.stringify({filename: 'dxcompass.adi', text: body})
        });
    } else {
        headers['Content-Type'] = 'text/plain; charset=utf-8';
        res = await http.request({url, method: 'POST', headers, body, json: false, timeoutMs: 90000});
    }
    const t = transport(res);
    if (t) {
        return t.stop
            ? {results: allRows(rows, 'blocked', t.detail), block: {reason: '接收端拒绝凭据：' + t.detail}}
            : {results: allRows(rows, t.status, t.detail), block: null};
    }
    const json = (res.json && res.json === Object(res.json)) ? res.json : null;
    if (json && (json.ok === false || json.success === false || json.error)) {
        const err = String(json.error || json.message || snippet(res)).replace(/\s+/g, ' ').slice(0, 180);
        if (/auth|token|key|forbidden|unauthor|login|password/i.test(err)) {
            return {results: allRows(rows, 'blocked', err), block: {reason: '接收端拒绝凭据：' + err.slice(0, 160)}};
        }
        return {results: allRows(rows, 'skipped', err), block: null};
    }
    if (!json && /<html|<body|error/i.test(String(res.text || '')) && res.status !== 200) {
        return {results: allRows(rows, 'failed', snippet(res)), block: null};
    }
    const picked = json && (json.total != null ? json.total
        : (json.count != null ? json.count : (json.inserted != null ? json.inserted : json.received)));
    const count = Number(picked);
    return {
        results: allRows(rows, 'ok', Number.isFinite(count) ? count + ' 条已接收' : ''),
        block: null
    };
}

module.exports = {
    clublog: {push: pushClublog},
    qrz: {push: pushQrz},
    hrdlog: {push: pushHrdlog},
    eqsl: {push: pushEqsl},
    lotw: {push: pushLotw},
    wavelog: {push: pushWavelog},
    /* 便于测试与排查：暴露内部工具。 */
    _internal: {transport, snippet, perRecord, eqslEscape, textVerdict}
};
