import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    channelErrorKey, checkForUpdate, getUpdateProgress, getUpdateStatus,
    startUpdateInstall, startUpdateRollback, updatePhaseKey
} from '../public/shared/data/update.mjs';

const require = createRequire(import.meta.url);
const update = require('../lib/update');
const apply = update.apply;
const semver = require('../lib/update/semver.js');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');

const okJson = value => ({status: 200, async json() { return value; }});
const status = (code, body) => ({status: code, async json() { return body; }});

/* 用路由表模拟上游：key 命中 url 子串即返回对应响应，未命中的按 404 处理。 */
function fakeUpstream(routes) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({url, headers: init && init.headers});
        for (const [match, reply] of routes) {
            if (url.includes(match)) return typeof reply === 'function' ? reply(url, init) : reply;
        }
        return status(404, {});
    };
    return {calls, fetchImpl};
}

function withFetch(fetchImpl, run) {
    update.resetCache();
    update.setFetchFactory(fetchImpl);
    return Promise.resolve()
        .then(run)
        .finally(() => update.setFetchFactory(null));
}

/* 两条仓库源都只读 main 的 package.json：更新命令走 git checkout main，
 * 这个版本号才是执行后真正会落地的版本。 */
const RELEASES = {
    gitee: {version: '9.9.8'},
    github: {version: '9.9.7'},
    npm: {'dist-tags': {latest: '9.9.9'}}
};
const ROUTES = [
    ['gitee.com/fatman985KG/dx-compass/raw/main/package.json', okJson(RELEASES.gitee)],
    ['raw.githubusercontent.com/BG7TVF/dx-compass/main/package.json', okJson(RELEASES.github)],
    ['registry.npmmirror.com/dx-compass', okJson(RELEASES.npm)]
];

test('semver compares numerically and honours prerelease ordering', () => {
    assert.equal(semver.compare('0.10.0', '0.2.0'), 1);
    assert.equal(semver.compare('v1.2.3', '1.2.3'), 0);
    assert.equal(semver.compare('1.2.3-rc.1', '1.2.3'), -1);
    assert.equal(semver.compare('1.2.3-rc.2', '1.2.3-rc.10'), -1);
    assert.equal(semver.compare('1.2.3+build.9', '1.2.3'), 0);
    assert.equal(semver.compare('bogus', '1.0.0'), null);
    assert.equal(semver.isNewer('9.9.9', '0.2.0'), true);
    assert.equal(semver.isNewer('0.2.0', '0.2.0'), false);
    assert.equal(semver.isNewer('garbage', '0.2.0'), false);
    assert.equal(semver.isPrerelease('1.0.0-beta.2'), true);
    assert.equal(semver.isPrerelease('1.0.0'), false);
});

test('update check reads main package.json and ignores the higher npm number', async () => {
    const upstream = fakeUpstream(ROUTES);
    await withFetch(upstream.fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.ok, true);
        assert.equal(result.error, null);
        // npm 上的 9.9.9 更高，但页面给的命令只能装到 main，所以结论取仓库清单。
        assert.equal(result.latest.version, '9.9.8');
        assert.equal(result.latest.source, 'gitee');
        assert.equal(result.relation, 'update');
        assert.equal(result.hasUpdate, true);
        assert.deepEqual(result.channels.map(item => [item.source, item.ok]), [
            ['gitee', true], ['github', true], ['npm', true]
        ]);
        assert.match(result.update.command, /bootstrap-gitee\.sh/);
        assert.match(result.update.command, /^curl -fsSL /);
        assert.ok(result.checkedAt);
    });
});

test('a lagging mirror is covered by the GitHub source', async () => {
    await withFetch(fakeUpstream([
        ['gitee.com', okJson({version: '0.2.0'})],
        ['raw.githubusercontent.com', okJson({version: '1.3.0'})],
        ['registry.npmmirror.com', () => status(404, {})]
    ]).fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.latest.version, '1.3.0');
        assert.equal(result.latest.source, 'github');
        assert.equal(result.relation, 'update');
    });
});

test('stable channel skips prerelease and reports current or ahead', async () => {
    const installedVersion = update.installed().version;
    assert.ok(semver.parse(installedVersion), 'package.json must carry a parseable version');
    await withFetch(fakeUpstream([
        ['gitee.com', okJson({version: installedVersion})],
        ['raw.githubusercontent.com', okJson({version: installedVersion + '-rc.1'})],
        ['registry.npmmirror.com', () => status(404, {})]
    ]).fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.ok, true);
        assert.equal(result.latest.source, 'gitee');
        assert.equal(result.relation, 'current');
        assert.equal(result.hasUpdate, false);
        assert.equal(result.channels[1].error, 'bad-response');
        assert.equal(result.channels[2].skipped, true, '未发布的 npm 通道不该报成故障');
        assert.equal(result.channels[2].error, 'not-published');
    });

    await withFetch(fakeUpstream([
        ['gitee.com', okJson({version: '0.0.1'})],
        ['raw.githubusercontent.com', okJson({version: '0.0.1'})],
        ['registry.npmmirror.com', okJson({version: '0.0.1'})]
    ]).fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.relation, 'ahead');
        assert.equal(result.hasUpdate, false);
    });
});

test('registry is the fallback when both repository sources fail', async () => {
    await withFetch(fakeUpstream([
        ['gitee.com', () => status(503, {})],
        ['raw.githubusercontent.com', () => { throw new Error('socket hang up'); }],
        ['registry.npmmirror.com', okJson(RELEASES.npm)]
    ]).fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.ok, true);
        assert.equal(result.latest.source, 'npm');
        assert.equal(result.latest.version, '9.9.9');
        assert.equal(result.relation, 'update');
    });
});

test('unreachable upstreams fail soft so the panel can still show the local version', async () => {
    await withFetch(fakeUpstream([
        ['gitee.com', () => { throw new Error('socket hang up'); }],
        ['raw.githubusercontent.com', () => status(503, {})],
        ['registry.npmmirror.com', okJson('not-a-manifest')]
    ]).fetchImpl, async () => {
        const result = await update.check({force: true});
        assert.equal(result.ok, false);
        assert.equal(result.error, 'all-channels-failed');
        assert.equal(result.relation, 'unknown');
        assert.equal(result.latest, null);
        assert.deepEqual(result.channels.map(item => item.error), ['unreachable', 'http-503', 'bad-response']);
        assert.ok(result.current.version);
    });
});

test('slow channels are cut off by the per-request timeout', async () => {
    const previous = process.env.DX_UPDATE_TIMEOUT_MS;
    process.env.DX_UPDATE_TIMEOUT_MS = '40';
    const hanging = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    try {
        await withFetch(fakeUpstream([
            ['gitee.com', hanging],
            ['raw.githubusercontent.com', hanging],
            ['registry.npmmirror.com', hanging]
        ]).fetchImpl, async () => {
            const result = await update.check({force: true});
            assert.equal(result.ok, false);
            assert.deepEqual(result.channels.map(item => item.error), ['timeout', 'timeout', 'timeout']);
        });
    } finally {
        if (previous === undefined) delete process.env.DX_UPDATE_TIMEOUT_MS;
        else process.env.DX_UPDATE_TIMEOUT_MS = previous;
    }
});

test('the update command is ready to paste: bootstrap downloads, then installs', async () => {
    await withFetch(fakeUpstream([
        ['gitee.com', okJson({version: '9.9.9'})],
        ['raw.githubusercontent.com', okJson({version: '9.9.9'})],
        ['registry.npmmirror.com', () => status(404, {})]
    ]).fetchImpl, async () => {
        const plan = (await update.check({force: true})).update;
        assert.match(plan.command, /^curl -fsSL .*bootstrap-gitee\.sh -o \/tmp\/dxc-bootstrap\.sh && /);
        assert.match(plan.command, /bash \/tmp\/dxc-bootstrap\.sh$/);
        assert.equal(plan.script, 'bootstrap-gitee.sh');
        // bootstrap-gitee.sh 自己 git fetch/reset 到 main 后再 exec install.sh，
        // 所以面板只给这一条命令就够了，不必把 install.sh 也贴出来。
        assert.equal(plan.command.includes('install.sh'), false);
    });
});

test('results are cached and only refreshed when asked', async () => {
    const upstream = fakeUpstream(ROUTES);
    await withFetch(upstream.fetchImpl, async () => {
        const first = await update.check({force: true});
        assert.equal(first.cached, false);
        assert.equal(upstream.calls.length, 3);

        const second = await update.check();
        assert.equal(second.cached, true);
        assert.equal(second.latest.version, '9.9.8');
        assert.equal(upstream.calls.length, 3, 'a cached check must not hit the network again');

        const snapshot = update.status();
        assert.equal(snapshot.ok, true);
        assert.equal(upstream.calls.length, 3, 'status must never reach the network');
        assert.equal(snapshot.lastCheck.latest.version, '9.9.8');
        assert.equal(snapshot.lastCheck.expired, false);
        assert.equal(snapshot.current.package, 'dx-compass');
    });
});

test('update repository posts a force check and reads status without payloads', async () => {
    const seen = [];
    const transport = {
        async getJson(url, options) {
            seen.push(['GET', url, options.timeoutMs]);
            return {ok: true, current: {version: '0.2.0'}, lastCheck: null};
        },
        async postJson(url, body, options) {
            seen.push(['POST', url, body, options.timeoutMs]);
            return {ok: true, relation: 'update'};
        }
    };
    assert.deepEqual(await getUpdateStatus({transport}), {ok: true, current: {version: '0.2.0'}, lastCheck: null});
    assert.deepEqual(await checkForUpdate({transport, force: true}), {ok: true, relation: 'update'});
    assert.deepEqual(seen, [
        ['GET', '/api/update/status', 6000],
        ['POST', '/api/update/check', {force: true}, 25000]
    ]);
});

test('channel error codes collapse onto keys that exist in every locale', () => {
    assert.equal(channelErrorKey('timeout'), 'timeout');
    assert.equal(channelErrorKey('unreachable'), 'unreachable');
    assert.equal(channelErrorKey('not-found'), 'not-found');
    assert.equal(channelErrorKey('bad-response'), 'bad-response');
    assert.equal(channelErrorKey('not-published'), 'not-published');
    assert.equal(channelErrorKey('http-503'), 'http');
    assert.equal(channelErrorKey('socket hang up'), 'other');
    assert.equal(channelErrorKey(undefined), 'other');
});

/* ------------------------------------------------------------------ 页面安装 */

const HEAD_COMMIT = 'c0ffee1234567890abcdef1234567890abcdef12';
const OLD_COMMIT = 'badc0ffee00000001111222233334444555566aa';

function withLinux(t) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {value: 'linux', configurable: true});
    t.after(() => Object.defineProperty(process, 'platform', descriptor));
}

/**
 * 假仓库 + 假 var 目录：脚本存在性、状态文件全在临时目录里，
 * 外部进程用 runFactory 代替，绝不真跑 git/systemctl。
 */
function withFakeRepo(t, {script = true, run} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxc-apply-'));
    if (script) {
        fs.mkdirSync(path.join(dir, 'scripts'), {recursive: true});
        fs.writeFileSync(path.join(dir, 'scripts', 'apply-update.sh'), '#!/bin/sh\nexit 0\n');
    }
    const savedVar = process.env.DXC_VAR_DIR;
    process.env.DXC_VAR_DIR = path.join(dir, 'var');
    apply.setRootOverride(dir);
    apply.setRunFactory(args => {
        if (args[0] === 'git' && args.includes('rev-parse')) return {ok: true, stdout: HEAD_COMMIT + '\n'};
        return run ? run(args) : {ok: true, stdout: ''};
    });
    apply.resetState();
    fs.mkdirSync(apply.files().dir, {recursive: true});
    t.after(() => {
        if (savedVar === undefined) delete process.env.DXC_VAR_DIR;
        else process.env.DXC_VAR_DIR = savedVar;
        delete process.env.DXC_UPDATE_SCOPE;
        apply.setRunFactory(null);
        apply.setLaunchFactory(null);
        apply.setSpawnFactory(null);
        // 顺序要紧：先把 root 指回真仓库再 resetState 会清掉现场的状态文件。
        fs.rmSync(dir, {recursive: true, force: true});
        apply.setRootOverride(null);
    });
    return {dir, files: apply.files()};
}

function writePhase(files, value, epoch, detail) {
    fs.writeFileSync(files.phase, `${value}\t${epoch}\t${detail || ''}\n`);
}

function writeResult(files, value, epoch, message) {
    fs.writeFileSync(files.result, `${value}\t${epoch}\t${message || ''}\n`);
}

function writeState(files, record) {
    fs.writeFileSync(files.state, JSON.stringify(record));
}

test('a fake updater script and state dir isolate every apply test', t => {
    const repo = withFakeRepo(t);
    assert.equal(apply.root(), repo.dir);
    assert.equal(fs.existsSync(repo.files.state), false);
    assert.equal(apply.environment(Date.now()).script.exists, true);
});

test('launch is refused before anything is written unless confirm is set', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const result = apply.start({confirm: false});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'confirm-required');
    assert.equal(result.started, false);
    assert.equal(fs.existsSync(repo.files.state), false, '被拒的请求不能留下任务状态');
});

test('non-linux hosts are refused before any probe is trusted', t => {
    withFakeRepo(t);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true});
    t.after(() => Object.defineProperty(process, 'platform', descriptor));
    const result = apply.start({confirm: true});
    assert.equal(result.error, 'unsupported-platform');
    assert.equal(result.environment.platform, 'darwin');
});

test('a box without the updater script is told to bootstrap once', t => {
    withFakeRepo(t, {script: false});
    withLinux(t);
    const result = apply.start({confirm: true});
    assert.equal(result.error, 'updater-missing');
    assert.equal(result.hint, 'run-bootstrap-once');
    assert.equal(result.environment.script.exists, false);
});

test('no systemd-run means no in-page install: a plain child would be killed', t => {
    withFakeRepo(t, {run: args => ({ok: args[0] !== 'systemd-run', stdout: ''})});
    withLinux(t);
    const result = apply.start({confirm: true});
    assert.equal(result.error, 'no-systemd-run');
    assert.equal(result.environment.systemdRun, false);
});

test('launch records the job and hands the updater its environment', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const launches = [];
    apply.setLaunchFactory(({script, vars, scope, unit, timeoutSec}) => {
        launches.push({script, vars, scope, unit, timeoutSec});
        return {ok: true};
    });
    const result = apply.start({confirm: true});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.started, true);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].script, path.join(repo.dir, 'scripts', 'apply-update.sh'));
    assert.equal(launches[0].vars.DXC_DIR, repo.dir);
    assert.equal(launches[0].vars.DXC_STATE_DIR, repo.files.dir);
    assert.equal(launches[0].vars.DXC_BRANCH, 'main');
    assert.equal(launches[0].vars.DXC_ROLLBACK, '');
    assert.equal(launches[0].timeoutSec, 45 * 60);
    assert.match(launches[0].unit, /^dxc-update-/);
    // 任务落盘，供服务重启后的新进程读；上一轮的结论必须已被清掉。
    const record = JSON.parse(fs.readFileSync(repo.files.state, 'utf8'));
    assert.equal(record.kind, 'update');
    assert.equal(record.unit, launches[0].unit);
    assert.equal(record.from.version, update.installed().version);
    assert.equal(fs.existsSync(repo.files.result), false);
    assert.equal(fs.existsSync(repo.files.phase), false);
    assert.equal(fs.readFileSync(repo.files.log, 'utf8').includes('requested from the admin page'), true);
});

test('a launcher failure is reported instead of a phantom success', t => {
    withFakeRepo(t);
    withLinux(t);
    apply.setLaunchFactory(() => ({ok: false, error: 'ENOENT systemd-run'}));
    const result = apply.start({confirm: true});
    assert.equal(result.ok, false);
    assert.equal(result.error, 'launch-failed');
    assert.match(result.detail, /ENOENT/);
});

test('defaultLaunch asks systemd-run for a oneshot unit that outlives the restart', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    // unitScope() 在 root 下默认就是 system，这一段要验的是 user 作用域的参数形状，
    // 不钉住就只能在一台机器上过（真机 root 部署会直接判失败）。
    process.env.DXC_UPDATE_SCOPE = 'user';
    const seen = [];
    apply.setSpawnFactory((command, args, options) => {
        seen.push({command, args, env: options.env, stdio: options.stdio});
        return {on() {}, unref() {}};
    });
    assert.equal(apply.start({confirm: true}).ok, true);
    const [call] = seen;
    assert.equal(call.command, 'systemd-run');
    assert.ok(call.args.includes('--user'), 'install.sh 会开 linger，用户级 transient unit 才能活过服务重启');
    assert.ok(call.args.includes('--collect'));
    assert.ok(call.args.includes('--property=Type=oneshot'));
    assert.ok(call.args.includes('--property=TimeoutStartSec=2700'));
    assert.ok(call.args.includes('--working-directory=' + repo.dir));
    assert.ok(call.args.some(a => a === '--setenv=DXC_DIR=' + repo.dir));
    assert.ok(call.args.some(a => a === '--setenv=DXC_STATE_DIR=' + repo.files.dir));
    assert.deepEqual(call.args.slice(-2), ['bash', path.join(repo.dir, 'scripts', 'apply-update.sh')]);
    assert.equal(call.env.DXC_DIR, repo.dir);

    // root 装的服务用系统级 unit，不带 --user。
    process.env.DXC_UPDATE_SCOPE = 'system';
    apply.resetState();
    seen.length = 0;
    assert.equal(apply.start({confirm: true}).ok, true);
    assert.equal(seen[0].args.includes('--user'), false);
});

test('a running job blocks a second install instead of racing it', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const now = Date.now();
    writeState(repo.files, {jobId: 'update-x', kind: 'update', startedAt: now - 30000, from: {}});
    writePhase(repo.files, 'install', Math.floor(now / 1000) - 5, 'npm ci');
    const result = apply.start({confirm: true});
    assert.equal(result.error, 'busy');
    assert.equal(result.progress.status, 'running');
    assert.equal(result.progress.phase, 'install');
});

test('status turns the on-disk contract into a verdict', t => {
    const repo = withFakeRepo(t);
    const now = Math.floor(Date.now() / 1000);

    assert.equal(apply.status({now: now * 1000}).status, 'idle');

    writeState(repo.files, {jobId: 'update-a', kind: 'update', startedAt: (now - 60) * 1000, from: {version: '0.2.0'}});
    writePhase(repo.files, 'fetch', now - 20, 'origin main');
    let view = apply.status({now: now * 1000});
    assert.equal(view.status, 'running');
    assert.equal(view.phase, 'fetch');
    assert.equal(view.phaseAgeMs, 20000);

    writeResult(repo.files, 'ok', now - 5, '9.9.9');
    view = apply.status({now: now * 1000});
    assert.equal(view.status, 'success');
    assert.equal(view.phase, 'done');
    assert.equal(view.to, '9.9.9');
    assert.equal(view.message, null);

    writeResult(repo.files, 'fail', now - 5, 'reset-failed');
    view = apply.status({now: now * 1000});
    assert.equal(view.status, 'failed');
    assert.equal(view.message, 'reset-failed');

    // phase 超过 stale 阈值：服务还活着但 updater 不再推进。
    apply.resetState();
    writeState(repo.files, {jobId: 'update-b', kind: 'update', startedAt: (now - 7200) * 1000, from: {}});
    writePhase(repo.files, 'reset', now - 7000, '');
    view = apply.status({now: now * 1000});
    assert.equal(view.status, 'stale');
    assert.equal(view.message, 'restarted-without-result');
    assert.equal(view.phase, 'reset');

    // 结论缺失但本进程比任务更早 => 只能报没进展。
    writeState(repo.files, {jobId: 'update-c', kind: 'update', startedAt: now * 1000 + 60000, from: {}});
    view = apply.status({now: now * 1000});
    assert.equal(view.status, 'stale');
    assert.equal(view.message, 'no-progress');
});

/* 第一次点击必失败的根源：startedAt 是 Date.now()（毫秒），而 scripts/apply-update.sh 用
 * `date +%s` 写 epoch（整秒）。updater 的第一个 phase 几乎必然和启动落在同一自然秒里，
 * 按 epoch * 1000 >= startedAt 比较就把它当成上一轮的残留 —— 首次轮询读到 running=false，
 * 前端立刻判失败、界面停在准备阶段；launch() 的 busy 守卫同样被绕过。 */
test('a phase written in the launch second still belongs to this round', t => {
    const repo = withFakeRepo(t);
    const startedAt = Date.now();
    const sameSecond = Math.floor(startedAt / 1000);
    writeState(repo.files, {jobId: 'update-s1', kind: 'update', startedAt, from: {}});
    writePhase(repo.files, 'prepare', sameSecond, 'git status');

    const view = apply.status({now: startedAt + 1200});
    assert.equal(view.status, 'running', '同一秒里写下的阶段不能被读成上一轮的残留');
    assert.equal(view.phase, 'prepare');

    // 同一份判据也必须管住 busy 守卫，否则第二次点击会再起一个 updater。
    withLinux(t);
    apply.setLaunchFactory(() => ({ok: true}));
    const second = apply.start({confirm: true});
    assert.equal(second.error, 'busy');
    assert.equal(second.progress.status, 'running');
});

test('a verdict written in the launch second is this round outcome, not residue', t => {
    const repo = withFakeRepo(t);
    const startedAt = Date.now();
    writeState(repo.files, {jobId: 'update-s2', kind: 'update', startedAt, from: {}});
    writeResult(repo.files, 'ok', Math.floor(startedAt / 1000), '9.9.9');
    const view = apply.status({now: startedAt + 900});
    assert.equal(view.status, 'success');
    assert.equal(view.phase, 'done');
    assert.equal(view.to, '9.9.9');
});

/* systemd-run 把 unit 跑起来、脚本落到第一个 phase 之间有空档；这段没有 phase 文件，
 * 但任务确实已经交出去了，必须报运行中，否则页面第一轮询就判死。 */
test('the gap between launch and the first phase counts as running', t => {
    const repo = withFakeRepo(t);
    const startedAt = Date.now() - 8000;
    writeState(repo.files, {jobId: 'update-s3', kind: 'update', startedAt, from: {}});

    const view = apply.status({now: startedAt + 8000});
    assert.equal(view.status, 'running');
    assert.equal(view.phase, 'prepare', 'phase 还没落盘也要报第一步，别让页面以为已经跑过去了');
    assert.equal(apply.publicState().running, true, '公开投影的判据必须和 status() 一致');

    // 宽限期之外仍要判 stale，不能让卡死的任务永远装作在跑。
    const stalled = startedAt - 10 * 60 * 1000;
    writeState(repo.files, {jobId: 'update-s4', kind: 'update', startedAt: stalled, from: {}});
    const stale = apply.status({now: stalled + 10 * 60 * 1000});
    assert.equal(stale.status, 'stale');
    assert.equal(apply.publicState().running, false);
});

/* 成功之后绿框和「完成」日志永不消失：updateDetail 一直留着 status:'success'。 */
test('a finished update settles instead of parking a green box on the panel', () => {
    const page = readRepo('public', 'js', 'pages', 'settings-page.mjs');
    assert.match(page, /const UPDATE_DONE_DWELL_MS = \d+ \* 1000;/,
        '成功终态要有一个明确的停留时长，而不是常驻');
    const finish = page.slice(page.indexOf('function finishUpdateWatch()'));
    const body = finish.slice(0, finish.indexOf('\n    }'));
    assert.match(body, /updateSettle = setTimeout\(/, '成功分支要排定自动收尾');
    assert.match(body, /closeUpdateModal\(\)/);
    const close = page.slice(page.indexOf('function closeUpdateModal()'));
    const closeBody = close.slice(0, close.indexOf('\n    }'));
    assert.match(closeBody, /updateDetail = null;/, '收起弹窗必须清掉终态缓存');
    assert.match(closeBody, /wasOpen \|\| cleared/);
    const start = page.slice(page.indexOf('function startUpdateWatch('));
    assert.match(start.slice(0, start.indexOf('\n    }')), /clearUpdateSettle\(\);/,
        '新任务不能被上一轮待触发的自动收尾抹掉');
});

/* 回归：4b341aa 把 running 收敛进 jobState 时丢了「已有结论就不算运行中」这一半，
 * 于是一次已经失败的安装在 phase 仍是「新鲜」的 15 分钟内被持续报成运行中：
 * 页面收不了尾、安装按钮一直隐藏，重试还会被 busy 守卫挡下。 */
test('a verdict ends the job even while its phase is still fresh', t => {
    const repo = withFakeRepo(t);
    const now = Date.now();
    const sec = Math.floor(now / 1000);
    writeState(repo.files, {jobId: 'update-v1', kind: 'update', startedAt: now - 4000, from: {}});
    writePhase(repo.files, 'install', sec, 'npm ci');
    writeResult(repo.files, 'fail', sec, 'install.sh-exit-1');

    const view = apply.status({now});
    assert.equal(view.status, 'failed');
    const failed = apply.publicState();
    assert.equal(failed.running, false, '有结论的安装不能被报成仍在运行');
    assert.equal(failed.phase, null);

    writeResult(repo.files, 'ok', sec, '9.9.9');
    assert.equal(apply.status({now}).status, 'success');
    assert.equal(apply.publicState().running, false, '成功同样要立刻收尾');
});

/* 首次点击失败的回归：失败结论落盘后必须马上允许重试，而不是等 phase 过期。 */
test('a failed install can be retried at once', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const now = Date.now();
    writeState(repo.files, {jobId: 'update-r1', kind: 'update', startedAt: now - 3000, from: {}});
    writePhase(repo.files, 'install', Math.floor(now / 1000), '');
    writeResult(repo.files, 'fail', Math.floor(now / 1000), 'install.sh-exit-1');
    assert.equal(apply.publicState().running, false);

    const launches = [];
    apply.setLaunchFactory(() => {
        launches.push(1);
        return {ok: true};
    });
    const retry = apply.start({confirm: true});
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.started, true);
    assert.equal(launches.length, 1);
});

/* 连续两次点击：跑到一半时第二次必须被 busy 挡下；第一次收尾后第二次要能真正起来。 */
test('two consecutive clicks run one updater at a time and the retry starts', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const launches = [];
    apply.setLaunchFactory(() => {
        launches.push(1);
        return {ok: true};
    });

    assert.equal(apply.start({confirm: true}).ok, true);
    assert.equal(launches.length, 1);
    const blocked = apply.start({confirm: true});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'busy');
    assert.equal(launches.length, 1, '运行中的任务不能因为第二次点击再起一个 updater');

    const sec = Math.floor(Date.now() / 1000);
    writePhase(repo.files, 'install', sec, '');
    writeResult(repo.files, 'fail', sec, 'install.sh-exit-1');
    const closed = apply.publicState();
    assert.equal(closed.running, false, '收尾后页面才能重新露出安装按钮');

    const second = apply.start({confirm: true});
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(launches.length, 2);
});

/* 页面内安装由 systemd-run 起 transient unit，它不继承调用方的 HOME；而 install.sh
 * 在 set -u 下直接引用 ${HOME}，缺了它整次安装会在 reset 之后、装依赖之前退出。 */
test('the updater hands install.sh a HOME so set -u cannot abort it', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    const seen = [];
    apply.setSpawnFactory((command, args) => {
        seen.push({command, args});
        return {on() {}, unref() {}};
    });
    assert.equal(apply.start({confirm: true}).ok, true);
    const home = process.env.HOME;
    assert.ok(home, '测试机自身要有 HOME 才能校验透传');
    assert.ok(seen[0].args.includes('--setenv=HOME=' + home),
        'transient unit 必须显式拿到 HOME，不能指望 systemd-run 继承调用方环境');
    const installer = readRepo('install.sh');
    assert.match(installer, /if \[\[ -z "\$\{HOME:-\}" \]\]/,
        '安装脚本自己也要兜住缺失的 HOME，手动 systemd-run 调用时同样安全');
});

test('public status leaks no paths, logs or git internals', t => {
    const repo = withFakeRepo(t);
    const now = Math.floor(Date.now() / 1000);
    writeState(repo.files, {jobId: 'update-d', kind: 'update', startedAt: (now - 60) * 1000, from: {version: '0.2.0', dir: repo.dir}});
    writePhase(repo.files, 'install', now - 10, 'npm ci');
    fs.writeFileSync(repo.files.log, 'secret absolute path /opt/dx-compass\n');
    const view = apply.publicState();
    assert.equal(view.running, true);
    assert.equal(view.phase, 'install');
    assert.equal(view.kind, 'update');
    const dump = JSON.stringify(view);
    assert.equal(dump.includes(repo.dir), false, '公开状态不得含绝对路径');
    assert.equal(dump.includes('secret'), false, '公开状态不得含安装日志');
    assert.equal(dump.includes('npm ci'), false, '公开状态不得含阶段详情');
});

test('rollback only accepts a recorded commit that is not the current one', t => {
    const repo = withFakeRepo(t);
    withLinux(t);
    assert.equal(apply.rollback({confirm: true}).error, 'no-rollback-target');

    fs.writeFileSync(repo.files.previous, `${OLD_COMMIT}\t0.2.9\t${Math.floor(Date.now() / 1000)}\n`);
    assert.equal(apply.rollback({confirm: true, commit: 'not a commit'}).error, 'bad-rollback-commit');
    assert.equal(apply.rollback({confirm: true, commit: HEAD_COMMIT}).error, 'already-at-target');

    let target = null;
    apply.setLaunchFactory(({vars}) => {
        target = vars.DXC_ROLLBACK;
        return {ok: true};
    });
    const result = apply.rollback({confirm: true});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.job.kind, 'rollback');
    assert.equal(target, OLD_COMMIT);
    assert.equal(apply.status().canRollback, true);
    assert.equal(apply.status().rollbackTo.version, '0.2.9');
});

test('environment probes are cached until a guard forces a fresh look', t => {
    withFakeRepo(t);
    let calls = 0;
    apply.setRunFactory(args => {
        calls += 1;
        return {ok: args[0] !== 'nope', stdout: ''};
    });
    apply.environment(Date.now());
    apply.environment(Date.now());
    assert.equal(calls, 3, 'git/systemctl/systemd-run 各探一次，而且只探命令在不在，不问 systemd 健康不健康');
    apply.environment(Date.now(), {force: true});
    assert.equal(calls, 6);
});

/* 现场误报的根源：`systemctl is-system-running` 只要有一个 unit 失败就返回 degraded
 * 且退出码非 0（云机上极其常见），拿它当判据会把一台完全能升级的机器说成「装不了」，
 * 而面板只有一句「缺 scripts/apply-update.sh」。判据改成存在性探测。 */
test('systemd health never blocks an in-page install', t => {
    const seen = [];
    withFakeRepo(t, {run: args => {
        seen.push(args.join(' '));
        return {ok: true, stdout: ''};
    }});
    withLinux(t);
    const view = apply.publicState();
    assert.equal(view.updaterAvailable, true, JSON.stringify(view.updaterReasons));
    assert.deepEqual(view.updaterReasons, []);
    assert.deepEqual(seen.sort(), ['git --version', 'systemctl --version', 'systemd-run --version']);
    assert.equal(seen.some(cmd => cmd.includes('is-system-running')), false,
        '健康度探测必须彻底移除，否则 degraded 主机永远被误判');
});

test('unavailable reasons name the piece that is actually missing', t => {
    withFakeRepo(t, {run: args => ({ok: args[0] !== 'systemctl', stdout: ''})});
    withLinux(t);
    const view = apply.publicState();
    assert.equal(view.updaterAvailable, false);
    assert.deepEqual(view.updaterReasons, ['systemd'],
        '服务进程里调用不到 systemctl 不能报成「缺 updater 脚本」');
});

test('every failing probe is listed, the updater script included', t => {
    withFakeRepo(t, {script: false, run: args => ({ok: args[0] !== 'systemd-run', stdout: ''})});
    withLinux(t);
    const view = apply.publicState();
    assert.equal(view.updaterAvailable, false);
    assert.deepEqual(view.updaterReasons, ['systemd-run', 'script']);
});

/* 只给一个布尔，面板就只能永远喊同一句话；原因码要能被前端逐条翻译。 */
test('the panel shows the real blocker instead of blaming the updater script', () => {
    const page = readRepo('public', 'js', 'pages', 'settings-page.mjs');
    assert.match(page, /updaterReasons/, '面板必须读后端给出的原因码');
    assert.match(page, /settings\.update\.unavailable\./, '每种阻塞要有独立文案');
    const i18n = readRepo('public', 'js', 'i18n.js');
    for (const reason of ['script', 'git', 'systemd', 'systemd-run', 'platform']) {
        const key = `'settings.update.unavailable.${reason}'`;
        assert.equal(i18n.split(key).length - 1, 2, `${key} 必须同时有 zh 与 en`);
    }
});

test('update repository posts the install contract only', async () => {
    const seen = [];
    const transport = {
        async getJson(url, options) {
            seen.push(['GET', url, options.timeoutMs]);
            return {ok: true, current: {version: '0.3.0'}, install: {running: false}};
        },
        async postJson(url, body, options) {
            seen.push(['POST', url, body, options.timeoutMs]);
            return {ok: true, started: true};
        }
    };
    assert.deepEqual(await getUpdateStatus({transport}), {ok: true, current: {version: '0.3.0'}, install: {running: false}});
    assert.deepEqual(await startUpdateInstall({transport}), {ok: true, started: true});
    assert.deepEqual(await getUpdateProgress({transport}), {ok: true, started: true});
    assert.deepEqual(await startUpdateRollback({transport}), {ok: true, started: true});
    assert.deepEqual(seen, [
        ['GET', '/api/update/status', 6000],
        ['POST', '/api/update/apply', {confirm: true}, 20000],
        ['POST', '/api/update/progress', {}, 8000],
        ['POST', '/api/update/rollback', {confirm: true}, 20000]
    ]);
});

test('phase names map onto keys that exist in every locale', () => {
    assert.equal(updatePhaseKey(null), 'idle');
    assert.equal(updatePhaseKey(''), 'idle');
    for (const phase of ['prepare', 'backup', 'fetch', 'reset', 'install', 'verify']) {
        assert.equal(updatePhaseKey(phase), phase);
    }
    assert.equal(updatePhaseKey('done'), 'done');
    assert.equal(updatePhaseKey('failed'), 'failed');
    assert.equal(updatePhaseKey('rm -rf /'), 'prepare', '未知阶段退化成可读的起点，不把原文塞进界面');
});

/* flow.json 里的路由、lib/auth 的白名单、页面的控件三者是分头改的，最容易出的事故是
 * 加了一个会改磁盘的端点却忘了挂鉴权。这里做交叉校验，把这类遗漏挡在测试里。 */
test('every update route is wired to the facade and gated exactly as intended', () => {
    const auth = require('../lib/auth');
    const flow = JSON.parse(readRepo('flow.json'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const routes = flow.filter(node => node.type === 'http in' &&
        String(node.url || '').startsWith('/api/update/'));
    assert.deepEqual(routes.map(node => `${node.method.toUpperCase()} ${node.url}`).sort(), [
        'GET /api/update/status',
        'POST /api/update/apply',
        'POST /api/update/check',
        'POST /api/update/progress',
        'POST /api/update/rollback'
    ]);

    const caught = new Set(flow.filter(node => node.type === 'catch').flatMap(node => node.scope || []));
    for (const route of routes) {
        const write = route.method !== 'get';
        assert.equal(auth.isProtectedPath(route.url), write,
            `${route.method} ${route.url} 的登录门禁与预期不符`);
        assert.notEqual(route.disabled, true, `${route.url} must not be disabled`);
        const targets = (route.wires || []).flat().map(id => byId.get(id)).filter(Boolean);
        const fn = targets.find(node => node.type === 'function');
        assert.ok(fn, `${route.url} must answer through a function node`);
        assert.match(fn.func, /\bdx\.update\b/, `${fn.name} must go through the dx.update facade`);
        assert.ok(caught.has(fn.id), `${fn.name} must be covered by a catch node`);
        const downstream = (fn.wires || []).flat().map(id => byId.get(id)).filter(Boolean);
        assert.ok(downstream.some(node => node.type === 'http response'),
            `${route.url} must end in an http response`);
    }

    // 公开的状态接口只能给出可公开的投影；日志与绝对路径留在 POST /api/update/progress。
    const statusFn = (byId.get(routes.find(node => node.url === '/api/update/status').id).wires || [])
        .flat().map(id => byId.get(id)).find(node => node && node.type === 'function');
    assert.match(statusFn.func, /payload\.install\s*=\s*dx\.update\.apply\.publicState\(\)/);
    assert.doesNotMatch(statusFn.func, /apply\.status\(\)/,
        'GET /api/update/status 不能返回安装日志与绝对路径');
});

test('the settings page exposes install controls behind a danger confirm and the login gate', () => {
    const html = readRepo('public', 'index.html');
    for (const id of ['updateProgress', 'updatePhase', 'updateElapsed', 'updateLog',
        'btnInstallUpdate', 'btnRollbackUpdate']) {
        assert.ok(html.includes(`id="${id}"`), `index.html must render #${id}`);
    }
    // 默认隐藏：没有可用更新时不该让人看到安装按钮。
    for (const id of ['btnInstallUpdate', 'btnRollbackUpdate']) {
        const tag = html.split(`id="${id}"`)[0].split('\n').pop();
        assert.match(tag, /class="[^"]*\bhidden\b[^"]*"/, `#${id} must start hidden`);
    }

    const page = readRepo('public', 'js', 'pages', 'settings-page.mjs');
    for (const id of ['btnInstallUpdate', 'btnRollbackUpdate']) {
        assert.ok(page.includes(`$('#${id}')`), `settings page must bind #${id}`);
    }
    for (const handler of ['installUpdate', 'rollbackUpdate']) {
        const start = page.indexOf(`async function ${handler}(`);
        assert.ok(start > 0, `${handler} must exist`);
        const body = page.slice(start, page.indexOf('\n    }', start));
        assert.match(body, /showConfirm\(/, `${handler} must confirm before touching the disk`);
        assert.match(body, /danger:\s*true/, `${handler} must be a destructive confirm`);
        assert.match(body, /ctx\.auth[\s\S]{0,40}requireAuth\(\)/, `${handler} must require a session`);
    }
    // 关掉面板要停掉轮询，否则离开设置页还在打后端。
    const close = page.indexOf('function closeConfig(');
    assert.ok(close > 0);
    assert.match(page.slice(close, page.indexOf('\n    }', close)), /stopUpdatePoll\(\)/);
});

/* 现场反馈：点「安装更新」后必须立刻有可见的东西。进度区在可滚动的面板里，
 * 升级又会把服务重启掉，所以以居中弹窗为准：进度条 + 阶段步骤 + 日志。 */
test('the install progress is shown in a centred modal with a bar, steps and a log', () => {
    const html = readRepo('public', 'index.html');
    for (const id of ['updateModal', 'updateModalBar', 'updateModalFill', 'updateModalSteps',
        'updateModalPhase', 'updateModalHint', 'updateModalLog', 'updateModalClose', 'btnUpdateProgress']) {
        assert.ok(html.includes(`id="${id}"`), `index.html must render #${id}`);
    }
    const overlay = html.split('id="updateModal"')[0].split('\n').pop();
    assert.match(overlay, /class="[^"]*\bhidden\b[^"]*"/, '#updateModal must start hidden');
    assert.match(overlay, /class="modal-overlay/, '#updateModal must reuse the modal skin');

    const page = readRepo('public', 'js', 'pages', 'settings-page.mjs');
    for (const id of ['btnUpdateProgress', 'updateModalClose', 'updateModal']) {
        assert.ok(page.includes(`$('#${id}')`), `settings page must bind #${id}`);
    }
    // 阶段顺序要跟 scripts/apply-update.sh 写的 phase 文件一致（restart 由页面补）。
    const script = readRepo('scripts', 'apply-update.sh');
    const steps = page.match(/const UPDATE_STEPS = \[([^\]]*)\]/);
    assert.ok(steps, 'UPDATE_STEPS must be declared');
    for (const phase of steps[1].match(/'([a-z]+)'/g).map(value => value.replace(/'/g, ''))) {
        if (phase === 'restart') continue;
        assert.ok(script.includes(phase), `phase ${phase} must exist in the updater script`);
    }
    for (const handler of ['installUpdate', 'rollbackUpdate']) {
        const start = page.indexOf(`async function ${handler}(`);
        const body = page.slice(start, page.indexOf('\n    }', start));
        assert.match(body, /showUpdateModal\(/, `${handler} must open the progress modal`);
        assert.match(body, /failUpdateModal\(/, `${handler} must report a launch failure in the modal`);
    }
    // 弹窗关掉不能把轮询一起漏掉：关闭按钮要在任务结束后回到面板。
    assert.match(page, /function closeUpdateModal\(\)/);

    const i18n = readRepo('public', 'js', 'i18n.js');
    for (const key of ['settings.update.modal.title', 'settings.update.modal.title.rollback',
        'settings.update.modal.phase.queued', 'settings.update.modal.phase.blocked',
        'settings.update.modal.hint.queued', 'settings.update.modal.hint.failed',
        'settings.update.modal.details', 'settings.update.modal.command',
        'settings.update.modal.close', 'settings.update.modal.hide', 'settings.update.modal.reopen']) {
        assert.equal((i18n.match(new RegExp(`'${key.replace(/\./g, '\\.')}'`, 'g')) || []).length, 2,
            `${key} needs a zh and an en entry`);
    }
});
