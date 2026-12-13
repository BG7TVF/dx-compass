'use strict';

/**
 * 日志平台同步的持久配置。
 *
 * 与 uiSettings（Node-RED global context，会被 GET /api/settings 公开读出、被设置页
 * 整域覆盖）分开存放：这里既有平台开关，也有各站点的口令 / API key / LoTW 私钥，
 * 所以沿用 var/auth.json 的做法落到 var/ 下的 0600 文件，并且
 *   - 只由 /api/sync/config、/api/sync/credentials 两个受登录保护的写端点修改；
 *   - 口令永远不回传浏览器，只回 configured: true/false（见 publicView）。
 */

const fs = require('fs');
const path = require('path');

const catalog = require('../../public/shared/sync/catalog.js');

const APP_DIR = path.resolve(__dirname, '..', '..');
const SYNC_FILE = process.env.DXC_SYNC_FILE
    ? path.resolve(process.env.DXC_SYNC_FILE)
    : path.join(APP_DIR, 'var', 'sync.json');

let cache = {mtime: -1, size: -1, data: null};

function emptyDoc() {
    const base = catalog.defaults();
    return {version: base.version, global: base.global, targets: base.targets, secrets: {}};
}

function normalizeDoc(raw) {
    const doc = emptyDoc();
    if (!raw || typeof raw !== 'object') return doc;
    doc.global = catalog.mergeGlobal(raw.global);
    const src = raw.targets && typeof raw.targets === 'object' ? raw.targets : {};
    for (const id of catalog.providerIds()) doc.targets[id] = catalog.mergeTarget(id, src[id], doc.targets[id]);
    const secrets = raw.secrets && typeof raw.secrets === 'object' ? raw.secrets : {};
    for (const id of catalog.providerIds()) {
        const bag = secrets[id] && typeof secrets[id] === 'object' ? secrets[id] : {};
        const out = {};
        for (const key of catalog.secretKeys(id)) {
            const value = String(bag[key] == null ? '' : bag[key]);
            if (value.trim()) out[key] = value;
        }
        if (Object.keys(out).length) doc.secrets[id] = out;
    }
    return doc;
}

function read() {
    let stat;
    try {
        stat = fs.statSync(SYNC_FILE);
    } catch (e) {
        return emptyDoc();
    }
    if (cache.data && cache.mtime === stat.mtimeMs && cache.size === stat.size) return cache.data;
    let doc = emptyDoc();
    try {
        doc = normalizeDoc(JSON.parse(fs.readFileSync(SYNC_FILE, 'utf8')));
    } catch (e) {
        doc = emptyDoc();
    }
    cache = {mtime: stat.mtimeMs, size: stat.size, data: doc};
    return doc;
}

function write(doc) {
    const next = normalizeDoc(doc);
    const dir = path.dirname(SYNC_FILE);
    fs.mkdirSync(dir, {recursive: true});
    const tmp = SYNC_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), {mode: 0o600});
    try { fs.chmodSync(tmp, 0o600); } catch (e) { /* Windows */ }
    fs.renameSync(tmp, SYNC_FILE);
    cache = {mtime: -1, size: -1, data: next};
    try {
        const stat = fs.statSync(SYNC_FILE);
        cache = {mtime: stat.mtimeMs, size: stat.size, data: next};
    } catch (e) { /* keep the in-memory stamp */ }
    return next;
}

function snapshot() {
    const doc = read();
    return {global: doc.global, targets: doc.targets, secrets: doc.secrets};
}

/** 只回非敏感视图：结构 = {version, global, targets, secrets: {provider: {key: true}}} */
function publicView() {
    const doc = read();
    const secrets = {};
    for (const id of catalog.providerIds()) {
        const bag = doc.secrets[id] || {};
        secrets[id] = {};
        for (const key of Object.keys(bag)) secrets[id][key] = true;
    }
    return {version: doc.version, global: doc.global, targets: doc.targets, secrets};
}

/** 浏览器提交的开关/普通字段（口令走 setSecrets，这里一律忽略 secret 字段）。 */
function saveTargets(input) {
    const doc = read();
    const payload = input && typeof input === 'object' ? input : {};
    if (payload.global !== undefined) doc.global = catalog.mergeGlobal(payload.global);
    const src = payload.targets && typeof payload.targets === 'object' ? payload.targets : null;
    if (src) {
        for (const id of catalog.providerIds()) {
            if (src[id] === undefined) continue;
            doc.targets[id] = catalog.mergeTarget(id, src[id], doc.targets[id]);
        }
    }
    return write(doc);
}

/** 空字符串 = 清除该项；未出现的键保持原值。 */
function saveSecrets(provider, values) {
    const id = catalog.byId(provider) ? provider : '';
    if (!id) return {ok: false, error: 'unknown-provider'};
    const keys = catalog.secretKeys(id);
    if (!keys.length) return {ok: false, error: 'no-secret-fields'};
    const doc = read();
    const bag = Object.assign({}, doc.secrets[id] || {});
    const src = values && typeof values === 'object' ? values : {};
    const touched = [];
    const cleared = [];
    for (const key of keys) {
        if (src[key] === undefined) continue;
        const field = catalog.PROVIDERS.find(p => p.id === id).fields.find(f => f.key === key);
        /* certificate 存的是 PEM 束（多行），和 multiline 一样不能被压成一行。 */
        const keepNewlines = field && (field.type === 'multiline' || field.type === 'certificate');
        const raw = keepNewlines
            ? String(src[key] == null ? '' : src[key]).replace(/\r\n/g, '\n')
            : String(src[key] == null ? '' : src[key]).trim();
        if (raw) bag[key] = raw;
        else { delete bag[key]; cleared.push(key); }
        touched.push(key);
    }
    if (Object.keys(bag).length) doc.secrets[id] = bag; else delete doc.secrets[id];
    write(doc);
    return {ok: true, provider: id, touched, cleared};
}

function clearProvider(provider) {
    const doc = read();
    if (!catalog.byId(provider)) return {ok: false, error: 'unknown-provider'};
    doc.targets[provider] = catalog.defaultTarget(provider);
    delete doc.secrets[provider];
    write(doc);
    return {ok: true, provider};
}

module.exports = {
    SYNC_FILE,
    catalog,
    read,
    write,
    snapshot,
    publicView,
    saveTargets,
    saveSecrets,
    clearProvider,
    normalizeDoc
};
