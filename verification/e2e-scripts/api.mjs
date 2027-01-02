// 隔离环境 E2E 公共工具：登录 + 设备保存 + 命令下发。
export const BASE = process.env.DX_E2E_BASE || 'http://127.0.0.1:57585';

let cookie = '';

export async function login(user = 'admin', password = 'DxE2ePass123') {
    const res = await fetch(BASE + '/api/auth/login', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({username: user, password})
    });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    cookie = (set.find(item => item.startsWith('dx_sid=')) || '').split(';')[0];
    return {status: res.status, body: await res.json(), cookie: cookie.slice(0, 12) + '…'};
}

export function authHeaders(extra) {
    return Object.assign(cookie ? {cookie} : {}, extra || {});
}

export async function api(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = authHeaders(Object.assign({'content-type': 'application/json'}, opts.headers));
    if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    const res = await fetch(BASE + path, opts);
    let body = null;
    const text = await res.text();
    try { body = text ? JSON.parse(text) : null; } catch { body = {raw: text}; }
    return {status: res.status, body};
}

export function saveDevice(device) {
    return api('/api/devices', {method: 'POST', body: {action: 'save', device}});
}

export function saveLink(link) {
    return api('/api/devices', {method: 'POST', body: {action: 'rf-link', link}});
}

export function command(deviceId, body, seat) {
    return api('/api/devices/' + encodeURIComponent(deviceId) + '/command', {
        method: 'POST',
        headers: seat ? {'X-DX-Seat': seat} : {},
        body
    });
}

export function snapshot() {
    return api('/api/devices');
}

export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function section(title) {
    console.log('\n==== ' + title + ' ====');
}
