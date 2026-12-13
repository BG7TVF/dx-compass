'use strict';

/**
 * 上传用的最小 HTTP 客户端。
 *
 * 项目里 Node-RED 的 http request 节点只能被 flow 用，而同步引擎要在一个 async
 * function 节点里串行推一批 QSO（每个平台都要读响应体判断 accepted/rejected），
 * 所以按 lib/propagation/collector.js 的做法直接用全局 fetch，并统一：
 *   - 超时（AbortSignal）
 *   - 响应体大小上限（防止把整页 HTML 塞进 qso_sync.error）
 *   - 结果对象 {status, text, json, error}，永不抛出网络异常
 */

const MAX_BODY = 256 * 1024;
const DEFAULT_TIMEOUT = 20000;

function timeoutOf(ms) {
    const n = parseInt(ms, 10);
    return Number.isFinite(n) && n >= 2000 && n <= 120000 ? n : DEFAULT_TIMEOUT;
}

async function readBody(res, cap) {
    try {
        const buf = Buffer.from(await res.arrayBuffer());
        const clipped = buf.length > cap ? buf.subarray(0, cap) : buf;
        return clipped.toString('utf8');
    } catch (e) {
        return '';
    }
}

function tryJson(text) {
    const t = String(text || '').trim();
    if (!t || (t[0] !== '{' && t[0] !== '[' && t[0] !== '<')) return null;
    try {
        return JSON.parse(t);
    } catch (e) {
        return null;
    }
}

/**
 * @param {object} o {url, method, headers, body, form, query, files, timeoutMs, cap}
 *   form  -> application/x-www-form-urlencoded
 *   files -> multipart/form-data ({field: {filename, content, type}} 或 字符串)
 */
async function request(o) {
    const opts = o || {};
    const url = String(opts.url || '');
    if (!/^https?:\/\//i.test(url)) return {status: 0, text: '', json: null, error: 'bad-url'};
    let target = url;
    if (opts.query && typeof opts.query === 'object') {
        const params = new URLSearchParams();
        for (const key of Object.keys(opts.query)) {
            const value = opts.query[key];
            if (value !== undefined && value !== null) params.append(key, String(value));
        }
        const qs = params.toString();
        if (qs) target += (target.includes('?') ? '&' : '?') + qs;
    }
    const headers = Object.assign({}, opts.headers || {});
    let body;
    if (opts.files && typeof opts.files === 'object') {
        const form = new FormData();
        for (const key of Object.keys(opts.files)) {
            const value = opts.files[key];
            if (value === undefined || value === null) continue;
            if (typeof value === 'object' && value.filename !== undefined) {
                /* content 允许 Buffer/TypedArray（LoTW 的 .tq8 要传 gzip 二进制），
                 * 字符串照旧；String(buffer) 会按 utf8 解码把二进制毁掉。 */
                const raw = value.content;
                const bytes = raw == null ? '' : (Buffer.isBuffer(raw) || raw instanceof Uint8Array ? raw : String(raw));
                form.append(key, new Blob([bytes],
                    {type: value.type || 'application/octet-stream'}), String(value.filename));
            } else {
                form.append(key, String(value));
            }
        }
        body = form;
    } else if (opts.form && typeof opts.form === 'object') {
        const params = new URLSearchParams();
        for (const key of Object.keys(opts.form)) {
            const value = opts.form[key];
            if (value !== undefined && value !== null) params.append(key, String(value));
        }
        body = params;
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.body !== undefined && opts.body !== null) {
        body = typeof opts.body === 'string' || Buffer.isBuffer(opts.body) ? opts.body : JSON.stringify(opts.body);
        if (typeof body === 'string' && !headers['Content-Type'] && opts.json !== false) {
            headers['Content-Type'] = 'application/json';
        }
    }
    const controller = new AbortController();
    const ms = timeoutOf(opts.timeoutMs);
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        const res = await fetch(target, {
            method: String(opts.method || (body === undefined ? 'GET' : 'POST')).toUpperCase(),
            headers,
            body,
            signal: controller.signal,
            redirect: 'follow'
        });
        const text = await readBody(res, opts.cap || MAX_BODY);
        const out = {
            status: res.status,
            text,
            json: tryJson(text),
            headers: {},
            error: ''
        };
        try {
            res.headers.forEach((value, key) => { out.headers[String(key).toLowerCase()] = value; });
        } catch (e) { /* older fetch mocks */ }
        return out;
    } catch (e) {
        const aborted = e && (e.name === 'AbortError' || String(e.message || '').includes('abort'));
        return {status: 0, text: '', json: null, headers: {}, error: aborted ? 'timeout' : String(e.message || e)};
    } finally {
        clearTimeout(timer);
    }
}

/* 常见网络层错误的可重试性判断（HTTP 状态由各 uploader 自己决定）。 */
const RETRYABLE_TEXT = /timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network|temporar|unavailable|try again|busy|overload/i;
const PERMANENT_TEXT = /invalid (?:callsign|password|key|token)|not authorized|unauthorized|bad login|authentication failed|account|blocked|malformed|unsupported/i;

function classifyTransport(res) {
    if (!res) return 'retry';
    if (res.status === 0) return RETRYABLE_TEXT.test(String(res.error || '')) ? 'retry' : 'fatal';
    if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) return 'retry';
    if (res.status >= 400) return PERMANENT_TEXT.test(String(res.text || '')) ? 'fatal' : 'retry';
    return 'ok';
}

module.exports = {request, classifyTransport, readBody, tryJson, MAX_BODY, DEFAULT_TIMEOUT};
