'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function walk(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, out);
        else if (/\.(?:js|mjs|json)$/.test(entry.name)) out.push(file);
    }
    return out;
}

function read(...parts) {
    return fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function assertNoMatch(files, pattern, message) {
    for (const file of files) {
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), pattern,
            `${message}: ${path.relative(ROOT, file)}`);
    }
}

test('page controllers use repositories instead of owning transport', () => {
    const files = [
        ...walk(path.join(ROOT, 'public', 'js', 'pages')),
        ...walk(path.join(ROOT, 'public', 'bigscreen'))
            .filter(file => file.endsWith('.mjs'))
    ];
    assert.ok(files.length > 0, 'module page controllers must exist');
    assertNoMatch(files, /\bfetch\s*\(|new\s+WebSocket\b|\bsendBeacon\s*\(/,
        'page controllers must use shared transport/repositories');
});

test('map modules have no network access and data modules have no DOM access', () => {
    assertNoMatch(walk(path.join(ROOT, 'public', 'shared', 'map')),
        /\bfetch\s*\(|new\s+WebSocket\b|\bsendBeacon\s*\(/,
        'map modules must be render-only');
    assertNoMatch(walk(path.join(ROOT, 'public', 'shared', 'data')),
        /\bdocument\.|\bquerySelector\b/,
        'repositories and stores must not access the DOM');
});

test('prediction formulas have one server-side home', () => {
    const files = [
        ...walk(path.join(ROOT, 'public')),
        ...walk(path.join(ROOT, 'lib'))
    ].filter(file => file !== path.join(ROOT, 'lib', 'propagation', 'model.js'));
    assertNoMatch(files,
        /function\s+(?:propIonoAt|propMufAt|propPathWindow|propBandScore|fof2At|mufAt)\s*\(/,
        'prediction formula definitions must live in lib/propagation/model.js');
});

test('我的 SPOT 提醒不随当前视图变化', () => {
    const source = read('public', 'js', 'pages', 'qso-page.mjs');
    const start = source.indexOf('function showSpotAlert(');
    assert.ok(start > 0, 'showSpotAlert must exist in the QSO page');
    const end = source.indexOf('\n    }', start);
    const body = source.slice(start, end);
    // 操作员停在 Spot / 传播 / OP 任一视图都要收到本台被播报的提醒。
    assert.match(body, /queueMySpot\(spot\)/);
    assert.doesNotMatch(body, /\bstate\.view\b/);
});

test('SQL is confined to the storage module', () => {
    const files = walk(path.join(ROOT, 'lib'))
        .filter(file => !file.includes(`${path.sep}storage${path.sep}`));
    assertNoMatch(files,
        /\b(?:SELECT\s+.+\s+FROM|INSERT\s+(?:OR\s+\w+\s+)?INTO|CREATE\s+TABLE|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/i,
        'SQL construction must live in lib/storage');
});

test('domain Node-RED function nodes are thin dx adapters', () => {
    const flow = JSON.parse(read('flow.json'));
    const domainNodes = /^(?:Process (?:dxwatch|RBN) spots|Parse PSKR spot|Parse RadioInfo|Parse QSO|Lookup QSO coords|Delete QSO|Parse Score|Set monitoring|Record into session|Recording (?:control|scheduler)|Sync PSKR subscriptions|Settings: (?:get|save)|Collect propagation data|Reply propagation data|Read monitored calls|Save calls \+ queue backfill|Station state|Build (?:INSERT SQL|query SQL|QSO query|recording query))$/;
    const functions = flow.filter(node => node.type === 'function');
    const nodes = functions.filter(node => domainNodes.test(node.name || ''));
    assert.ok(nodes.length >= 18, 'expected domain adapters in flow.json');
    for (const node of nodes) {
        assert.match(node.func, /\bdx\./, `${node.name} must call the dx facade`);
    }
    for (const node of functions) {
        assert.doesNotMatch(node.func,
            /\b(?:SELECT\s+.+\s+FROM|INSERT\s+(?:OR\s+\w+\s+)?INTO|CREATE\s+TABLE|DELETE\s+FROM)\b/i,
            `${node.name} must not contain SQL`);
        assert.doesNotMatch(node.func, /function\s+(?:hav|bandOf|modeOf|gridToLatLon|gridToLatLng)\s*\(/,
            `${node.name} must not redefine domain formulas`);
        assert.doesNotMatch(node.func, /global\.set\(['"]monitoring['"]/,
            `${node.name} must delegate monitoring state to its module`);
    }
});

test('analysis HTTP routes are registered and wired end to end', () => {
    const flow = JSON.parse(read('flow.json'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const tabs = new Map(flow.filter(node => node.type === 'tab').map(node => [node.id, node]));
    const routes = flow.filter(node => node.type === 'http in' &&
        /^\/api\/analysis(?:\/|$)/.test(node.url || ''));
    const urls = routes.map(node => `${node.method} ${node.url}`).sort();
    assert.deepEqual(urls, ['get /api/analysis/estimate', 'get /api/analysis/paths']);

    for (const route of routes) {
        assert.notEqual(route.disabled, true, `${route.url} must not be disabled`);
        const tab = tabs.get(route.z);
        assert.ok(tab && !tab.disabled, `${route.url} must live in an enabled tab`);
        let pending = [...(route.wires || [])].flat();
        const seen = new Set();
        const functions = [];
        let endsAtResponse = false;
        while (pending.length) {
            const id = pending.shift();
            assert.ok(byId.has(id), `${route.url} wires to missing node ${id}`);
            if (seen.has(id)) continue;
            seen.add(id);
            const node = byId.get(id);
            assert.notEqual(node.disabled, true, `${route.url} chain has disabled node ${id}`);
            if (node.type === 'function') functions.push(node);
            if (node.type === 'http response') endsAtResponse = true;
            pending = pending.concat([...(node.wires || [])].flat());
        }
        assert.ok(functions.length > 0, `${route.url} must run through function nodes`);
        assert.ok(endsAtResponse, `${route.url} must terminate at an http response node`);
        for (const node of functions) {
            assert.match(node.func || '', /\bdx\./, `${node.name} must call the dx facade`);
        }
    }
});

test('multi-statement function nodes emit every message on output 1', () => {
    // Node-RED 会把 return 的数组按 index 映射到输出；单输出节点必须用 [[msg1,msg2]]
    // 包一层，否则除了第一条，其余语句会被丢弃（列迁移、邻台触发器、清理都踩过）。
    const flow = JSON.parse(read('flow.json'));
    const expected = {
        'Add missing columns': /return \[topics\.map\(/,
        'Build retention SQL': /return \[statements\.map\(/
    };
    for (const [name, pattern] of Object.entries(expected)) {
        const node = flow.find(item => item.name === name);
        assert.ok(node, name + ' must exist');
        assert.equal(Number(node.outputs), 1, name + ' must keep a single output');
        assert.match(node.func, pattern,
            name + ' must wrap its message list so every statement is delivered');
    }
});

test('neighbors schema is delivered as one batch statement', () => {
    // 建表语句合并成一条 msg.topic，由 sqlite 节点的 batch 模式一次执行；
    // 多条消息逐条 db.all 会在启动竞态里丢语句。
    const flow = JSON.parse(read('flow.json'));
    const builder = flow.find(node => node.name === 'Create neighbors schema');
    const apply = flow.find(node => node.name === 'Apply neighbors schema');
    assert.ok(builder && apply);
    assert.match(builder.func, /list\.join\('\\n'\)/);
    assert.equal(apply.sqlquery, 'batch');
});

test('http request 节点只有一根出线，成败必须在下游判定', () => {
    /* @node-red/nodes 3.1 的 http-request outputs 固定是 1：senderr:false 时超时、DNS 失败、
     * 非 2xx 也从同一根线出来（payload 变成 "错误串 : url"、statusCode 变成错误码）。
     * 多接一根「报错分支」等于接了个永远收不到消息的死节点，熔断计数也就不会触发。 */
    const flow = JSON.parse(read('flow.json'));
    const http = flow.filter(node => node.type === 'http request');
    assert.ok(http.length >= 7, 'expected the fetch/QRZ/callbook http nodes');
    for (const node of http) {
        assert.ok((node.wires || []).length <= 1, node.name + ' cannot fan out on extra outputs');
    }
    const chain = flow.find(node => node.id === 'dxpos0000000001');
    const callbook = flow.find(node => node.name === 'S4 callbook');
    assert.ok(chain && callbook);
    assert.deepEqual(callbook.wires, [[chain.id]], 'S4 response must return to the chain');
    assert.match(chain.func, /msg\.statusCode/, 'the chain must split success from transport failure');
    assert.doesNotMatch(chain.func, /msg\.step === 'callbookError'/,
        "nothing can ever deliver step='callbookError'");
    const branch = (/else if \(msg\.step === 'callbook'\)[\s\S]*?\n    \}/.exec(chain.func) || [''])[0];
    assert.ok(branch, 'callbook dispatch must be a block');
    assert.match(branch, /chain\.onCallbook\(qso, msg\.pos, body, ctx\)/);
    assert.match(branch, /chain\.onCallbookError\(qso, msg\.pos,/);
});

test('DB startup migrates columns and creates neighbor schema in independent branches', () => {
    const flow = JSON.parse(read('flow.json'));
    const byName = name => flow.find(node => node.name === name);
    // node-red-node-sqlite 只在使用 output 1，多输出接线等于永远不触发。
    for (const node of flow.filter(item => item.type === 'sqlite')) {
        assert.ok((node.wires || []).length <= 1,
            node.name + ' is an sqlite node and cannot fan out on extra outputs');
    }
    const createTable = byName('Create table');
    assert.ok(createTable, 'Create table sqlite node must exist');
    const fanout = byName('Fan out DB init');
    assert.ok(fanout, 'a function node must fan out the DB init branches');
    assert.ok(Number(fanout.outputs) >= 2, 'fan-out node needs an output per branch');
    assert.match(fanout.func, /return\s*\[\[/,
        'fan-out must return nested arrays, otherwise every message goes to output 1');
    assert.deepEqual(createTable.wires, [[fanout.id]],
        'Create table must hand off to the fan-out node');
    for (const name of ['Check extra columns', 'Check spot_id column']) {
        const node = byName(name);
        assert.ok(node, name + ' must exist');
        assert.ok((fanout.wires || []).flat().includes(node.id),
            'fan-out must wire to ' + name);
        const outputIndex = (fanout.wires || []).findIndex(wire => wire.includes(node.id));
        assert.ok(outputIndex >= 0 && outputIndex < Number(fanout.outputs),
            name + ' must be reachable on a real fan-out output');
    }
    // 邻台建表只能跑一次：Create table 会被多条建表消息重复触发，
    // 若跟着扇出一起跑，多次并发 DROP/CREATE 触发器会让触发器随机缺失。
    const neighborsNode = byName('Create neighbors schema');
    assert.ok(neighborsNode, 'Create neighbors schema must exist');
    assert.ok(!(fanout.wires || []).flat().includes(neighborsNode.id),
        'neighbors schema must not be driven by the multi-message fan-out');
    const schemaInject = flow.find(node => node.type === 'inject' &&
        (node.wires || []).flat().includes(neighborsNode.id));
    assert.ok(schemaInject, 'neighbors schema needs its own inject');
    assert.equal(schemaInject.once, true, 'neighbors schema inject must fire once per start');
    assert.ok(Number(schemaInject.onceDelay) >= 1,
        'neighbors schema must wait until the spots table exists');
    for (const name of ['Apply column migrations', 'Apply neighbors schema', 'Create index']) {
        const node = byName(name);
        assert.ok(node, name + ' must exist');
        assert.deepEqual(node.wires, [[]], name + ' must end its branch');
    }
    const warn = byName('Log DB migration error');
    assert.ok(warn && /\bnode\.warn\(/.test(warn.func || ''),
        'migration failures must be logged with node.warn');
    assert.match(warn.func, /isDuplicateColumnError/,
        'duplicate column errors must be recognised as already migrated');
    assert.match(warn.func, /node\.log\('DB migration skipped/, 'duplicates log at info level');
    const addColumns = byName('Add missing columns');
    assert.ok(addColumns, 'Add missing columns node must exist');
    assert.match(addColumns.func, /columnNames\(/, 'node must read the column list explicitly');
    assert.match(addColumns.func, /ALTER skipped/,
        'an unreadable column list must skip ALTERs and warn');
    const catcher = flow.find(node => node.type === 'catch' &&
        (node.wires || []).flat().includes(warn.id));
    assert.ok(catcher, 'a catch node must feed the migration log');
    assert.ok((catcher.scope || []).length >= 3, 'catch must cover the migration sqlite nodes');
});

test('alert seat migration and frequency claim API are wired end to end', () => {
    const flow = JSON.parse(read('flow.json'));
    const byName = name => flow.find(node => node.name === name);
    assert.deepEqual(byName('Create alert rules').wires, [[byName('Build alert seat column query').id]]);
    assert.match(byName('Build alert seat column query').func, /seatColumnQuery/);
    assert.match(byName('Build alert seat migration').func, /migrateSeat/);
    assert.deepEqual(byName('Apply alert seat migration').wires, [[]]);

    const route = byName('POST /api/frequency-claims/:action');
    const change = byName('Change frequency claim');
    assert.deepEqual(route.wires, [[change.id]]);
    assert.equal(change.outputs, 2);
    assert.match(change.func, /dx\.qso\.changeFrequencyClaim/);
    assert.match(change.func, /type: 'frequencyClaims'/);
    assert.ok(change.wires[0].includes(byName('Frequency claim response').id));
    assert.ok(change.wires[1].includes(byName('Broadcast frequency claims').id));
});

test('seat identification API and UDP source header are wired end to end', () => {
    const flow = JSON.parse(read('flow.json'));
    const byName = name => flow.find(node => node.name === name);
    const list = byName('List seat identities');
    const change = byName('Change seat identity');
    assert.deepEqual(byName('GET /api/seats').wires, [[list.id]]);
    assert.match(list.func, /dx\.qso\.listSeatIdentities/);
    assert.deepEqual(byName('POST /api/seats').wires, [[change.id]]);
    assert.match(change.func, /dx\.qso\.changeSeatIdentity/);
    assert.match(change.func, /type: 'seatIdentities'/);
    assert.ok(change.wires[0].includes(byName('Change seat identity').wires[0][0]));
    const auth = byName('N1MM ingest auth');
    assert.match(auth.func, /x-dx-source/);
    assert.match(auth.func, /msg\.n1mmMeta = \{station: String\(station \|\| ''\), ip, port\}/);
});

test('flow node ids are unique', () => {
    const flow = JSON.parse(read('flow.json'));
    const seen = new Set();
    for (const node of flow) {
        assert.ok(!seen.has(node.id), 'duplicate node id ' + node.id + ' (' + node.name + ')');
        seen.add(node.id);
    }
});

test('analysis routes always answer with a JSON error instead of hanging', () => {
    const flow = JSON.parse(read('flow.json'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const downstream = id => {
        const out = [];
        const queue = [id];
        const seen = new Set([id]);
        while (queue.length) {
            const node = byId.get(queue.shift());
            if (!node) continue;
            out.push(node);
            for (const next of (node.wires || []).flat()) {
                if (!seen.has(next)) {
                    seen.add(next);
                    queue.push(next);
                }
            }
        }
        return out;
    };

    for (const url of ['/api/analysis/estimate', '/api/analysis/paths']) {
        const route = flow.find(node => node.type === 'http in' && node.url === url);
        assert.ok(route, url + ' route must exist');
        const chain = downstream(route.id);
        const catcher = flow.find(node => node.type === 'catch' &&
            (node.scope || []).some(id => chain.some(item => item.id === id)));
        assert.ok(catcher, url + ' must have a catch node covering its chain');
        const handler = (catcher.wires || []).flat()
            .map(id => byId.get(id))
            .find(node => node && node.type === 'function' &&
                /msg\.statusCode\s*=\s*500/.test(node.func || ''));
        assert.ok(handler, url + ' catch must build a 500 JSON response');
        assert.match(handler.func, /error:\s*'query-failed'/);
        const response = (handler.wires || []).flat()
            .map(id => byId.get(id))
            .find(node => node && node.type === 'http response');
        assert.ok(response, url + ' error handler must end at an http response node');
    }
});

test('startup readiness probe covers every schema object', () => {
    const flow = JSON.parse(read('flow.json'));
    const inject = flow.find(node => node.type === 'inject' && node.name === 'DB self-check on startup');
    assert.ok(inject && inject.once === true, 'readiness probe must run once on startup');
    assert.ok(Number(inject.onceDelay) < 1, 'probe must start immediately instead of after a guessed delay');
    const query = flow.find(node => node.name === 'Build DB self-check query');
    assert.ok(query, 'probe query builder must exist');
    assert.match(query.func, /dx\.ready\.probeQuery\(\)/);
    const sql = require('../lib/storage/ready-sql.js').probeQuery();
    assert.match(sql, /pragma_table_info\('spots'\)/);
    assert.match(sql, /sqlite_master/);
    for (const token of ['rf_links', 'rf_links_pair', 'control_links', 'control_links_pair', 'alert_rules', 'devices', 'tx_sources']) {
        assert.match(sql, new RegExp(token));
    }
    const check = flow.find(node => node.name === 'Check DB self-check result');
    assert.ok(check, 'probe result handler must exist');
    assert.match(check.func, /dx\.ready\.missing\(/);
    assert.match(check.func, /dx\.ready\.markReady\(\)/);
    assert.match(check.func, /dx\.ready\.markFailed\(/);
    assert.match(check.func, /PROBE_TIMEOUT_MS/);
    assert.match(check.func, /node\.warn\(/);
});

test('operational UI does not render operator callsigns', () => {
    assertNoMatch([
        path.join(ROOT, 'public/js/pages/qso-page.mjs'),
        path.join(ROOT, 'public/bigscreen/wall-cards.mjs')
    ], /opCall/, 'operational UI must not render OpCall');
    // 只有三处豁免允许显示操作员呼号，各自用 opcall-exception 标记圈住：
    // 一是波段占用横条，否则 OP 无法判断是谁占用了某段；
    // 二是席位铭牌，本席位的 OP 必须显示出来；
    // 三是 QSO 顶栏，它只讲「上一条 QSO」，必须说清是哪位 OP 打的。
    // 剔除标记内的代码后，其余 op-page.mjs 仍禁止出现 opCall。
    const opSource = read('public', 'js', 'pages', 'op-page.mjs');
    assert.match(opSource, /\/\* opcall-exception:start \*\/[\s\S]*?opCall[\s\S]*?\/\* opcall-exception:end \*\//,
        'an OpCall exception must wrap a real OpCall use');
    assert.doesNotMatch(
        opSource.replace(/\/\* opcall-exception:start \*\/[\s\S]*?\/\* opcall-exception:end \*\//g, ''),
        /opCall/, 'op-page must not render OpCall outside the band-occupancy strip and the seat nameplate');
    assert.doesNotMatch(read('public', 'index.html'), /id="qOpDist"/);
    // QSO 顶栏的操作员位是第三处豁免：必须存在，且只由上一条 QSO 的 operator 填充。
    const qsoIndex = read('public', 'index.html');
    assert.match(qsoIndex, /<span id="qtOp"><\/span>/, 'the QSO topbar keeps its operator slot');
    assert.match(qsoIndex, /class="qso-topbar" id="qsoTopbar"/, 'the QSO topbar is always shown, placeholders when empty');
    assert.doesNotMatch(read('public', 'bigscreen', 'index.html'), /id="opList"/);
});

test('OP 功放面板：只列本席位链路上的功放，画面永远画出来', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    // 功放归属读服务端沿 RF 连线的投影（ownership.by_seat[seat].amps），
    // 前端不重算走线；只有投影没有结论时才退回全部功放。
    assert.match(op, /const hit = seatOwnership\(\);/);
    assert.match(op, /Array\.isArray\(hit\.view\.amps\)/);
    assert.match(op, /\.filter\(device => allowed\.has\(String\(device\.id\)\)\)/);
    // 没有读数也画刻度：空值安全 + 面板一律走 ampReadings，状态原因压进标签。
    assert.match(op, /function ampReadings\(amp, stale\) \{\r?\n\s*const data = amp \|\| \{\}/);
    assert.match(op, /const face = ampReadings\(amp, stale\);/);
    assert.match(op, /:\s*ampSkeleton\(t\('op\.amp\.none'/);
    assert.match(op, /grid\.innerHTML = ampSkeleton\(t\('op\.amp\.loading'\)/);
    assert.doesNotMatch(op, /op-amp-empty/);
    // 手动设备：上报页面已经收起品牌/型号字段，config 里残留的旧型号不能再印到
    // 功放卡上，否则改成手动设备后 OP 还挂着之前设置的型号。
    assert.match(op, /function ampIdentity\(device, manual\)/);
    assert.match(op, /if \(manual\) return \{brand: '', model: ''\};/);
    assert.match(op, /const identity = ampIdentity\(device, manual\);/);
    assert.match(op, /const reason = manual \? t\('op\.amp\.manual'\)/);

    // 功放容器再缩短到前两列：第 3 列电台卡片，第 4 列天线切换。
    const css = read('public', 'css', 'op.css');
    assert.match(css, /\.op-view > \.op-amp-bay \{ grid-column: 1 \/ 3; grid-row: 3; \}/);
    assert.match(css, /\.op-view > \.op-station-card \{ grid-column: 3; grid-row: 3; \}/);
    // 地图容器同样只占中间两轨的第一轨：右缘与功放容器右缘落在同一条竖线上，
    // 第二轨空出来留给后续内容。
    assert.match(css, /\.op-view > \.op-center \{ grid-column: 2 \/ 3; grid-row: 2; \}/);
    assert.doesNotMatch(css, /\.op-amp-empty/);
});

test('OP 天线切换容器：按钮来自拓扑投影，配色沿用波段占用三态', () => {
    const html = read('public', 'index.html');
    assert.match(html, /<section class="op-card op-antswitch-card">/);
    assert.match(html, /<h3 id="opAntSwitchTitle" data-i18n="op\.antswitch\.title">/);
    assert.match(html, /<div id="opAntSwitch" class="op-antswitch"><\/div>/);

    const css = read('public', 'css', 'op.css');
    // 设备列第 4 列、跨第 2–3 行；天线切换是列内最后一块独立卡片，
    // 与旋转器、塔/切换卡片纵向排列，不再单独占第 3 行第 4 列。
    assert.match(css, /\.op-view > \.op-device-stack \{[\s\S]*?grid-column: 4;[\s\S]*?grid-row: 2 \/ 4;/);
    // 列本身不滚动：天线切换卡固定在列底（flex: 0 0 auto），旋转器卡吃掉剩余高度。
    // 1214/1280 这类窄矮屏上，天线切换卡曾被第 4 行「疑似错误呼号」整张盖住。
    assert.match(css, /\.op-device-stack > \.op-antswitch-card \{ flex: 0 0 auto; \}/);
    assert.match(html, /<div class="op-device-stack">[\s\S]*op-antswitch-card/);
    // 三态配色复用波段占用的绿/红/黄，不另发明一套颜色；墨色同样走 --op-on-*
    assert.match(css, /\.op-antswitch-btn\.free \{ background: var\(--green\); color: var\(--op-on-green\); \}/);
    assert.match(css, /\.op-antswitch-btn\.occupied \{ background: var\(--red\); color: var\(--op-on-red\); \}/);
    assert.match(css, /\.op-antswitch-btn\.preempted \{ background: var\(--yellow\); color: var\(--op-on-yellow\); \}/);

    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const render = (/    function renderAntSwitch\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(render, '天线切换容器必须由 OP 页渲染');
    // 按钮集合与配色只读服务端沿 RF 连线的投影，前端不重算走线
    assert.match(op, /ant_switch/);
    assert.match(render, /reachable/);
    assert.match(render, /switch_color_by_seat/);
    // 标签只显示天线名，不显示占用者
    assert.match(render, /antenna\.name \|\| id/);
    assert.doesNotMatch(render, /routed_by|\bowners\b|opCall/);
    // 点击走既有下发通道：命令交给天线设备，端口由服务端反推
    assert.match(op, /\$\('#opAntSwitch'\)\?\.addEventListener\('click'/);
    assert.match(op, /\{command: 'route', device_id: antennaId\}/);
});

test('OP 旋转器面板跟随已接通天线：切换天线后自动换到该天线所属的旋转器', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const pick = (/    function rotatorDevice\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const route = (/    function pickAntenna\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(pick, '旋转器必须由 OP 页按投影自动派生');
    assert.ok(route, '天线→旋转器配对必须由 OP 页自动派生，供罗盘与覆盖扇区共用');
    // 只认服务端链路里“当前接通天线 + 它的最近旋转器祖先”，链路外一律不显示。
    assert.match(route, /const chain = seatChain\(\);/);
    assert.match(route, /const item = primaryId[\s\S]{0,160}: chain\.find\(entry => entry\.type === 'antenna'\);/);
    assert.match(route, /rotator: rotatorDevices\(\)\[0\] \|\| null/);
    // 派生结果变了就要重建面板（重建键含全部旋转器 id），否则旧天线的罗盘一直留着。
    assert.match(op, /const focusId = rotators\.map\(item => String\(item\.id\)\)\.join\('\|'\)/);
    assert.match(op, /const key = focusId \+ '\|' \+ String\(currentSeat\(\)\);/);
    // 换到另一台旋转器时旧目标角、目标光束与超时计时器一起作废。
    assert.match(op, /if \(focusId !== rotorFocusId\) \{[\s\S]*?clearRotorTarget\(\);/);
});

test('未配置地址的摄像头只提示摄像头问题，不触发天线提示', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const cameraCard = (/    function renderCameraCard\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const configured = (/    function cameraConfigured\(camera\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const seatCameras = (/    function seatCameras\(snapshot, view\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(cameraCard && configured && seatCameras);
    // 取流判定必须与服务端登记口径一致：只有填了 host，/api/cameras/<id>/stream 才会受理。
    assert.match(configured, /String\(cfg\.host \|\| ''\)\.trim\(\) !== ''/);
    // 只显示当前接通天线绑定的那一台摄像头；链路外/未绑定的不再兜底。
    assert.match(seatCameras, /const antennaItem = chain\.find\(item => item\.type === 'antenna'\);/);
    assert.match(seatCameras, /antenna\.config && antenna\.config\.camera/);
    // 未配置分支必须先于"天线未接通"返回，二者不能互换。
    const unconfigured = cameraCard.indexOf('op.camera.unconfigured');
    const idle = cameraCard.indexOf('op.camera.idle');
    assert.ok(unconfigured > 0 && idle > unconfigured,
        'unconfigured camera message must short-circuit before the antenna idle message');
    // 多天线时只选能取流的那台；失败过的画面不随 3 秒轮询重建 <img>。
    assert.match(cameraCard, /cameraForSeat\(snapshot, routed, cameraConfigured\)/);
    assert.match(op, /cameraFailedId = id/);
    assert.match(cameraCard, /cameraFailedId === id/);
    // 11 种语言键一致：zh/en 在 i18n.js，其余 9 种在 i18n-gap.js。
    const dict = read('public', 'js', 'i18n.js');
    const gap = read('public', 'js', 'i18n-gap.js');
    const count = (source) => (source.match(/['"]op\.camera\.unconfigured['"]\s*:/g) || []).length;
    assert.equal(count(dict) + count(gap), 11,
        'op.camera.unconfigured must exist in all 11 locales');
});

test('OP 覆盖扇区点击后保持显示，方位文字常驻，切席位/到位才收回', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const map = read('public', 'js', 'op', 'op-map.mjs');
    const drawCoverage = (/    function drawCoverage\(\) \{[\s\S]*?\n    \}/.exec(map) || [''])[0];
    const bearing = (/    function handleMapBearing\(deg, info\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const clear = (/    function clearRotorTarget\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const active = (/    function activeAzimuth\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(drawCoverage && bearing && clear && active);
    // 扇区只跟旋转器/天线的实际方位；点击目标不进扇区。
    assert.match(drawCoverage, /coverageOutline\(home/);
    assert.match(drawCoverage, /const heading = coverageHeading;/);
    assert.doesNotMatch(drawCoverage, /picked/);
    // 按下/拖动实时预览，松开提交但把 picked 留在原地，覆盖扇区不消失。
    assert.match(map, /addEventListener\('pointerdown'/);
    assert.match(map, /addEventListener\('pointermove'/);
    assert.match(map, /addEventListener\('pointerup'/);
    assert.match(map, /picked = deg;/);
    assert.match(map, /function clearTarget\(\) \{[\s\S]*?picked = null;[\s\S]*?drawCoverage\(\);/);
    // 指针提交后 Leaflet 的补发 click 不能重复下发命令。
    assert.match(map, /suppressClickUntil/);
    // 方位文字：预览与目标都常驻（sticky），只有 clearRotorTarget 收起。
    assert.match(op, /function showMapFlag\(text, sticky\)/);
    assert.match(op, /if \(!sticky\) flag\._timer = setTimeout/);
    assert.match(op, /onPreview: deg => showMapFlag\(t\('op\.map\.target'/);
    assert.match(bearing, /showMapFlag\(t\('op\.map\.target', \{deg: state\.rotorTarget\}\), true\)/);
    // 命令失败也保留这次人工选取，只把原因交给 toast。
    assert.doesNotMatch(bearing, /if \(!ok\) \{[\s\S]{0,240}?clearRotorTarget\(\)/);
    // 扇区朝向不读 rotorTarget：只有人工选取和 clearTarget 才改 picked。
    assert.doesNotMatch(active, /state\.rotorTarget/);
    // 到位、超时、指令完成都不清除人工目标：相关清除路径已经移除。
    assert.doesNotMatch(op, /checkRotorArrival|armRotorTimeout|state\.rotorTimer/);
    // 覆盖长度固定 55°，靠近极点按余量收敛；与点击距离、视口大小无关。
    assert.match(map, /const COVERAGE_RADIUS_DEG = 55;/);
    assert.match(map, /function coverageRadius\(lat\) \{\s*return Math\.min\(COVERAGE_RADIUS_DEG, 90 - Math\.abs\(lat\) - COVERAGE_POLE_MARGIN\);/);
    const outline = (/function coverageOutline\(home, heading\) \{[\s\S]*?\n\}/.exec(map) || [''])[0];
    assert.match(outline, /const radius = coverageRadius\(home\.lat\);/);
    assert.match(outline, /if \(!\(radius > 0\)\) return \[\];/);
    assert.match(outline, /radialSteps = 18/);
    assert.match(outline, /arcSteps = 36/);
    assert.doesNotMatch(outline, /COVERAGE_RADIUS_DEG \*/);
    // 扇区无条件绘制，目标光束只叠加、不替代。
    assert.doesNotMatch(drawCoverage, /distanceKm|target\.lat|beamOutline/);
    // 引入带版本号，浏览器不会继续用缓存的旧模块。
    assert.match(op, /from '\.\.\/op\/op-map\.mjs\?v=\d+\.\d+\.\d+'/);
    // 共用同一台旋转器时 focusId 不变，换席位也必须清掉目标光束。
    assert.match(op, /\$\('#opSeat'\)\?\.addEventListener\('change'[\s\S]*?clearRotorTarget\(\);/);
    // 撤销时四样一起清：方位、光束、扇区、提示文字。
    assert.match(clear, /state\.rotorTarget = null/);
    assert.match(clear, /hideMapFlag\(\)/);
    assert.match(clear, /state\.map\.clearTarget\(\)/);
    // 每次重绘先清空：主副本之外只有经度真的越过 ±180° 才补另一侧那一份，
    // 换方向不会留重影，本台 130E/40° 时右缘被裁、左缘那一小片仍在。
    // 副本不再按像素宽度预筛：容器坐标与图面平移差一点就会把整片判成
    // 「画不出来」，跨日界线的小片随之消失。
    assert.match(map, /function worldShifts\(outline\)/);
    assert.match(drawCoverage, /worldShifts\(outline\)\.forEach/);
    assert.doesNotMatch(drawCoverage, /\[-360, 0, 360\]\.forEach/);
    assert.match(map, /if \(hi > 180\) shifts\.push\(-360\);/);
    assert.match(map, /else if \(lo < -180\) shifts\.push\(360\);/);
    // 转向反馈：命令发出即写「正在转向…/正在停止…」，回执到了再交回设备状态。
    assert.match(op, /function markRotorPending\(id, text\)/);
    assert.match(bearing, /markRotorPending\(rotator\.id, rotorTurningText\(state\.rotorTarget\)\)/);
    assert.match(op, /const turning = pending \|\| \(rotorMoving\(view\)/);
    assert.match(op, /'op\.device\.rotator\.turning'/);
    assert.match(op, /'op\.device\.rotator\.stopping'/);
    // 左右微调：按下先给「正在转向…」，回执后再补一条成功 toast（长按只提示一次）。
    assert.match(op, /if \(!jogNotified\) \{[\s\S]{0,200}?opToast\(/);
    // 轻点也要立刻有状态：pointerdown 里就写，不等 400ms 长按定时器。
    assert.match(op,
        /function jogStart\(rotator, dir\) \{[\s\S]{0,900}?markRotorPending\(rotator\.id, rotorTurningText\(normDeg\(base \+ dir\)\)\);[\s\S]{0,400}?jogTimer = setTimeout/);
    // 快捷格校验：空名称/空角度要提示，0–360 之外直接拒绝而不是折回 40 悄悄存下。
    const savePreset = (/    function savePresetFromForm\(index\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(savePreset, '快捷格保存必须集中在一个函数里');
    assert.match(savePreset, /nameRequired/);
    assert.match(savePreset, /angleRequired/);
    assert.match(savePreset, /azimuth < 0 \|\| azimuth > 360/);
    assert.doesNotMatch(savePreset, /preset', \{n: index \+ 1\}\)/);
    // 席位占位符：device-locked 的 {owner} 必须换成实际席位名，不能原样印出去。
    const note = (/    function errorNote\(result, error\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.match(note, /code === 'device-locked'/);
    assert.match(note, /owner: source\.owner \? seatDisplayName\(source\.owner\)/);
    // 1214/1280/1366 电台卡：主读数带折成两行，频率不再压住模式、MHz 不再被裁成 MH。
    // 断点取 1400，1440 保持原来的一行版式。
    const css = read('public', 'css', 'op.css');
    assert.match(css, /@media \(max-width: 1400px\) \{\s*\.op-station-read \{\s*flex-wrap: wrap;/);
    assert.doesNotMatch(css, /max-width: 1330px/);
    assert.match(css, /\.op-station-hz \{ flex: 0 0 auto; \}/);
});

test('OP 卡片是固定槽位：没有设备也留占位，塔/天线切换仍是设备专属区块', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const flags = (/    function opDeviceFlags\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    const layout = (/    function applyOpLayout\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(flags, '卡片显隐必须由 ownership 投影派生');
    assert.ok(layout, '显隐之后必须重排网格');
    // 参考图的整页布局：席位/地图/视频/天线控制/功放/电台常驻，缺设备时卡内显示占位。
    assert.match(flags, /rotator: true/);
    assert.match(flags, /tower: onChain\('tower'\)/);
    assert.match(flags, /amp: true/);
    assert.match(flags, /camera: true/);
    assert.match(flags, /antswitch: !!\(reachable && reachable\.length\)/);
    assert.match(flags, /station: true/);
    // 隐藏用 display:none 退出网格，可见卡片重新分配 grid-column，保持原顺序不留洞。
    for (const selector of ['.op-device-card', '.op-tower-card', '.op-amp-bay', '.op-camera-card',
        '.op-antswitch-card', '.op-station-card']) {
        assert.match(layout, new RegExp("show\\('" + selector.replace(/\./g, '\\.') + "'"));
    }
    assert.match(layout, /classList\.toggle\('hidden', !visible\)/);
    assert.match(layout, /style\.gridColumn =/);
    // 设备快照每轮轮询、席位切换都要重新套用布局，组合变化无需手动刷新。
    assert.match(op, /renderCameraCard\(\);\s*\n\s*applyOpLayout\(\);/);
    assert.match(op, /function applyOpLayout\(\)/);

    const html = read('public', 'index.html');
    const css = read('public', 'css', 'op.css');
    const left = (/<div class="op-left-col">[\s\S]*?\n            <\/div>/.exec(html) || [''])[0];
    assert.ok(left, '左列容器必须存在');
    const order = ['op-seat-card', 'op-tower-card', 'op-opp-card'].map(cls => left.indexOf(cls));
    assert.ok(order.every(index => index > 0) && order[0] < order[1] && order[1] < order[2],
        '左列顺序必须是 席位 → 塔 → 对手情报');
    // 塔卡不再留在设备列：设备列只剩旋转器与天线切换。
    const stack = (/<div class="op-device-stack">[\s\S]*?\n            <\/div>/.exec(html) || [''])[0];
    assert.ok(stack && stack.includes('op-device-card') && !stack.includes('op-tower-card'));
    assert.match(css, /\.op-view > \.op-left-col \{[^}]*grid-column: 1;[^}]*grid-row: 1 \/ 3;[^}]*flex-direction: column/);
    assert.match(css, /\.op-left-col > \.op-opp-card \{ flex: 1 1 auto;/);
    // 无塔：卡片 hidden、内容清空，左列不留空位，对手情报上移。
    assert.match(op, /const card = \$\('\.op-tower-card'\);[\s\S]{0,120}?card\.classList\.toggle\('hidden', !towers\.length\)/);
    assert.match(op, /if \(!towers\.length\) \{[\s\S]{0,120}?host\.innerHTML = '';/);
    assert.doesNotMatch(op, /op\.tower\.none/);
    // 设备列不再因为「只有塔」而出现。
    assert.match(op, /show\('\.op-device-stack', flags\.rotator \|\| flags\.antswitch\)/);
});

test('OP 双链路：多张旋转器/塔卡纵向排列，卡片长高由设备列滚动，不互相遮挡', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const css = read('public', 'css', 'op.css');
    // 服务端给的是去重后的 rotator_ids / tower_ids，前端逐台渲染卡片。
    assert.match(op, /function chainDevices\(field, type\)/);
    assert.match(op, /function rotatorDevices\(\)/);
    assert.match(op, /function towerDevices\(\)/);
    assert.match(op, /host\.innerHTML = rotators[\s\S]{0,80}?\.map\(\(item, index\) => antennaMarkup\(item, index\)\)\.join\(''\)/);
    assert.match(op, /host\.innerHTML = towers\.map\(tower =>/);
    // 每张罗盘按自己的旋转器 id 更新，不抢第一张卡的选择器。
    assert.match(op, /'.op-antenna\[data-op-device="' \+ String\(rotator\.id\) \+ '"\]'/);
    // 卡片不再整列滚动：旋转器卡吃剩余高度，内容超高只在卡内滚动；
    // 天线切换卡固定在列底，矮屏（1280×720）也不会被挤出可视区。
    assert.match(css, /\.op-device-stack > \.op-device-card \.op-bottom \{[\s\S]{0,120}?max-height: none;/);
    assert.match(css, /\.op-device-stack > \.op-device-card \.op-antenna-split \{[^}]*border-top: 1px solid var\(--border\)/);
    assert.match(css, /\.op-view > \.op-device-stack \{[\s\S]*?overflow: hidden;/);
    assert.match(css, /\.op-device-stack > \.op-device-card \.op-bottom-body \{[\s\S]{0,120}?overflow-y: auto;/);
    // 罗盘高度跟着卡片走（不再是固定 232px 方块），矮屏才放得下全部控件。
    assert.match(css, /\.op-device-stack > \.op-device-card \.op-compass \{[\s\S]{0,200}?min-height: 118px;/);
});

test('QSO 顶栏常驻：没 QSO 也显示占位符，但不回落实时 VFO，也不罗列电台当前频率', () => {
    const qso = read('public', 'js', 'pages', 'qso-page.mjs');
    const top = (/    function renderQsoTopbar\(\) \{[\s\S]*?\n    \}/.exec(qso) || [''])[0];
    assert.ok(top, '顶栏渲染必须集中在一个函数里');
    // 顶栏常驻：不再按有没有 QSO 整条隐藏，缺的字段用占位符补，地图高度不会突变。
    assert.match(top, /bar\.classList\.remove\('hidden'\)/);
    assert.doesNotMatch(top, /classList\.toggle\('hidden', !qso\)/);
    assert.doesNotMatch(top, /if \(!qso\) return;/);
    assert.match(top, /: '--\/--'/);
    // 初始 HTML 就是显示态，进 QSO 视图第一眼就有这一行。
    assert.match(read('public', 'index.html'), /<div class="qso-topbar" id="qsoTopbar">/);
    assert.doesNotMatch(read('public', 'index.html'), /<div class="qso-topbar hidden" id="qsoTopbar">/);
    // 频率/模式/来源只认这条 QSO 与打它的那部电台；不再读 state.radio——
    // 那是「最后上报的电台」，多部电台交替到达时顶栏就会来回跳。
    assert.doesNotMatch(top, /state\.radio\b/);
    assert.match(top, /Number\.isFinite\(qso\.freqKhz\)/);
    assert.match(top, /qso\.mode\) \|\| '—'/);
    // RUN/S&P 按这条 QSO 所属电台判定（席位名优先、RadioNr 次之，认不出就不显示）。
    const pick = (/    function qsoRadio\(qso\) \{[\s\S]*?\n    \}/.exec(qso) || [''])[0];
    assert.match(pick, /qso\.stationName/);
    assert.match(pick, /qso\.radioNr/);
    assert.match(top, /radio && typeof radio\.isRunning === 'boolean'/);
    // 右侧只留归属信息：哪部电台、哪个 OP 打的；电台的实时频率归主面板管。
    assert.match(top, /qso\.operator/);
    assert.match(read('public', 'index.html'), /<span id="qtOp"><\/span>/);
    // 顶栏不再枚举各电台的当前频率（那正是「跳来跳去」的来源）。
    assert.doesNotMatch(top, /liveRadios\(\)/);
});

test('OP 视频监控卡片：与地图同一行轨道，画面按接通天线绑定的摄像头换源', () => {
    const html = read('public', 'index.html');
    assert.match(html, /<section class="op-card op-camera-card">/);
    assert.match(html, /<h3 id="opCameraTitle" data-i18n="op\.camera\.title">/);
    assert.match(html, /<div class="op-camera-body" id="opCameraBody"><\/div>/);
    // 地图标题栏只剩标题与署名：那条「地图固定…点击地图设置旋转器目标方位」的说明整条删掉。
    assert.doesNotMatch(html, /opMapHint/);

    const css = read('public', 'css', 'op.css');
    // 第 2 行第 3 轨：和 .op-center 同处一行轨道，所以高度天然齐平，不需要任何高度算术。
    assert.match(css, /\.op-view > \.op-camera-card \{ grid-column: 3; grid-row: 2;/);
    assert.doesNotMatch(css, /\.op-map-hint/);
    // 画面黑底等比居中，高度跟着行轨道走。
    assert.match(css, /\.op-camera-body img \{[\s\S]*?object-fit: contain;/);

    const op = read('public', 'js', 'pages', 'op-page.mjs');
    assert.doesNotMatch(op, /opMapHint|updateMapHint/);
    // 画面由服务器拉取后分发，浏览器只加载 <img>：不直连摄像头，也不另开一路 WebSocket。
    assert.match(op, /img\.src = '\/api\/cameras\/' \+ encodeURIComponent\(id\) \+ '\/stream';/);
    // 绑定关系本来就在设备快照里（天线 config.camera），这里只查表，不另开数据通道。
    assert.match(op, /antenna\.config \|\| \{\}\)\.camera/);
    // 同一路画面绝不重建 <img>：重建等于每次刷新都重连一次 MJPEG。
    assert.match(op, /if \(cameraShownId === id && host\.querySelector\('img'\)\)/);
});

test('OP 地图：本台位置、本席位与其他席位 QSO、本台 SPOT 都要上图', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const map = read('public', 'js', 'op', 'op-map.mjs');
    const css = read('public', 'css', 'op.css');
    /* shared/geo 的 gridToLatLon 返回 [lat, lon] 数组，而 op-map 的 setHome 只认
     * {lat, lon}。把数组直接递过去等于声明「本台没有位置」，setData 立刻 return，
     * 本台标记、波束扇形、每个席位的 QSO 线、本台 SPOT 一起消失。 */
    const home = (/    function homeLatLon\(\) \{[\s\S]*?\n    \}/.exec(op) || [''])[0];
    assert.ok(home, '本台位置必须由 OP 页换算');
    assert.match(home, /\{\s*lat:/);
    assert.doesNotMatch(home, /return grid \? gridToLatLon\(grid\) : null;/);
    assert.match(map, /const at = next && !Array\.isArray\(next\) \? pointOf\(next\.lat, next\.lon\) : null;/);
    // 接口里没坐标的 QSO 是 lat:null；isFinite(null) 为真，旧写法会把 null 当 (0,0)
    // 交给 Leaflet，marker 的 _latlng 变成 null，addTo 抛出 TypeError 后整个绘制循环
    // 中断——后面的 QSO 弧线一条都画不出来。坐标一律先 Number 再校验。
    assert.match(map, /function pointOf\(lat, lon\) \{[\s\S]*?Number\.isFinite\(north\)[\s\S]*?\n\}/);
    assert.doesNotMatch(map, /if \(!isFinite\(qso\.lat\)/);
    assert.match(map, /const at = pointOf\(qso\.lat, qso\.lon\);\s*if \(!at\) continue;/);
    assert.match(map, /L\.marker\(at, \{/);
    // 图上不止本席位：席位列表 ∪ QSO 里真实出现过的席位，每席位各截一段。
    assert.match(op, /function mapSeatKeys\(current\)/);
    assert.match(op, /qsos: mapQsos\(key, limit\)/);
    assert.match(op, /seatLane: seatLane\(seat\),\s*ownSeat: \(seatKeyForLive\(seat\) \|\| seat\) === own/);
    // 泳道号由 OP 页按席位编号定，地图只负责取色；本席位实线，他席位细虚线。
    assert.match(map, /const lane = laneIndex\(qso\.seatLane !== undefined \? qso\.seatLane : qso\.radioNr\);/);
    assert.match(map, /const own = qso\.ownSeat !== false;/);
    assert.match(map, /const LANE_COUNT = RADIO_COLORS\.length;/);
    assert.match(map, /RADIO_COLORS\.map\(\(fallback, index\) => cssVar\('--op-r' \+ \(index \+ 1\), fallback\)\)/);
    assert.match(map, /className: 'op-map-dot ' \+ \(own \? 'own' : 'other'\)/);
    // 本席位 QSO 与本席位被 spot 的位置都要画成大圆点，别的席位保持小点。
    assert.match(map, /size: own \? 12 : 7/);
    assert.match(map, /radius: 6, color: spotColor, fillColor: spotFill/);
    assert.match(css, /\.op-map-dot\.own i \{\s*width: 12px;\s*height: 12px;\s*border-radius: 50%;\s*transform: none;/);
    assert.ok(css.indexOf('.op-map-dot.own i') > css.indexOf('.op-map-dot.r2 i'),
        '大圆点必须排在泳道形状规则之后，否则 r2 的菱形会盖掉它');
    // 席位多于两个时颜色不能塌回 --op-r1。
    assert.match(css, /\.op-map-dot\.r3 i \{ background: var\(--op-r3\)/);
    assert.match(css, /\.op-map-dot\.r6 i \{ background: var\(--op-r6\)/);
    assert.match(css, /\.op-map-dot\.other i \{/);
    // 本台 SPOT 仍按本席位电台的波段与模式族挑选。
    assert.match(op, /spots: spotsForSeat\(key\)/);
});

test('OP 地图：连线一律大圆绘制，换日线处打断重画', () => {
    const map = read('public', 'js', 'op', 'op-map.mjs');
    const layers = read('public', 'shared', 'map', 'layers.mjs');
    /* 点击地图得到的旋转器目标线以前直接 L.polyline 两点连线：墨卡托直线在
     * 远方位时方向失真，跨 180° 经线时还会横穿整幅图。它现在与 QSO/SPOT 弧线
     * 同源，整个地图文件里不再允许出现任何未走大圆的两点连线。 */
    assert.doesNotMatch(map, /L\.polyline\(/);
    const rotator = (/    function drawRotatorLine\(\) \{[\s\S]*?\n    \}/.exec(map) || [''])[0];
    assert.ok(rotator, '旋转器目标线必须自成函数');
    assert.match(rotator, /addTrackPaths\(map, trackPaths\(home\.lat, home\.lon, target\.lat, target\.lon, 64\)/);
    assert.match(rotator, /group: rotatorLayer\.group/);
    /* 打断重画由共享层负责：trackPaths 按世界副本切成多段，每段各自成一条
     * polyline，跨日更线时在两侧边缘分别收尾。 */
    assert.match(layers, /export function addTrackPaths\(map, paths,/);
    assert.match(layers, /\(paths \|\| \[\]\)\.map\(path => leaflet\.polyline\(path/);
    /* 世界全景下一度线约 1.4px，周边 QSO 的连线全长不到 15px。最淡那一档一旦
     * 回到 1px + 低透明度 + 短虚线，线就等于没画，图上只剩点。 */
    const arcs = (/                group: qsoLayer\.group,[\s\S]*?dashArray: own \? null : '5 5'/
        .exec(map) || [''])[0];
    assert.ok(arcs, 'QSO 连线必须由 addTrackPaths 按本席位/其他席位两档绘制');
    assert.match(arcs, /weight: own \? 2 : 1\.4,/);
    assert.match(arcs, /opacity: own \? 0\.9 : 0\.62,/);
    assert.doesNotMatch(map, /opacity: own \? 0\.6 : 0\.34,/);
});

test('摄像头设备：白名单只放行取流地址，天线绑定摄像头 id', () => {
    const model = read('lib', 'devices', 'model.js');
    assert.match(model, /antenna: \['preferred', 'camera'\]/);
    // 白名单已删 brand / model（docs/device-field-matrix.md §8 U5：全 lib 无消费者，
    // config.brand 的消费者只有 amp / rotator / switch）。
    assert.match(model, /camera: \['host', 'port', 'protocol', 'username', 'password',/);
    assert.match(model, /camera: \['onvif', 'snapshot', 'rtsp'\]/);
    // 口令只存 username / password 一份：URL 里的 userinfo 落库前剥掉。
    assert.match(model, /function scrubUrlAuth\(value\)/);
    assert.match(model, /invalid-config-fps/);

    const service = read('lib', 'devices', 'service.js');
    // 摄像头没有任何上报通道：状态该显示「无状态源」，不是「状态未知」。
    assert.match(service, /NO_STATE_SOURCE_TYPES = new Set\(\[[\s\S]*?'camera'/);
    // 设备快照是摄取登记表的唯一同步入口，换天线/改地址都走这一条路径。
    assert.match(service, /cameras\.sync\(devices\)/);

    // 分发端点：settings.httpNodeMiddleware 在 Node-RED 3.x 开不了新端点，
    // 唯一被验证过的挂载点是本地节点模块体内的 RED.httpNode.use。
    const hubNode = read('nodes', 'camera-hub.js');
    assert.ok(fs.existsSync(path.join(ROOT, 'nodes', 'camera-hub.html')),
        'Node-RED 只加载有同名 .html 兄弟文件的本地节点');
    assert.match(hubNode, /RED\.httpNode\.use\(handler\);/);
    assert.match(hubNode, /\/api\/cameras\/discover/);
    assert.match(hubNode, /require\('\.\.\/lib\/ready\.js'\)/,
        '手写路由同样要过就绪门闩，否则冷启动会撞上未迁移的库');
});

test('cold-start entry points wait for the readiness gate', () => {
    const gate = read('nodes', 'ready-gate.js');
    assert.ok(fs.existsSync(path.join(ROOT, 'nodes', 'ready-gate.html')),
        'Node-RED only loads a local node file when a sibling .html exists');
    assert.match(gate, /RED\.httpNode\.use\(/,
        'the gate must be a global middleware registered before http-in routes');
    assert.match(gate, /flows:started/,
        'the gate must wait for http-in routes to be registered');
    assert.match(gate, /prependListener\('upgrade'/,
        'websocket upgrades must also wait for route registration');
    assert.match(gate, /ready\.whenReady\(\)/);
    assert.match(gate, /require\('\.\.\/lib\/ready\.js'\)/);
    assert.match(gate, /schema-init-failed/);

    const flow = JSON.parse(read('flow.json'));
    const gated = [
        'Parse PSKR spot',
        'Parse RadioInfo',
        'Parse QSO',
        'Parse Score',
        'Build INSERT SQL',
        'Build alert rules query',
        'Build alert index query',
        'Station state query',
        'Build retention SQL',
        'Prepare rotator poll',
        'Prepare tower release',
        'Prepare tower watchdog',
        'Run device polls',
        'Run tower release on start',
        'Run tower watchdog'
    ];
    for (const name of gated) {
        const node = flow.find(item => item.type === 'function' && item.name === name);
        assert.ok(node, name + ' must exist');
        assert.match(node.func, /ready\.whenReady\(\)/, name + ' must await schema readiness');
    }
});

test('schema self-check builder does not await the gate it feeds', () => {
    const flow = JSON.parse(read('flow.json'));
    const builder = flow.find(node => node.name === 'Build DB self-check query');
    assert.doesNotMatch(builder.func, /whenReady/,
        'schema probing must not wait on the gate it is responsible for resolving');
});

test('global gate holds HTTP and WebSocket until schema and flows are ready', async () => {
    const ready = require('../lib/ready.js');
    const gatePath = path.join(ROOT, 'nodes', 'ready-gate.js');
    delete require.cache[require.resolve(gatePath)];

    const middleware = [];
    const listeners = {};
    const upgrades = [];
    const emitted = [];
    require(gatePath)({
        httpNode: {use(fn) { middleware.push(fn); }},
        server: {
            prependListener(name, fn) { if (name === 'upgrade') upgrades.push(fn); },
            emit(name, req, socket, head) { if (name === 'upgrade') emitted.push(req); }
        },
        events: {on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); }},
        log: {info() {}},
        nodes: {createNode() {}, registerType() {}}
    });
    assert.equal(middleware.length, 1, 'HTTP gate must be registered once');
    assert.equal(upgrades.length, 1, 'upgrade gate must be registered once');

    let nextCalled = false;
    let status = 0;
    let body = '';
    const res = {
        setHeader() {},
        end(payload) { body = payload; },
        get statusCode() { return status; },
        set statusCode(value) { status = value; }
    };
    const held = new Promise(resolve => {
        middleware[0]({}, res, () => { nextCalled = true; resolve(); });
    });

    const socket = {
        destroyed: false,
        on() {},
        destroy() { this.destroyed = true; }
    };
    const wsRequest = {url: '/ws'};
    upgrades[0](wsRequest, socket, Buffer.alloc(0));

    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(nextCalled, false, 'request must not pass while schema is pending');
    assert.equal(emitted.length, 0, 'websocket upgrade must be held while routes are pending');

    ready.markReady();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(nextCalled, false, 'schema alone is not enough; routes must be registered');
    assert.equal(emitted.length, 0);

    for (const listener of listeners['flows:started'] || []) listener();
    await held;
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(nextCalled, true);
    assert.equal(status, 0);
    assert.equal(body, '');
    assert.equal(emitted.length, 1, 'held websocket upgrade must be re-emitted once routes are up');
    assert.equal(emitted[0], wsRequest);
    assert.equal(socket.destroyed, false);
});

test('read-only wall keeps an exact static whitelist and GET/HEAD boundary', () => {
    const source = read('bigscreen', 'server.js');
    assert.match(source, /const\s+STATIC\s*=\s*\{/);
    assert.match(source, /req\.method\s*!==\s*'GET'\s*&&\s*req\.method\s*!==\s*'HEAD'/);
    assert.doesNotMatch(source, /express\.static|sendFile\s*\(/,
        'wall must not switch to broad static directory serving');
});

test('频率联动：电台卡片、服务端判定与轮询链路都在约定位置', () => {
    const html = read('public', 'index.html');
    assert.match(html, /<section class="op-card op-station-card">/);
    assert.match(html, /<div class="op-station-body" id="opStationBody"><\/div>/);
    assert.match(html, /<input type="checkbox" id="opBandLink">/,
        '联动开关必须是界面里看得见的复选框，不是藏在菜单里的暗桩');

    const op = read('public', 'js', 'pages', 'op-page.mjs');
    assert.match(op, /function renderStationCard\(\) \{/);
    assert.match(op, /renderAntSwitch\(\);\s*\n\s*renderStationCard\(\);/,
        '电台卡片要和天线切换一起进渲染链');
    assert.match(op, /const radio = radioOf\(currentSeat\(\)\);/,
        '收发状态/频率/模式按当前席位取电台状态');
    assert.doesNotMatch(op, /radioOf\(state\.seat\)/,
        '电台状态不存在 state.seat 这个键，取错了整张卡片会静默显示未绑定');
    assert.match(op, /\$\('#opBandLink'\)\?\.addEventListener\('change'/);
    assert.match(op, /await setBandLink\(seat, want/,
        '开关联动状态写服务端，不用浏览器本地偏好');
    assert.match(op, /function stationSeatKey\(\) \{[\s\S]*?antSwitchSeatHit\(\)/,
        '联动必须按服务端席位键存取，和天线切换同一口径');

    // 收发指示必须跟着报文走：卡片曾经只靠 3 秒一轮的 loadDevices 重绘，
    // 电台早就收着了灯还红着，比 QSO 地图的本台状态慢一个数量级。
    const stationTick = op.slice(op.indexOf('function handleStation() {'),
        op.indexOf('function handleQso('));
    assert.ok(stationTick.length > 40, 'handleStation 必须存在');
    assert.match(stationTick, /renderStationCard\(\);/,
        'radio 报文一到就要重绘电台卡片，不能等轮询');
    assert.match(read('public', 'js', 'main.mjs'),
        /case 'radio':[\s\S]*?ctx\.op\.handleStation\(\);/,
        'radio 报文要同时喂给 OP 视图');

    // 卡片加密：读数带 + 四格副读数 + 贴底结论栏，三行缺一行就又变成空卡片。
    assert.match(op, /class="op-station-read /,
        '主读数带：波段牌、大号频率、模式/异频、收发灯');
    assert.match(op, /class="op-station-meta"/,
        '副读数四格：电台、接通天线、可达天线、心跳');
    const stationCss = read('public', 'css', 'op.css');
    assert.match(stationCss, /\.op-view \.op-station-card\[data-tx="1"\]/,
        '发射态描边要带 .op-view 加权，否则被后面的通用卡片描边整条覆盖');
    assert.match(stationCss, /\.op-station-read \{[\s\S]*?min-height: 40px;/,
        '读数带设了下限，窄容器里不能把大号频率数字上下裁掉');
    assert.match(stationCss,
        /\.op-station-meta \{[\s\S]*?grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/,
        '四格副读数永远一行等宽：换成 3+1 会把上行读数挤扁');
    assert.match(op, /'op\.station\.reason\.' \+ last\.reason/,
        '没动手的判定也要出文案，不能静悄悄');

    const api = read('public', 'shared', 'data', 'devices.mjs');
    assert.match(api, /export function setBandLink\(seat, enabled/);
    assert.match(api, /action: 'band-link'/);

    const model = read('lib', 'devices', 'model.js');
    assert.match(model, /antenna: \['preferred', 'camera'\]/,
        '优先天线与摄像头绑定都要过 config 白名单，否则落不了库');

    const ownership = read('lib', 'devices', 'ownership.js');
    assert.match(ownership, /preferred: !!\(antenna\.config && antenna\.config\.preferred === true\)/);

    const service = read('lib', 'devices', 'service.js');
    assert.match(service, /const bandLink = require\('\.\/band-link\.js'\)/);
    assert.match(service, /band_link: bandLink\.view\(global\)/,
        '快照要带联动状态，界面才不用另开一条请求');
    assert.match(service, /if \(action === 'band-link'\)/);
    assert.match(service, /async function bandLinkTick\(global, rows, now\)/);
    assert.match(service, /bandLinkTick,[\s\S]*\n\};/);

    const flow = JSON.parse(read('flow.json'));
    const byId = new Map(flow.map(node => [node.id, node]));
    const poll = byId.get('dxdev00000000b0');
    assert.ok(poll, '频率联动要有自己的轮询 inject');
    /* 安全网从 2 秒压到 1 秒：现场换波段到下发必须 ≤1 秒，
     * 主路径是 N1MM 报文触发的 Band link kick，轮询只兜底。 */
    assert.equal(poll.repeat, '1');
    assert.equal(poll.once, true, '重启后第一轮不等频段变化');
    const run = byId.get('dxdev00000000b3');
    assert.match(run.func, /dx\.devices\.bandLinkTick\(global, msg\.payload, new Date\(\)\)/);
    assert.deepEqual(run.wires[1], ['dxc000000000000e'],
        '判定结果要广播，其它浏览器才会跟着刷新');

    const i18n = read('public', 'js', 'i18n.js');
    for (const key of ['no-antenna', 'occupied', 'ambiguous', 'single-band', 'preferred',
        'only', 'already', 'tx-active', 'route-failed']) {
        const hits = i18n.split("'op.station.reason." + key + "'").length - 1;
        assert.equal(hits, 2, 'op.station.reason.' + key + ' 需要中英两套文案');
    }
    assert.equal(i18n.split("'dev.form.preferred'").length - 1, 2);
});

test('QSO 顶栏/速率/落点的数据口径', () => {
    const qso = read('public', 'js', 'pages', 'qso-page.mjs');
    const norm = (/    function normalizeRadio\(source, seat\) \{[\s\S]*?\n    \}/.exec(qso) || [''])[0];
    assert.ok(norm, 'normalizeRadio 必须存在');
    // 服务端 seats / RadioInfo 都带 isRunning，归一化时不能丢，
    // 否则 QSO 顶栏的 RUN/S&P 徽标永远是 "—"。
    assert.match(norm, /isRunning/);

    // 速率图固定 12 个桶，桶宽可调：汇总必须按 12×桶宽 的窗口换算成 "/h"。
    assert.match(qso, /const perHour = bucketMin > 0/);
    assert.match(qso, /total \* 60 \/ \(bucketMin \* QSO_RATE_BUCKETS\)/);

    // 没有 lat/lon 的 QSO 先认 gridsquare；过期标记要同步从 state.qsos 摘掉。
    assert.match(qso, /gridToLatLon\(String\(qso\.grid\)\.trim\(\)\)/);
    assert.match(qso, /state\.qsos = state\.qsos\.filter\(item => item\.n1mmId !== id\)/);
    assert.doesNotMatch(qso, /if \(qso\.lat !== null && qso\.lat !== undefined\) addQsoMarker\(qso\)/,
        '历史加载不能先按 lat 过滤，否则 gridsquare 兜底永远走不到');
    assert.match(read('public', 'js', 'settings-model.mjs'), /grid: row\.gridsquare \|\| ''/);

    // “我的 SPOT”历史按新→旧回放，超出上限必须按到期时间淘汰最早一条。
    assert.match(qso, /entry\._dieAt < oldest/);

    // 地图上的“我的 SPOT”点：spot_call 是被听的台（本台），de 才是监听台；
    // tooltip 与告警卡片的 DE 都必须用 de，缺失时用占位符而不是本台呼号。
    const spotter = (/    function spotterOf\(spot\) \{[\s\S]*?\n    \}/.exec(qso) || [''])[0];
    assert.ok(spotter, 'spotterOf 必须存在');
    assert.match(spotter, /spot\.de/);
    assert.doesNotMatch(spotter, /spot_call/);
    const addSpot = (/    function addMySpot\(spot, bornAt\) \{[\s\S]*?\n    \}/.exec(qso) || [''])[0];
    assert.ok(addSpot, 'addMySpot 必须存在');
    assert.match(addSpot, /spotterOf\(spot\) \|\| '—'/);
    assert.doesNotMatch(addSpot, /spot\.spot_call/);
    assert.match(qso, /const de = spotterOf\(spot\);/);
});

test('大屏地球的 SPOT/QSO 落点字段与数据规范一致', () => {
    const globe = read('public', 'bigscreen', 'wall-globe.mjs');
    // spots 行没有 callsign / spotters_callsign：被听的台是 monitored_call/spot_call，SPOT 台是 de。
    assert.match(globe, /row\.monitored_call \|\| row\.spot_call/);
    assert.match(globe, /row\.de \|\| row\.spotters_callsign/);
    assert.match(globe, /dxLatLonOf\(row\)/);
    // QSO 行的网格列是 gridsquare，不是 grid/loc；弧线与脉冲同一口径。
    assert.match(globe, /row\.grid \|\| row\.gridsquare \|\| row\.loc/);
    assert.ok((globe.match(/row\.gridsquare/g) || []).length >= 2,
        'drawQso 和 pulse 都要能读到 gridsquare');
});

test('Spot 单元格计数反映当前可见标记，过期与超限都会回减', () => {
    const spot = read('public', 'js', 'pages', 'spot-page.mjs');
    const sync = (/    function syncCellCount\(cell\) \{[\s\S]*?\n    \}/.exec(spot) || [''])[0];
    assert.ok(sync, '单元格计数必须集中在一个回写函数里');
    // 口径 = 当前可见标记数：直接由 markers 推导，而不是加一减一的累计值。
    assert.match(sync, /cell\.markers\.length/);
    // TTL 到期走 removeMarker，必须同步回减。
    const rem = (/    function removeMarker\(cell, group\) \{[\s\S]*?\n    \}/.exec(spot) || [''])[0];
    assert.ok(rem, 'removeMarker 必须存在');
    assert.match(rem, /syncCellCount\(cell\)/);
    // 超过 markerMax 的裁剪分支也要回减。
    assert.match(spot, /cell\.markers\.shift\(\)[\s\S]{0,400}?syncCellCount\(cell\)/,
        'markerMax 裁剪后必须同步计数');
    assert.doesNotMatch(spot, /cell\.count\+\+/, '计数不能只增不减');
});

test('大屏首屏 KPI 使用含占位的 QSO 总数', () => {
    const page = read('public', 'bigscreen', 'wall-page.mjs');
    assert.match(page, /renderKpi\(state\.station, state\.qsoRows, state\.qsoCount\)/);
    assert.doesNotMatch(page, /renderKpi\(state\.station, state\.qsoRows\);/,
        '首屏重绘不能把 total 退回成明细行数');
});

test('告警命中黑匣子记录规则与 SPOT 归属', () => {
    const flow = JSON.parse(read('flow.json'));
    const node = flow.find(item => item.func && item.func.includes('alertHitInsert'));
    assert.ok(node, 'alertHitInsert 调用节点必须存在');
    assert.match(node.func, /hit\.rules\[0\]\.id/);
    assert.match(node.func, /hit\.rules\.map\(r => r && r\.name\)/);
    assert.match(node.func, /kind: hit\.kind/);
    assert.match(node.func, /de: hit\.de \|\| spot\.de/);
    assert.match(node.func, /source: hit\.source \|\| spot\.source/);
});

test('录制状态与定时计划会落库并在重启后恢复', () => {
    const flow = JSON.parse(read('flow.json'));
    const find = needle => flow.find(item => item.func && item.func.includes(needle));
    // 建表：录制明细表 + 状态快照表都要在启动时创建。
    assert.ok(find('createRecordingTable'), '录制明细建表节点缺失');
    assert.ok(find('createRecordingStateTable'), '录制状态建表节点缺失');
    // 控制：先写快照再回响应。
    const control = find('dx.recording.control');
    assert.match(control.func, /stateUpsert/);
    assert.match(control.func, /msg\._recReply/);
    // 定时器：仅在状态变化时写库。
    const scheduler = find('dx.recording.tick');
    assert.match(scheduler.func, /result\.changed/);
    assert.match(scheduler.func, /stateUpsert/);
    // 重启恢复：启动查询 + restore 回填 global。
    assert.ok(find('recording.stateQuery'));
    assert.match(find('recording.restore').func, /recording\.restore\(global, msg\.payload\)/);
    // 恢复出厂必须清掉快照，否则重启即复活。
    assert.match(find('dx.storage.recording.clearState').func, /recording\.clearState/);
});

test('浏览器端模块都能被解析', () => {
    // 前端是原生 ES module，没有构建步骤：任何一行语法错误都只在浏览器里炸，
    // 而模块一旦解析失败，整棵依赖树都不会执行——页面空白、点什么都没反应。
    // 上面那些文本断言抓不到这种错误，必须真解析一遍。
    const files = walk(path.join(ROOT, 'public')).filter(file => file.endsWith('.mjs'));
    assert.ok(files.length >= 40, 'expected the whole browser module graph, got ' + files.length);
    for (const file of files) {
        let stderr = '';
        try {
            execFileSync(process.execPath, ['--check', file], {stdio: 'pipe'});
        } catch (error) {
            stderr = String(error.stderr || error.message).trim();
        }
        assert.equal(stderr, '', path.relative(ROOT, file) + ' 解析失败：\n' + stderr);
    }
});

test('设置页保存后不关面板：改设置要连着调几轮，靠 toast 反馈', () => {
    const page = read('public', 'js', 'pages', 'settings-page.mjs');
    const start = page.indexOf('async function saveConfig(');
    assert.ok(start > 0, 'saveConfig 必须存在');
    const body = page.slice(start, page.indexOf('\n    }', start));
    // 保存只给反馈、不收面板；关面板交给 × 或切视图。
    assert.doesNotMatch(body, /closeConfig\(\)/);
    assert.match(body, /await flushAll\(\)/, '不关面板也要先把防抖补丁冲下去');
    assert.match(body, /showToast\(ctx\.t\('saved'\)\)/);
    assert.match(body, /showToast\(ctx\.t\('saveFail'\)\)/);
    // 手动关闭的入口必须还在，去掉自动关不能把人留在设置页出不去。
    assert.match(read('public', 'index.html'), /data-close="configPanel"/);
});

test('OP 地图走在线瓦片，图源可切换且仍锁死在单个世界', () => {
    const base = read('public', 'shared', 'map', 'base-map.mjs');
    const surface = read('public', 'shared', 'map', 'surface.mjs');
    const map = read('public', 'js', 'op', 'op-map.mjs');
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const html = read('public', 'index.html');

    /* 瓦片只铺一份世界：noWrap + bounds 是「只绘制一个世界」的根，
     * 换成在线底图后这条约束必须由瓦片层自己保证，而不是靠容器裁切。 */
    const tile = (/export function createTileLayer\(provider[\s\S]*?\n\}/.exec(base) || [''])[0];
    assert.ok(tile, 'createTileLayer 必须存在');
    assert.match(tile, /noWrap: true/);
    assert.match(tile, /bounds: options\.bounds \|\| WORLD_BOUNDS/);

    // 在线瓦片压在内置陆地之下，并且能整层摘掉，切回离线时才重建陆地/国界。
    assert.match(base, /const clearTile = \(\) => \{[\s\S]*?map\.removeLayer\(tile\)/);
    assert.match(surface, /export const MAP_PANES = \{\n\s*'map-tiles': \d+,\n\s*'map-land'/);
    assert.match(surface, /tileOptions: \{pane: 'map-tiles'/);
    const baseMode = (/    function applyBaseMode\(\) \{[\s\S]*?\n    \}/.exec(surface) || [''])[0];
    assert.ok(baseMode, '在线/离线底图互斥收放必须自成函数');
    assert.match(baseMode, /base\.setTileProvider\(provider\)/);
    assert.match(baseMode, /base\.clearTile\(\)/);
    assert.match(baseMode, /setLayerVisible\(map, landOverlay, !online\(\) && land\.show\)/);
    assert.match(baseMode, /setLayerVisible\(map, borderLayer, !online\(\) && borders\.show\)/);
    assert.match(surface, /function setProvider\(next\) \{[\s\S]*?applyBaseMode\(\);\s*fit\(\)/);
    // 换底图不能顺手把主题色漏掉：重建陆地层后在线模式下仍要藏起来。
    const theme = (/    function refreshTheme\([\s\S]*?\n    \}/.exec(surface) || [''])[0];
    assert.match(theme, /if \(online\(\)\) setLayerVisible\(map, landOverlay, false\)/);

    // OP 侧：图源来自参数而不是写死 'offline'，可选项 = 离线 + TILE_PROVIDERS。
    assert.match(map, /export const OP_MAP_SOURCES = \['offline', \.\.\.Object\.keys\(TILE_PROVIDERS\)\]/);
    assert.match(map, /createOpMap\(container, \{onBearing, onPreview, canRotate, provider\} = \{\}\)/);
    assert.doesNotMatch(map, /provider: 'offline'/);
    assert.match(map, /provider: activeProvider,/);
    // 视角约束照旧：一个世界、按容器宽度锁到最大级别、不缩放不平移。
    // widthOnly：任何宽高比都让 -180…180 铺满宽度，日界线小片不会被裁掉。
    assert.match(map, /view: \{kind: 'world', lockZoom: true, range: OP_VIEW_RANGE, widthOnly: true\}/);
    assert.match(map, /interaction: \{zoom: false, pan: false, click: true\}/);
    assert.match(map, /resize: \{observe: true, debounce: \d+\}/);
    // 容器变大后级别必须还能抬上去：Leaflet 的 getBoundsZoom 会把结果夹在当前
    // maxZoom 里，而 lockZoom 上一轮就把旧级别写进了 maxZoom，不先解开就永远铺不满宽度。
    assert.match(surface, /TILE_PROVIDERS,[\s\S]*?\} from '\.\/base-map\.mjs(\?v=[\d.]+)?'/);
    assert.match(surface, /const TILE_NATIVE_MAX_ZOOM = Math\.max\(0, \.\.\.Object\.values\(TILE_PROVIDERS\)/);
    const fit = (/^function fitTo\(map, view\) \{[\s\S]*?\n\}/m.exec(surface) || [''])[0];
    assert.ok(fit, 'fitTo 必须存在');
    assert.match(fit, /if \(view\.lockZoom\) map\.setMaxZoom\(TILE_NATIVE_MAX_ZOOM\);\n\s*if \(Array\.isArray\(view\.range\)/);
    assert.match(fit, /if \(view\.lockZoom\) map\.setMaxZoom\(zoom\);\n\s*return zoom;/);
    assert.match(map, /setProvider\(key\) \{\n\s*const next = OP_MAP_SOURCES\.includes\(key\)/);

    // 切换入口：地图标题栏上的下拉，选择只落在本地，不改服务端设置。
    assert.match(html, /<span class="op-map-source"><select id="opMapSource" class="op-map-source-select"><\/select><\/span>/);
    // 切换器不能长得像一行说明文字：自绘箭头、正文字色、22px 控件高度都是「可点」的线索。
    const opCss = read('public', 'css', 'op.css');
    assert.match(opCss, /\.op-map-source::after \{[\s\S]*?border-right: 1\.5px solid var\(--accent\);/);
    const sourceRule = (/\.op-map-source-select \{([\s\S]*?)\n\}/.exec(opCss) || ['', ''])[1];
    assert.ok(sourceRule, '.op-map-source-select 样式必须存在');
    assert.match(sourceRule, /appearance: none;/);
    assert.match(sourceRule, /height: 22px;/);
    assert.match(sourceRule, /font-size: 11px;/);
    assert.match(sourceRule, /color: var\(--text\);/);
    assert.match(op, /provider: preferredMapSource\(\)/);
    assert.match(op, /\$\('#opMapSource'\)\?\.addEventListener\('change'/);
    assert.match(op, /saveMapSource\(state\.map\.provider\)/);
    assert.match(op, /select\.innerHTML = OP_MAP_SOURCES\.map\(key => '<option value="'/);
    // 在线底图的署名就是图源名，「离线海岸线与国界」只在离线模式下说。
    assert.match(op, /\$\('#opMapCredit'\)\.textContent = source === 'offline'[\s\S]*?t\('op\.map\.fixedBorders'\)/);
    // 没手动切过的台位跟随设置里的「底图」。
    assert.match(op, /function syncMapSource\(\) \{\n\s*if \(loadMapSource\(\)\) return;/);

    // 新选项文案必须 11 语言齐全，否则切语言时下拉里会漏出键名。
    const offline = dict => (dict.match(/'settings\.field\.tiles\.option\.offline'/g) || []).length;
    assert.equal(offline(read('public', 'js', 'i18n.js')) +
        offline(read('public', 'js', 'i18n-gap.js')), 11,
        'settings.field.tiles.option.offline 必须覆盖 11 种语言');
});

test('device-page error map keeps ACK fallbacks wired', () => {
    const devices = read('public', 'js', 'pages', 'devices-page.mjs');
    // ack 超时现在按「已下发未验证」返回 202，但设备页仍要认得这两个码，
    // 避免将来从别的路径冒出来时只显示通用错误。
    assert.match(devices, /'ack-timeout': 'dev\.error\.ack-timeout'/);
    assert.match(devices, /'ack-id-missing': 'dev\.error\.ack-id-missing'/);
    const i18n = read('public', 'js', 'i18n.js') + read('public', 'js', 'i18n-gap.js');
    for (const key of ['dev.error.ack-timeout', 'dev.error.ack-id-missing']) {
        assert.equal((i18n.match(new RegExp("['\"]" + key.replace(/\./g, '\\.') + "['\"]\\s*:", 'g')) || []).length,
            11, key + ' 必须覆盖 11 种语言');
    }
});

test('antenna-switch feedback survives snapshot redraw and keeps its colour', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    // 反馈不能写进会被 renderAntSwitch 重建的 .op-device-result：
    // 必须先存进常驻状态，再在重绘后恢复到标题旁的 #opAntSwitchNote。
    assert.match(op, /let antSwitchNotice = null;/);
    assert.match(op, /function paintAntSwitchNote\(\)/);
    assert.match(op, /antSwitchNotice = \{[\s\S]{0,220}level: ok \? \(level === 'warn' \? 'warn' : \(level === 'good' \? 'good' : 'ok'\)\) : 'bad'/);
    /* 重绘后要恢复提示：innerHTML 之后到 paintAntSwitchNote 之间是「未回读/已确认」
     * 的判定块（含联动兜底分支），窗口按这段代码的长度给足。 */
    assert.match(op, /host\.innerHTML = '<div class="op-antswitch-track op-device">'[\s\S]{0,2600}paintAntSwitchNote\(\);/);
    assert.doesNotMatch(op, /note\.textContent = info\.unconfirmed/,
        '重绘仍直接覆盖标题旁提示，未回执提示会在下一次快照刷新时消失');
    /* 旧的失败/未验证提示要有作废条件：通路已被回读确认、或超过提示寿命，
     * 否则 broker 恢复、联动又切了几轮，OP 上还挂着上一轮的红字。 */
    assert.match(op, /function noticeSuperseded\(info\)/);
    assert.match(op, /function noticeExpired\(\)/);
    /* 设备已回执但未回读：常驻提示必须写成「已回执·未回读」，不能只是一闪的反馈。 */
    assert.match(op, /antSwitchAcked = !!\(info\.unconfirmed && info\.acked\)/);
    assert.match(op, /t\('op\.antswitch\.acked'\)/);

    // 标题旁提示与 .op-bottom-note 同元素，必须用更高特异性压过灰色。
    const css = read('public', 'css', 'op.css');
    assert.match(css, /\.op-bottom-note\.op-antswitch-pending\s*\{[^}]*color: var\(--yellow\)/);
    assert.match(css, /\.op-bottom-note\.bad\s*\{[^}]*color: var\(--red\)/);
});

test('preset command rows keep clamp and preset identity when the form saves', () => {
    const page = read('public', 'js', 'pages', 'devices-page.mjs');
    // 界面没有 clamp 编辑入口：必须用隐藏字段把 preset 命令的 transform/preset 原样带回，
    // 否则保存已存在的预设切换器会 400（select.outlet 需要 range）。
    assert.match(page, /name="cmd_transforms"/);
    assert.match(page, /name="cmd_preset"/);
    assert.match(page, /binding\.transform = transform/);
    assert.match(page, /command\.preset = true/);
});

test('OP treats a client-side command timeout as sent-but-unacknowledged', () => {
    const page = read('public', 'js', 'pages', 'op-page.mjs');
    assert.match(page, /error\.name === 'TimeoutError' \|\| error\.name === 'AbortError'/);
    assert.match(page, /t\('op\.device\.commandUnacked'\), 'warn'/);
});

test('device page exposes an ACK switch and gives RF-link/delete feedback', () => {
    const page = read('public', 'js', 'pages', 'devices-page.mjs');
    // MQTT 自定义设备必须有显式 ACK 开关（勾选沿用原配置，取消写 ack:false）。
    assert.match(page, /name="custom_ack"/);
    assert.match(page, /name="custom_ack_json"/);
    assert.match(page, /access\.ack = false/);
    // 连线落在空白/同端口要提示；删除成功要有 toast（确认框原本已存在）。
    assert.match(page, /t\('dev\.rf\.dropHint'\)/);
    assert.match(page, /t\('dev\.deleteDone'\)/);
    const css = read('public', 'css', 'devices.css');
    assert.match(css, /\.dev-rf-port::after\s*\{[^}]*inset:\s*-6px/);
    });

test('OP antenna field and canvas keep band, overlap and selection affordances', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* 表外波段或当前波段没有覆盖天线时，「天线」字段一律置 --，
     * 不能把切换器上停着的上一副当成当前读数。 */
    assert.match(op, /function stationAntennaRead\(view\)/);
    assert.match(op, /if \(!band\) \{\s*return \{text: '--', cls: 'none', title: t\('op\.station\.outOfBand'\)/);
    assert.match(op, /\.includes\(band\)/);
    /* 当前接通的天线改用强调色底色，不再只靠红色（会和失败红撞色）。 */
    assert.match(op, /op-antswitch-btn ' \+ cls \+[\s\S]{0,160}is-current/);
    /* 波段拦截是提示，不是红色的「指令发送失败」：同步与 HTTP 异常两条路径都要拦住。 */
    assert.match(op, /result\.error === 'band-mismatch'/);
    assert.match(op, /body\.error === 'band-mismatch'/);
    /* 点某副天线与整波段无候选要说两套话，统一由 bandBlockedMessage 分流。 */
    assert.match(op, /bandBlockedMessage\(t, \{/);
    assert.equal((op.match(/bandBlockedMessage\(t, \{/g) || []).length, 2);
    const css = read('public', 'css', 'op.css');
    assert.match(css, /\.op-antswitch-btn\.is-current\s*\{[^}]*background: var\(--accent\)/);
    assert.match(css, /\.op-device-result\.good\s*\{\s*color: var\(--green\)/);
    assert.match(css, /\.op-bottom-note\.good\s*\{\s*color: var\(--green\)/);

    const page = read('public', 'js', 'pages', 'devices-page.mjs');
    // 完全重叠的两张卡：再点一次循环到下层，下层不再永远点不中。
    assert.match(page, /function nodesAt\(event\)/);
    assert.match(page, /pick = stack\[\(index \+ 1\) % stack\.length\]/);
    // 没有选中时也说清删除入口在哪，不再只在选中后才凭空出现。
    assert.match(page, /dev\.inspector\.deleteHint/);
});

test('switch presence and ACK markers keep one shared source of truth', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* 有 ACK 的成功回执用绿色成功态文案；天线切换标题旁也必须能落成 good，不再只是灰字。 */
    assert.match(op, /'op\.device\.commandConfirmed'/);
    assert.match(op, /level === 'good' \? 'good' : 'ok'/);
    assert.match(op, /classList\.toggle\('good'/);

    const page = read('public', 'js', 'pages', 'devices-page.mjs');
    // 画布卡片和属性面板读同一份 status；状态行已有结论时不再并排补「在线/离线」。
    assert.match(page, /const status = deviceStatus\(device\.id\);/);
    assert.match(page, /const covered = status\.state === 'online'/);
});

test('stale antenna-switch notice is cleared by the next successful switch', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* 联动切换的继电器矩阵只有 unverified、没有 ports，unconfirmed 恒真；
     * 旧提示的作废条件不能再依赖它，只看提示之后有没有新的回读/回执。 */
    assert.match(op, /function noticeSuperseded\(info\)/);
    assert.match(op, /antSwitchNotice\.level === 'ok' \|\| antSwitchNotice\.level === 'good'/);
    assert.doesNotMatch(op, /info\.unconfirmed === true \|\| !Array\.isArray\(info\.routed\)/);
    // 202 且 ack 正常的成功下发即刻撤掉上一次的红/黄提示。
    assert.match(op, /function clearStaleAntSwitchNotice\(\)/);
    assert.match(op, /result\.ack !== false\) clearStaleAntSwitchNotice\(\)/);
});

test('switch success requires the readback positions to match the commanded route', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* 「已发送·未回读」要落到具体回读位置：设备没动时不能凭心跳升级成成功。 */
    assert.match(op, /function antSwitchMismatch\(info\)/);
    assert.match(op, /t\('op\.antswitch\.unackedMismatch', \{pos: mismatch\.value\}\)/);
    // 电台卡的结论栏与天线切换区共用同一句未回执提示（黄色）；
    // 电台卡传的是 ant_switch 投影，比对函数要认这种入参。
    assert.match(op, /const antSwitch = ant && ant\.ant_switch/);
    assert.match(op, /antSwitchMismatch\(antSwitch\)/);
    assert.match(op, /source\.ant_switch \|\| \(Array\.isArray\(source\.route_ids\)/);
    /* 切换命令的说法以回读为准：未回执/位置不一致时不能写「指令已发送」。 */
    assert.match(op, /const switchCommand = \(body\.command === 'select' \|\| body\.command === 'route'\)/);
    assert.match(op, /antSwitchUnconfirmed \? t\('op\.antswitch\.unconfirmed'\)/);
    /* 回读命中后按 400ms 连刷，不等 3 秒轮询。 */
    assert.match(op, /function scheduleSwitchFollowUp\(\)/);
    assert.match(op, /if \(switchCommand\) scheduleSwitchFollowUp\(\);/);
    /* 提示只被同一走线上的切换器顶掉。 */
    assert.match(op, /const ids = info && Array\.isArray\(info\.route_ids\)/);
    assert.match(op, /function seatSwitchUnconfirmed\(\)/);

    const i18n = read('public', 'js', 'i18n.js');
    assert.match(i18n, /'op\.antswitch\.unconfirmed': '已发送，设备未回执（命令可能已执行）'/);
    assert.match(i18n, /'op\.antswitch\.unackedMismatch': '已发送，设备未回执（回读位置仍为 \{pos\}）'/);
});

test('acked + 口位不一致：先写回读位置，且提示不被同一笔命令的 ACK 顶掉', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* 回读到了但位置不对，比「已回执·未回读」更具体：两处（天线区、电台卡）都要先说位置。 */
    const pendingBlock = op.slice(op.indexOf('function paintAntSwitchNote()'));
    assert.ok(pendingBlock.indexOf("t('op.antswitch.unackedMismatch'") <
        pendingBlock.indexOf("t('op.antswitch.acked')"), '天线区 mismatch 要排在 acked 前面');
    const linkBlock = op.slice(op.indexOf('function linkNoteText(entry)'));
    assert.ok(linkBlock.indexOf("t('op.antswitch.unackedMismatch'") <
        linkBlock.indexOf("t('op.antswitch.acked')"), '电台卡同样以 mismatch 优先');
    /* 只有「后续的新回读结果」能覆盖这条原因，同一笔命令的 ACK 不算新结果。 */
    assert.doesNotMatch(op, /sw\.acked === true && info && info\.acked === true/);
    assert.match(op, /const ids = info && Array\.isArray\(info\.route_ids\)/);
});

test('切换提示按 acked 分档：已回执与未回执都说清回读位置', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const i18n = read('public', 'js', 'i18n.js');
    // 两档文案：已回执 → 「已回执·未回读（回读位置仍为 X）」；未回执 → 「已发送，设备未回执…」。
    assert.match(i18n, /'op\.antswitch\.ackedMismatch': '已回执·未回读（回读位置仍为 \{pos\}）'/);
    assert.match(i18n, /'op\.antswitch\.unackedMismatch': '已发送，设备未回执（回读位置仍为 \{pos\}）'/);
    const uses = op.match(/antSwitchAcked\s*\n?\s*\? t\('op\.antswitch\.ackedMismatch'/g) || [];
    const other = op.match(/antSwitch\.acked\s*\n?\s*\? t\('op\.antswitch\.ackedMismatch'/g) || [];
    assert.ok(uses.length + other.length >= 3, '三处提示都要区分 acked 前缀，实际 ' + uses.length + other.length);
});

test('当前 acked/mismatch 现算文案优先于上一轮 pending 提示', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    /* pending 与 warn 都要能被现算结果盖掉；只有结论类（band/bad/good）保留优先级。 */
    assert.match(op, /const keep = antSwitchNotice && \(antSwitchNotice\.kind === 'band'/);
    assert.match(op, /const stale = antSwitchNotice && !keep \? live : null;/);
    assert.match(op, /const show = stale \|\| antSwitchNotice \|\| live;/);
    // 波段拦截是结论：两处拦截分支都要打 band 标记。
    assert.equal((op.match(/'band'/g) || []).length >= 2, true, '两处波段拦截都要标 band');
});

test('切换成功文案带天线名，且资源版本位引用一致', () => {
    const op = read('public', 'js', 'pages', 'op-page.mjs');
    const i18n = read('public', 'js', 'i18n.js');
    const html = read('public', 'index.html');
    const main = read('public', 'js', 'main.mjs');
    assert.match(i18n, /'op\.device\.commandConfirmedSwitch': '已切换到 \{ant\}（设备已回执）'/);
    /* 口径分档：没收到 ACK 时不能写「设备已回执」，按回读事实写「回读已确认」。 */
    assert.match(i18n, /'op\.device\.switchConfirmedReadback': '已切换到 \{ant\}（回读已确认）'/);
    assert.match(i18n, /'op\.device\.switchConfirmedReadback': 'Switched to \{ant\} \(readback confirmed\)'/);
    /* 手动点天线、快照跳变、服务端 switch-verified 推送必须共用同一句成功文案：
     * 任何一条自己写文案都会让「（设备已回执 / 回读已确认）」再次丢失。 */
    /* 文案拼装收敛到 link-notice 的 successText：本函数只把「原天线/目标天线」
     * 与分档喂进去，自己不许再拼文案。 */
    assert.match(op, /function antSwitchSuccessText\(antennaName, acked, fromName\) \{[\s\S]{0,400}?return successText\(t, \{/);
    assert.equal((op.match(/antSwitchSuccessText\(/g) || []).length, 3,
        '定义一次 + 绿字助手一次 + 手动下发一次，别处不许自己拼文案');
    /* 绿字只有一个落点：快照跳变与服务端 switch-verified 推送都走 announceSwitchSuccess。 */
    assert.equal((op.match(/announceSwitchSuccess\(/g) || []).length, 3,
        '定义一次 + 快照确认与服务端推送各调用一次');
    assert.ok(!op.includes('op.antswitch.switched'), '旧的无回执后缀文案不能再回来');
    // 本次改过的资源：op-page / main / i18n / op.css，版本位必须真的变了且引用处一致。
    assert.match(html, /js\/main\.mjs\?v=(2\.4\.60)/);
    assert.match(html, /js\/i18n\.js\?v=2\.4\.60/);
    assert.match(html, /css\/op\.css\?v=1\.6\.13/);
    assert.match(main, /op-page\.mjs\?v=2\.4\.60/);
});
