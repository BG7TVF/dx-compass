'use strict';

/**
 * 页面内安装更新。
 *
 * 和 service.js（只查版本、给命令）分成两个模块，因为这里会真的改磁盘、跑
 * install.sh、重启服务。三条硬约束决定了实现形状：
 *
 * 1. updater 不能是本服务的子进程。install.sh 最后一步是
 *    `systemctl restart dx-compass`，重启的正是发起更新的这个服务；unit 文件没写
 *    KillMode，systemd 默认 control-group，会把服务 cgroup 内的全部进程一起杀掉。
 *    普通 spawn（哪怕 detached:true）仍在同一个 cgroup 里，会在 install 阶段被连坐
 *    杀死，留下做了一半的升级。所以走 systemd-run 建 transient unit，让 updater
 *    待在自己的 cgroup 里，活过这次重启。
 *
 * 2. 进度必须落盘。服务重启后 Node 进程是全新的，内存里没有任何东西，页面重新连上
 *    时只能读 var/update/ 下的 phase / result / log 三个文件判断发生了什么。
 *
 * 3. `git reset --hard` 会吞掉 tracked 文件的本地改动。这个部署形态里 userDir 就是
 *    仓库目录，所以 flow.json（有人从编辑器部署过就会变）和 flow_cred.json
 *    （编辑器里填的 QRZ 凭据）都在危险范围内；静默丢掉后者很难查。updater 在 reset
 *    前把脏文件逐个备份，并记录原 commit 供回滚。运行时数据
 *    （dxcompass.db / var/ / .context/ / .env）是 untracked 的，不受影响。
 *
 * 这里不执行任何来自请求的 shell 文本：只跑仓库自带的固定脚本，请求能影响的仅限
 * confirm 开关、分支名（白名单校验）与回滚 commit（十六进制校验），且分支/commit
 * 都作为环境变量传给脚本，不进命令行。管理员鉴权与 sameSite=strict 的 cookie
 * 由 lib/auth 负责，端点在 PROTECTED_EXACT 里登记。
 */

const fs = require('node:fs');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const service = require('./service.js');

const ROOT = service.ROOT;
/* 测试钩子：指向一个假仓库根，用来模拟「没有 updater 脚本」这类现场差异。
 * 生产不设，root() 就是 package.json 所在目录。 */
let rootOverride = null;

function root() {
    return rootOverride || ROOT;
}

function setRootOverride(dir) {
    rootOverride = dir ? path.resolve(String(dir)) : null;
    envCache = null;
}
const SCRIPT_REL = path.join('scripts', 'apply-update.sh');

function stateDir() {
    const override = String(process.env.DXC_VAR_DIR || '').trim();
    const base = override ? path.resolve(root(), override) : path.join(root(), 'var');
    return path.join(base, 'update');
}

function files() {
    const dir = stateDir();
    return {
        dir,
        state: path.join(dir, 'state.json'),
        phase: path.join(dir, 'phase'),
        result: path.join(dir, 'result'),
        previous: path.join(dir, 'previous'),
        log: path.join(dir, 'update.log')
    };
}

const PHASES = ['prepare', 'backup', 'fetch', 'reset', 'install', 'verify'];
const LOG_LINES = 40;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const BRANCH_RE = /^[A-Za-z0-9._\-/]{1,64}$/;
/** 本进程启动时刻：用来区分「updater 还在跑」和「服务已经重启过但没结论」。 */
const BOOTED_AT = Date.now();

function envText(name, fallback) {
    const value = String(process.env[name] || '').trim();
    return value || fallback;
}

function envNumber(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function limits() {
    return {
        // 超过这个时长 phase 文件还没动过，就认为 updater 停了（断电、被 OOM、脚本自身挂掉）。
        staleMs: envNumber('DX_UPDATE_STALE_MIN', 15) * 60 * 1000,
        timeoutSec: envNumber('DX_UPDATE_APPLY_TIMEOUT_MIN', 45) * 60
    };
}

function branch() {
    const value = envText('DX_UPDATE_BRANCH', 'main');
    return BRANCH_RE.test(value) ? value : 'main';
}

/** root 跑的系统安装用系统级 transient unit；普通用户安装只能用 --user（install.sh 会开 linger）。 */
function unitScope() {
    const forced = envText('DXC_UPDATE_SCOPE', '').toLowerCase();
    if (forced === 'system' || forced === 'user') return forced;
    return typeof process.getuid === 'function' && process.getuid() === 0 ? 'system' : 'user';
}

/* ---- 外部进程与文件的最小注入点，测试用它替代真实 systemctl/git ---- */

function defaultRun(args) {
    const result = spawnSync(args[0], args.slice(1), {encoding: 'utf8', timeout: 5000});
    if (result.error || result.status !== 0) return {ok: false, stdout: ''};
    return {ok: true, stdout: String(result.stdout || '')};
}

let runImpl = defaultRun;
let launchImpl = null;
let spawnImpl = spawn;

function setRunFactory(fn) { runImpl = typeof fn === 'function' ? fn : defaultRun; envCache = null; }
function setLaunchFactory(fn) { launchImpl = typeof fn === 'function' ? fn : null; envCache = null; }
/** 只替换 defaultLaunch 底部的进程启动，让测试能核对 systemd-run 的真实参数。 */
function setSpawnFactory(fn) { spawnImpl = typeof fn === 'function' ? fn : spawn; }

function run(args) {
    try {
        return runImpl(args);
    } catch (error) {
        return {ok: false, stdout: ''};
    }
}

function readText(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        return null;
    }
}

function readJson(file) {
    const text = readText(file);
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch (error) {
        return null;
    }
}

function tabFields(text, count) {
    if (!text) return null;
    const parts = String(text).trim().split('\t');
    if (!parts[0]) return null;
    return {
        value: parts[0],
        epoch: Number(parts[1]) || 0,
        detail: (parts[2] || '').trim(),
        extra: parts.slice(count)
    };
}

function readPhase() {
    const record = tabFields(readText(files().phase), 3);
    return record && PHASES.includes(record.value) ? record : null;
}

function readResult() {
    const record = tabFields(readText(files().result), 3);
    return record && (record.value === 'ok' || record.value === 'fail') ? record : null;
}

/** updater 写入：reset 之前的 commit 与版本号，回滚目标。 */
function readPrevious() {
    const text = readText(files().previous);
    if (!text) return null;
    const parts = String(text).trim().split('\t');
    if (!COMMIT_RE.test(parts[0] || '')) return null;
    return {commit: parts[0], version: parts[1] || null, epoch: Number(parts[2]) || 0};
}

function readLog() {
    const text = readText(files().log);
    if (text === null) return [];
    return text.split(/\r?\n/)
        .map(line => line.replace(ANSI, '').trimEnd())
        .filter(line => line.trim().length)
        .slice(-LOG_LINES);
}

function headCommit() {
    const out = run(['git', '-C', root(), 'rev-parse', 'HEAD']);
    const value = String(out.stdout || '').trim();
    return out.ok && COMMIT_RE.test(value) ? value : null;
}

/* environment() 每次要 fork git/systemctl/systemd-run 四个探测进程，而它既是安装前
 * 的守卫又是状态响应的一部分。这些事实分钟级不会变，缓存 30s，避免面板反复打开、
 * 或进度轮询把服务重启前的宝贵 CPU 花在探测上。 */
let envCache = null;
let envCachedAt = 0;
const ENV_TTL_MS = 30 * 1000;

function environment(now, options) {
    const stamp = now || Date.now();
    // 有效期只看真实时钟：调用方可能传伪造的 now 来做时间判定，不能让它把缓存撑爆。
    const fresh = Date.now() - envCachedAt < ENV_TTL_MS;
    if (!(options && options.force) && envCache && fresh) {
        return Object.assign({}, envCache, {serverTime: new Date(stamp).toISOString()});
    }
    const script = path.join(root(), SCRIPT_REL);
    const value = {
        platform: process.platform,
        root: root(),
        scope: unitScope(),
        script: {exists: fs.existsSync(script), path: SCRIPT_REL.split(path.sep).join('/')},
        git: run(['git', '--version']).ok,
        // systemd 只问「在不在」，别问「健康不健康」：`systemctl is-system-running`
        // 只要有一个 unit 失败就返回 degraded 且退出码非 0（云机上太常见），
        // 用它当判据会把一个完全正常的机器误判成「不能在页面安装」。
        systemd: run(['systemctl', '--version']).ok,
        systemdRun: run(['systemd-run', '--version']).ok,
        node: process.version,
        serverTime: new Date(stamp).toISOString()
    };
    envCache = value;
    envCachedAt = Date.now();
    return value;
}

/* updater 用 `date +%s` 记 epoch（整秒），startedAt 却是本服务的 Date.now()（毫秒）。
 * 直接比 epoch * 1000 >= startedAt，会把「和启动落在同一秒里写下的第一个 phase」当成
 * 上一轮的残留：第一次轮询就读到 running=false，界面卡在准备阶段直接判失败，
 * launch() 的「已有任务在跑」守卫同样被绕过。两边都必须按秒对齐再比。 */
const LAUNCH_GRACE_MS = 45 * 1000;

function jobState(state, phase, result, now, staleMs) {
    const startedAt = state ? Number(state.startedAt) || 0 : 0;
    const startedSec = Math.floor(startedAt / 1000);
    const outcome = result && result.epoch >= startedSec ? result : null;
    const fresh = !!phase && phase.epoch >= startedSec;
    const progressing = fresh && now - phase.epoch * 1000 <= staleMs;
    // 任务已经交出去、phase 文件还没落盘（systemd-run 起 unit 要时间）：这段算运行中。
    const launching = !outcome && !!state && now >= startedAt && now - startedAt <= LAUNCH_GRACE_MS;
    /* 有结论就是结束了。phase 文件在结论之后仍然是「新鲜」的（staleMs 默认 15 分钟），
     * 只看 progressing 会把已经失败的安装持续报成运行中：页面停在第 install 阶段不
     * 收尾、安装按钮一直隐藏，「已有任务在跑」的守卫还会把重试挡在 400 busy 上。 */
    const running = !outcome && (progressing || launching);
    return {startedAt, outcome, fresh, progressing, launching, running};
}

/**
 * 把磁盘上的三个文件归并成界面要的一份状态。
 * status: idle | running | success | failed | stale
 */
function status(options) {
    const opts = options || {};
    const now = opts.now || Date.now();
    const {staleMs} = limits();
    const state = readJson(files().state);
    const phase = readPhase();
    const result = readResult();
    const previous = readPrevious();
    const startedAt = state ? Number(state.startedAt) || 0 : 0;
    const current = service.installed();

    const view = {
        ok: true,
        status: 'idle',
        phase: null,
        phaseAgeMs: 0,
        job: state,
        from: state ? state.from || null : null,
        to: null,
        message: null,
        log: readLog(),
        logAvailable: readText(files().log) !== null,
        rollbackTo: previous,
        canRollback: !!(previous && previous.commit && previous.commit !== current.commit),
        installed: current,
        environment: environment(now),
        serverTime: new Date(now).toISOString()
    };

    if (!state) return view;

    const job = jobState(state, phase, result, now, staleMs);
    const {outcome} = job;

    view.from = Object.assign({}, view.from, {commit: view.from && view.from.commit || (previous ? previous.commit : null),
        version: view.from && view.from.version || (previous ? previous.version : current.version)});

    if (outcome) {
        view.status = outcome.value === 'ok' ? 'success' : 'failed';
        view.phase = outcome.value === 'ok' ? 'done' : 'failed';
        view.to = outcome.detail || null;
        view.message = outcome.value === 'ok' ? null : outcome.detail;
        view.finishedAt = new Date(outcome.epoch * 1000).toISOString();
        return view;
    }
    if (job.running) {
        view.status = 'running';
        view.phase = job.progressing ? phase.value : PHASES[0];
        view.phaseAgeMs = job.progressing ? Math.max(0, now - phase.epoch * 1000) : Math.max(0, now - startedAt);
        view.detail = job.progressing ? phase.detail || null : null;
        return view;
    }
    view.status = 'stale';
    view.phase = phase ? phase.value : null;
    view.phaseAgeMs = phase ? Math.max(0, now - phase.epoch * 1000) : 0;
    // 本进程比这次任务晚起，说明服务已经重启回来了，可 updater 从没写过结论。
    view.message = BOOTED_AT > startedAt ? 'restarted-without-result' : 'no-progress';
    return view;
}

function reject(error, extra) {
    return Object.assign({ok: false, started: false, error}, extra || {});
}

function ensurePrevious(commit, version) {
    const target = files().previous;
    const existing = readPrevious();
    if (existing && existing.commit) return existing;
    if (!commit) return existing;
    try {
        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.writeFileSync(target, commit + '\t' + (version || '') + '\t' + Math.floor(Date.now() / 1000) + '\n');
    } catch (error) {
        /* 备份指针写不下去只影响回滚入口，不该拦下更新本身。 */
    }
    return readPrevious();
}

/**
 * 启动一次安装。kind 为 'update'（跟到分支最新）或 'rollback'（回到记录的 commit）。
 */
function launch(kind, options) {
    const opts = options || {};
    const now = opts.now || Date.now();
    if (opts.confirm !== true) return reject('confirm-required');

    // 守卫必须用实时探测：刚跑完 bootstrap 把脚本补上的那一刻，缓存里的旧结论
    // 不能把这次安装误判成 updater-missing。
    const env = environment(now, {force: true});
    if (env.platform !== 'linux') return reject('unsupported-platform', {environment: env});
    if (!env.git) return reject('git-missing', {environment: env});
    if (!env.script.exists) {
        // 0.2.0 的现场还没有这个脚本：必须先按老办法跑一次 bootstrap，之后就永久可用。
        return reject('updater-missing', {environment: env, hint: 'run-bootstrap-once'});
    }
    // 没有 systemd-run 就别硬来：普通子进程会被重启连坐杀死，留下半截安装。
    if (!env.systemd || !env.systemdRun) return reject('no-systemd-run', {environment: env});

    const current = status({now});
    if (current.status === 'running') return reject('busy', {progress: current});

    const from = service.installed();
    const head = headCommit();
    if (!head) return reject('git-head-unknown', {environment: env});

    const cfg = service.config();
    let rollbackCommit = null;
    if (kind === 'rollback') {
        rollbackCommit = String(opts.commit || (current.rollbackTo && current.rollbackTo.commit) || '').trim();
        if (!rollbackCommit) return reject('no-rollback-target', {progress: current});
        if (!COMMIT_RE.test(rollbackCommit)) return reject('bad-rollback-commit');
        if (rollbackCommit === head) return reject('already-at-target', {progress: current});
    } else {
        const targetBranch = BRANCH_RE.test(String(opts.branch || '')) ? String(opts.branch) : branch();
        if (!/^[0-9]+\.[0-9]+\.[0-9]+/.test(from.version || '')) return reject('version-unknown');
        opts.targetBranch = targetBranch;
    }
    ensurePrevious(head, from.version);

    const dir = stateDir();
    fs.mkdirSync(dir, {recursive: true});
    // 上一轮的结论先清掉，否则这一轮会立刻被读成 success/failed。
    try {
        fs.rmSync(files().phase);
        fs.rmSync(files().result);
    } catch (error) { /* 文件本来就不存在 */ }

    const jobId = kind + '-' + new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
    const record = {
        jobId,
        kind,
        startedAt: now,
        startedIso: new Date(now).toISOString(),
        from: {version: from.version, commit: head, dir: from.dir},
        branch: kind === 'rollback' ? (opts.targetBranch || branch()) : opts.targetBranch,
        rollbackTo: rollbackCommit,
        mode: env.scope,
        script: env.script.path,
        user: typeof process.getuid === 'function' ? String(process.getuid()) : null
    };
    fs.writeFileSync(files().state, JSON.stringify(record, null, 2) + '\n');
    fs.appendFileSync(files().log, '\n===== ' + jobId + ' (' + kind + ') requested from the admin page =====\n');

    const vars = {
        DXC_DIR: root(),
        DXC_STATE_DIR: dir,
        DXC_BRANCH: record.branch || branch(),
        DXC_MODE: env.scope === 'system' ? 'system' : 'user',
        DXC_ROLLBACK: rollbackCommit || ''
    };
    if (kind === 'rollback') vars.DXC_BRANCH = branch();

    const unit = 'dxc-' + kind + '-' + jobId.split('-').slice(1).join('');
    const started = spawnUpdater({script: path.join(root(), SCRIPT_REL), vars, env, unit});
    if (!started.ok) {
        fs.appendFileSync(files().log, '[FAIL] launcher: ' + started.error + '\n');
        return reject('launch-failed', {detail: started.error});
    }
    record.unit = unit;
    fs.writeFileSync(files().state, JSON.stringify(record, null, 2) + '\n');

    return {ok: true, started: true, job: record, unit, environment: env};
}

/** 真正起进程：优先 systemd-run，退化到 detached spawn（仅用于无 systemd 的开发环境）。 */
function spawnUpdater({script, vars, env, unit}) {
    const logFd = fs.openSync(files().log, 'a');
    const launch = launchImpl || defaultLaunch;
    try {
        return launch({script, vars, scope: env.scope, unit, logFd, timeoutSec: limits().timeoutSec});
    } finally {
        try {
            fs.closeSync(logFd);
        } catch (error) { /* 已关闭 */ }
    }
}

function defaultLaunch({script, vars, scope, unit, logFd, timeoutSec}) {
    const args = ['--unit=' + unit, '--collect',
        // oneshot 默认沿用管理器 90s 的启动超时会砍掉一次正常安装，必须放开。
        '--property=Type=oneshot', '--property=TimeoutStartSec=' + (timeoutSec || 2700),
        '--working-directory=' + root()];
    if (scope === 'user') args.splice(1, 0, '--user');
    // systemd-run 不保证透传调用方环境，关键变量显式给过去。
    for (const [key, value] of Object.entries(vars)) args.push('--setenv=' + key + '=' + value);
    /* install.sh 在 set -u 下直接用 ${HOME} 判断 ~/.node-red；transient unit 默认
     * 没有 HOME，缺了它整次安装会在 git reset 之后、npm install 之前退出。服务进程的
     * HOME 就是安装账号的家目录，显式带进 unit。 */
    if (process.env.HOME) args.push('--setenv=HOME=' + process.env.HOME);
    args.push('bash', script);

    const child = spawnImpl('systemd-run', args, {stdio: ['ignore', logFd, logFd], env: Object.assign({}, process.env, vars)});
    child.on('error', error => {
        try {
            fs.appendFileSync(files().log, '[FAIL] systemd-run: ' + (error && error.message) + '\n');
        } catch (ignored) { /* 日志写不进去就算了 */ }
    });
    if (typeof child.unref === 'function') child.unref();
    return {ok: true, command: 'systemd-run', unit};
}

/** environment() 各项 → 页面可翻译的稳定原因码；空数组表示页面内安装可用。 */
function unavailableReasons(env) {
    const missing = [];
    if (env.platform !== 'linux') missing.push('platform');
    if (!env.git) missing.push('git');
    if (!env.systemd) missing.push('systemd');
    if (!env.systemdRun) missing.push('systemd-run');
    if (!env.script.exists) missing.push('script');
    return missing;
}

/**
 * 公开状态（GET /api/update/status）能露出来的那一小撮字段：只有布尔、阶段名和
 * 时间戳，不含绝对路径、安装日志与 git 细节——那些留在 POST /api/update/progress 里。
 * 服务被 install.sh 重启后页面靠这份投影判断「还在跑 / 跑完了 / 起不来」。
 */
function publicState() {
    const now = Date.now();
    const env = environment(now);
    const state = readJson(files().state);
    const phase = readPhase();
    const result = readResult();
    const previous = readPrevious();
    const current = service.installed();
    const {staleMs} = limits();

    // 判据必须和 status() 完全一致，否则页面拿到的 running 会比面板实际该显示的更早结束。
    const job = jobState(state, phase, result, now, staleMs);
    const running = job.running;
    const startedAt = job.startedAt;

    const reasons = unavailableReasons(env);

    return {
        updaterAvailable: reasons.length === 0,
        /* 只给一个布尔，面板就只能永远喊「缺 apply-update.sh」；到底是哪一项没过必须说清楚
         * ——现场多半是服务进程的 PATH 里没有 systemctl，而不是脚本真的没落盘。 */
        updaterReasons: reasons,
        running,
        kind: state ? (state.kind === 'rollback' ? 'rollback' : 'update') : null,
        // 宽限期里 phase 可能还没落盘，阶段照实说成第一步，别让页面以为任务已经跑过去了。
        phase: running ? (job.progressing ? phase.value : PHASES[0]) : null,
        startedAt: running ? startedAt : null,
        canRollback: !running && !!(previous && previous.commit && previous.commit !== current.commit),
        rollbackTo: previous ? {commit: previous.commit, version: previous.version} : null
    };
}

/** 更新 + 重启后回到本进程时调用：把结果并入检查缓存的展示，无副作用。 */
function progress(options) {
    return status(options);
}

function resetState() {
    envCache = null;
    const dir = stateDir();
    for (const name of ['state.json', 'phase', 'result', 'previous']) {
        try {
            fs.rmSync(path.join(dir, name));
        } catch (error) { /* 不存在 */ }
    }
}

module.exports = {
    root,
    setRootOverride,
    SCRIPT_REL,
    files,
    stateDir,
    branch,
    unitScope,
    limits,
    environment,
    status,
    progress,
    publicState,
    launch,
    resetState,
    setRunFactory,
    setLaunchFactory,
    setSpawnFactory,
    start: options => launch('update', options),
    rollback: options => launch('rollback', options)
};
