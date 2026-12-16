'use strict';

/**
 * HTTP / REST 适配器（§5.5）：平台主动请求设备。
 *
 * 与官方 B 档方向相反（那一档是设备调平台，见 §4B #6），因此这里不做任何入站处理。
 * fetch 可注入，单测用假实现就能覆盖认证、超时与 JSON path 取值。
 */

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_BODY = 65536;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

/** JSON path 只支持点号与数组下标：status.temp、channels[0].on。 */
function pickPath(source, path) {
    const raw = text(path);
    if (!raw) return source;
    let cursor = source;
    for (const segment of raw.replace(/\[(\d+)\]/g, '.$1').split('.')) {
        if (!segment) continue;
        if (cursor === null || cursor === undefined) return undefined;
        cursor = cursor[segment];
    }
    return cursor;
}

function createHttpAdapter(options) {
    const opts = options || {};
    /* 显式传 null 表示「就当没有 fetch」：单测与老运行时都靠它关掉 HTTP，
     * 但 `createDefaults()` 会把没提供的键以 undefined 一并传进来，
     * 判属性存在会让生产环境的 HTTP 适配器永久停用（真机轮询全是 transport-unavailable）。 */
    const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch
        : (opts.fetch === null ? null
            : (typeof fetch === 'function' ? fetch : null));

    function headersFor(connection) {
        const headers = Object.assign({}, connection.headers || {});
        const auth = text(connection.auth);
        if (auth === 'basic') {
            const raw = text(connection.username) + ':' + text(connection.password);
            headers.Authorization = 'Basic ' + Buffer.from(raw, 'utf8').toString('base64');
        } else if (auth === 'bearer' && text(connection.token)) {
            headers.Authorization = 'Bearer ' + text(connection.token);
        }
        return headers;
    }

    async function send(connection, request) {
        if (!fetchImpl) return {ok: false, error: 'transport-unavailable', detail: 'fetch'};
        const spec = request || {};
        const base = text(connection.url);
        if (!base) return {ok: false, error: 'transport-not-configured'};
        let url;
        try {
            const path = text(spec.path);
            if (!path) {
                url = base;
            } else {
                // base 末尾没有斜杠时，相对路径会吃掉最后一段（/api + status → /status）。
                const root = path.startsWith('/') || /\/$/.test(base) ? base : base + '/';
                url = new URL(path, root).toString();
            }
        } catch (error) {
            return {ok: false, error: 'transport-url'};
        }
        const headers = Object.assign(headersFor(connection), spec.headers || {});
        const method = text(spec.method || connection.method || 'GET').toUpperCase();
        const body = spec.body === undefined || spec.body === null ? undefined
            : (typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body));
        if (body !== undefined && !Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json';
        }
        const timeoutMs = Number(spec.timeoutMs || connection.timeout_ms) || DEFAULT_TIMEOUT_MS;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
            const response = await fetchImpl(url, {
                method,
                headers,
                body,
                signal: controller ? controller.signal : undefined
            });
            const raw = await response.text();
            if (raw.length > MAX_BODY) return {ok: false, error: 'transport-too-large'};
            let json = null;
            if (raw && /json/i.test(response.headers && typeof response.headers.get === 'function'
                ? response.headers.get('content-type') || '' : 'json')) {
                try { json = JSON.parse(raw); } catch (error) { json = null; }
            }
            return {
                ok: response.ok !== false,
                status: response.status || 200,
                raw,
                json,
                parsed: json
            };
        } catch (error) {
            const name = String(error && error.name || '');
            return {ok: false, error: name === 'AbortError' ? 'transport-timeout' : 'transport-error'};
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function probe(connection) {
        const result = await send(connection, {method: 'GET', path: connection.poll_path || '', timeoutMs: 1500});
        return {ok: result.ok, detail: result.error || ('HTTP ' + result.status), status: result.status,
            sample: result.raw ? String(result.raw).slice(0, 200) : ''};
    }

    return {send, probe};
}

module.exports = {DEFAULT_TIMEOUT_MS, MAX_BODY, pickPath, createHttpAdapter};
