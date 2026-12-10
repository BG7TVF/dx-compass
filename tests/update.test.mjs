import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {channelErrorKey, checkForUpdate, getUpdateStatus} from '../public/shared/data/update.mjs';

const require = createRequire(import.meta.url);
const update = require('../lib/update');
const semver = require('../lib/update/semver.js');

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
