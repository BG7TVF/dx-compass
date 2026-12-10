'use strict';
/**
 * 在线更新检查：只做「查版本 + 比版本 + 给出更新命令」，不下载、不改文件、不重启服务。
 *
 * 为什么不让网页按钮真去升级：升级要动 /opt 下的 git 仓库、跑 npm ci、重启 systemd
 * 服务，等于把 root 执行口子挂在局域网 HTTP 接口上；而且 Node-RED 重启会打断正在
 * 录 QSO 的台位。所以检查放在页面里做（管理员鉴权后），执行仍然交给运维在 SSH 跑
 * bootstrap 脚本——面板把现成的命令给出来，复制即可。
 *
 * 通道顺序按国内可达性排：
 *   1. Gitee 镜像 main 的 package.json——bootstrap 装的就是 main，所以这个版本号
 *      才等于「执行更新命令后会拿到什么」；
 *   2. GitHub 真源 main 的 package.json——镜像同步有延迟时由它兜底；
 *   3. npm dist-tag——发布到 npm 之后自动生效，没发布就跳过而不是报红。
 * 这里刻意不读 tag/release 列表：Gitee 镜像会保留 GitHub 上已删除的 tag（实测镜像上有
 * v1.0.0/v2.0.0/v2.1.0，真源只有 v0.1.0/v0.2.0），拿 tag 比版本会凭空报出「有新版本」，
 * 而给出的命令却会把安装切到与本仓库无关的版本号上。
 * 三个通道并发查询，任一成功即出结果，失败通道原样回报给界面，便于判断网络问题。
 */

const fs = require('node:fs');
const path = require('node:path');
const semver = require('./semver.js');

const ROOT = path.resolve(__dirname, '..', '..');
const PACKAGE_FILE = path.join(ROOT, 'package.json');

function envText(name, fallback) {
    const value = String(process.env[name] || '').trim();
    return value || fallback;
}

function envNumber(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function config() {
    return {
        registry: envText('DX_UPDATE_REGISTRY', 'https://registry.npmmirror.com').replace(/\/+$/, ''),
        giteeRepo: envText('DX_UPDATE_GITEE_REPO', 'fatman985KG/dx-compass'),
        githubRepo: envText('DX_UPDATE_REPO', 'BG7TVF/dx-compass'),
        // dist-tag 名：latest 是稳定版，next 留给预发布；预发布 tag 在稳定通道里忽略。
        channel: envText('DX_UPDATE_CHANNEL', 'latest'),
        timeoutMs: envNumber('DX_UPDATE_TIMEOUT_MS', 8000),
        cacheTtlMs: envNumber('DX_UPDATE_CACHE_MIN', 15) * 60 * 1000
    };
}

/** 已安装的版本以 package.json 为准：bootstrap 更新走 git，落盘的就是那份文件。 */
function installed() {
    let pkg = {};
    try {
        pkg = JSON.parse(fs.readFileSync(PACKAGE_FILE, 'utf8'));
    } catch (error) {
        pkg = {};
    }
    const version = String(pkg.version || '').trim();
    return {
        package: String(pkg.name || 'dx-compass'),
        version,
        valid: Boolean(semver.parse(version)),
        dir: ROOT
    };
}

function defaultFetch(...args) {
    return globalThis.fetch(...args);
}

let fetchImpl = defaultFetch;

function setFetchFactory(fn) {
    fetchImpl = typeof fn === 'function' ? fn : defaultFetch;
}

/** 取 JSON；把网络层问题收敛成有限几个错误码，界面按码给文案。 */
async function getJson(url, headers, timeoutMs) {
    if (typeof fetchImpl !== 'function') return {ok: false, error: 'fetch-unavailable'};
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const response = await fetchImpl(url, {
            headers: Object.assign({Accept: 'application/json'}, headers || {}),
            signal: controller ? controller.signal : undefined
        });
        const status = response ? response.status : 0;
        if (!response || status < 200 || status >= 300) {
            return {ok: false, error: status === 404 ? 'not-found' : 'http-' + status};
        }
        // 注册中心被网关劫持时会回一段 HTML，response.json() 抛错正好落进 bad-response。
        return {ok: true, json: await response.json()};
    } catch (error) {
        if (controller && controller.signal && controller.signal.aborted) {
            return {ok: false, error: 'timeout'};
        }
        return {ok: false, error: 'unreachable'};
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** 版本号只在能解析、且符合当前通道时才接受。 */
function acceptVersion(value, cfg) {
    const text = String(value == null ? '' : value).trim();
    if (!semver.parse(text)) return null;
    if (cfg.channel === 'latest' && semver.isPrerelease(text)) return null;
    return text;
}

function giteeRawBase(cfg) {
    return 'https://gitee.com/' + cfg.giteeRepo + '/raw/main';
}

/**
 * 镜像与真源都只读 main 的 package.json——bootstrap 更新走 git checkout main，
 * 这个版本号就是「执行更新命令之后实际会装上的版本」。
 */
async function manifestChannel(source, rawBase, browseUrl, cfg) {
    const result = await getJson(rawBase + '/package.json', null, cfg.timeoutMs);
    if (!result.ok) return {source, ok: false, error: result.error};
    const version = acceptVersion(result.json && result.json.version, cfg);
    if (!version) return {source, ok: false, error: 'bad-response'};
    return {source, ok: true, version, url: browseUrl};
}

async function giteeChannel(cfg) {
    return manifestChannel('gitee', giteeRawBase(cfg), 'https://gitee.com/' + cfg.giteeRepo, cfg);
}

async function githubChannel(cfg) {
    return manifestChannel('github',
        'https://raw.githubusercontent.com/' + cfg.githubRepo + '/main',
        'https://github.com/' + cfg.githubRepo + '/releases', cfg);
}

async function npmChannel(cfg, current) {
    const result = await getJson(cfg.registry + '/' + current.package,
        {Accept: 'application/vnd.npm.install-v1+json, application/json'}, cfg.timeoutMs);
    if (!result.ok) {
        // 包还没发布到 registry 时不算故障：留着这条通道，发布当天自动生效。
        if (result.error === 'not-found') return {source: 'npm', ok: false, skipped: true, error: 'not-published'};
        return {source: 'npm', ok: false, error: result.error};
    }
    const tags = result.json && result.json['dist-tags'];
    const version = acceptVersion(tags && (tags[cfg.channel] || tags.latest), cfg);
    if (!version) return {source: 'npm', ok: false, error: 'bad-response'};
    return {
        source: 'npm',
        ok: true,
        version,
        url: 'https://www.npmjs.com/package/' + current.package + '/v/' + version
    };
}

/**
 * 更新命令。bootstrap 脚本会 git reset --hard 到 main 再跑 install.sh，
 * 所以这里给出的就是现场实际生效的升级路径，默认走 Gitee 镜像。
 */
function updatePlan(cfg, current) {
    const system = /^\/opt\//.test(current.dir);
    const lines = [
        'curl -fsSL ' + giteeRawBase(cfg) + '/bootstrap-gitee.sh -o /tmp/dxc-bootstrap.sh',
        (system ? 'sudo ' : '') + 'bash /tmp/dxc-bootstrap.sh'
    ];
    if (!system) lines[1] = "DX_COMPASS_DIR='" + current.dir + "' bash /tmp/dxc-bootstrap.sh";
    return {mode: system ? 'system' : 'user', script: 'bootstrap-gitee.sh', command: lines.join(' && ')};
}

let cache = null;

function relationOf(current, latest) {
    if (!current.valid || !latest) return 'unknown';
    const delta = semver.compare(latest.version, current.version);
    if (delta > 0) return 'update';
    if (delta < 0) return 'ahead';
    return 'current';
}

/** 读 main 上 package.json 的通道：这两条给出的就是更新命令实际会装上的版本。 */
const MANIFEST_SOURCES = ['gitee', 'github'];

/**
 * 结论版本号的取法：仓库清单优先于 npm 发布号。
 * 页面给出的命令是 git checkout main，所以 npm 上更高的版本并不能靠这条命令装到，
 * 拿它当结论会让界面报出一个执行不了的版本号。清单通道之间取最大值，
 * 等价于「两条源里同步更新的那条」，镜像同步滞后时由真源补上。
 */
function highest(list) {
    let best = null;
    for (const channel of list) {
        if (!best || semver.compare(channel.version, best.version) > 0) best = channel;
    }
    return best;
}

function pickLatest(channels) {
    const usable = channels.filter(channel => channel.ok);
    const manifests = usable.filter(channel => MANIFEST_SOURCES.includes(channel.source));
    const chosen = highest(manifests.length ? manifests : usable);
    return {
        usable,
        latest: chosen ? {version: chosen.version, source: chosen.source, url: chosen.url} : null
    };
}

/** 真实检查一次，结果写入缓存。 */
async function check(options = {}) {
    const cfg = config();
    const now = typeof options.now === 'function' ? options.now() : Date.now();
    if (!options.force && cache && now - cache.at < cfg.cacheTtlMs) {
        return Object.assign({cached: true, cacheAgeMs: now - cache.at, cacheTtlMs: cfg.cacheTtlMs}, cache.result);
    }
    const current = installed();
    const plan = updatePlan(cfg, current);
    const channels = await Promise.all([
        giteeChannel(cfg),
        githubChannel(cfg),
        npmChannel(cfg, current)
    ]);
    const {usable, latest} = pickLatest(channels);
    const result = {
        ok: usable.length > 0,
        error: usable.length ? null : (current.valid ? 'all-channels-failed' : 'version-unknown'),
        current,
        channel: cfg.channel,
        registry: cfg.registry,
        latest,
        hasUpdate: relationOf(current, latest) === 'update',
        relation: relationOf(current, latest),
        channels: channels.map(item => (item.ok
            ? {source: item.source, ok: true, version: item.version, url: item.url}
            : {source: item.source, ok: false, skipped: Boolean(item.skipped), error: item.error})),
        update: plan,
        checkedAt: new Date(now).toISOString()
    };
    cache = {at: now, result};
    return Object.assign({cached: false, cacheAgeMs: 0, cacheTtlMs: cfg.cacheTtlMs}, result);
}

/** 不联网：给界面当前版本与上一次检查的结果（可能已过期）。 */
function status(options = {}) {
    const cfg = config();
    const now = typeof options.now === 'function' ? options.now() : Date.now();
    const current = installed();
    const age = cache ? now - cache.at : null;
    return {
        ok: true,
        current,
        channel: cfg.channel,
        registry: cfg.registry,
        update: updatePlan(cfg, current),
        cacheTtlMs: cfg.cacheTtlMs,
        lastCheck: cache ? Object.assign({
            cached: true,
            cacheAgeMs: age,
            expired: age >= cfg.cacheTtlMs
        }, cache.result) : null,
        serverTime: new Date(now).toISOString()
    };
}

function resetCache() {
    cache = null;
}

module.exports = {
    ROOT,
    config,
    installed,
    relationOf,
    updatePlan,
    check,
    status,
    resetCache,
    setFetchFactory
};
