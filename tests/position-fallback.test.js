'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const qsoApi = require('../lib/qsos');
const storage = require('../lib/storage');
const {gridCenter, gridAccuracy} = require('../lib/radio/maidenhead.js');

const position = qsoApi.position;
const callbooks = qsoApi.callbooks;
const MINUTE = 60 * 1000;

/** 关闭 S4 的最小上下文；需要开 S4 的用例自己覆盖 settings。 */
function ctx(extra) {
    return Object.assign({
        settings: {callbookS4Enabled: false},
        creds: {},
        now: Date.UTC(2026, 10, 8, 12, 0, 0)
    }, extra || {});
}

test('报文自带网格的 QSO 直接广播，不再降级也不重复回写', () => {
    const qso = {n1mmId: 'DXI|SHACK|{1}', call: 'DL1ABC', lat: 52.5, lon: 13.4,
        grid: 'JO62', coordSource: 'grid', coordAccuracy: gridAccuracy('JO62')};
    const out = position.start(qso, ctx());
    assert.equal(out.action, 'broadcast');
    assert.equal(out.pos.source, 'grid');
    // 4 位网格只有约 100km 见方，必须标近似。
    assert.equal(out.pos.accuracy, 'approximate');
});

test('有经纬度但没标来源时补一次回写，来源记为 grid', () => {
    const qso = {n1mmId: 'DXI|SHACK|{2}', call: 'DL1ABC', lat: 52.5, lon: 13.4, grid: 'JO62TT'};
    const out = position.start(qso, ctx());
    assert.equal(out.action, 'update');
    assert.equal(out.pos.source, 'grid');
    assert.equal(out.pos.accuracy, 'exact');
    assert.match(out.topic, /UPDATE qsos SET lat=52\.5, lon=13\.4, coord_source='grid', coord_accuracy='exact'/);
});

test('删除包与空呼号不进降级链', () => {
    assert.equal(position.start({call: 'DL1ABC', type: 'qsoDelete'}, ctx()).action, 'broadcast');
    assert.equal(position.start({call: '', n1mmId: 'x'}, ctx()).pos.source, null);
    assert.equal(position.start(null, ctx()).action, 'broadcast');
});

test('S2 播报命中即收，6 位网格算精确、4 位算近似', () => {
    const qso = {n1mmId: 'id', call: 'DL1ABC'};
    const exact = position.onSpots(qso, [{dx_lat: 52.5, dx_lon: 13.4, sender_grid: 'JO62TT'}], ctx());
    assert.equal(exact.action, 'update');
    assert.equal(exact.pos.source, 'spot');
    assert.equal(exact.pos.accuracy, 'exact');
    const rough = position.onSpots({n1mmId: 'id', call: 'DL1ABC'}, [{dx_lat: '52.5', dx_lon: '13.4', sender_grid: 'JO62'}], ctx());
    assert.equal(rough.pos.source, 'spot');
    assert.equal(rough.pos.accuracy, 'approximate');
    // 播报没坐标时 0/0 占位也不能算命中，继续往 S3 走。
    const miss = position.onSpots({n1mmId: 'id', call: 'DL1ABC'}, [{dx_lat: 0, dx_lon: 0}], ctx());
    assert.equal(miss.action, 'history');
    // 只有一半经纬度（null / 空串）同样不算命中，否则 lon 会被 Number 悄悄写成 0。
    const half = {n1mmId: 'id', call: 'DL1ABC'};
    assert.equal(position.onSpots(half, [{dx_lat: 52.5, dx_lon: null}], ctx()).action, 'history');
    assert.equal(position.onSpots(half, [{dx_lat: 52.5, dx_lon: ''}], ctx()).action, 'history');
    assert.equal(half.lat, undefined);
    assert.match(miss.topic, /^SELECT lat, lon, coord_source, coord_accuracy, timestamp FROM qsos/);
});

test('S3 复用历史坐标，超过 48 小时降级为近似点', () => {
    const now = ctx().now;
    const qso = {n1mmId: 'id', call: 'DL1ABC'};
    const fresh = position.onHistory(qso, [{lat: 52.4, lon: 13.4, coord_accuracy: 'exact',
        timestamp: new Date(now - MINUTE).toISOString()}], ctx({now}));
    assert.equal(fresh.pos.source, 'log');
    assert.equal(fresh.pos.accuracy, 'exact');
    const stale = position.onHistory({n1mmId: 'id', call: 'DL1ABC'}, [{lat: 52.4, lon: 13.4,
        coord_accuracy: 'exact', timestamp: new Date(now - 49 * 60 * MINUTE).toISOString()}], ctx({now}));
    assert.equal(stale.pos.accuracy, 'approximate');
    // 时间戳读不出来同样按近似处理，宁可画虚线圈也不冒充精确。
    const unknown = position.onHistory({n1mmId: 'id', call: 'DL1ABC'}, [{lat: 52.4, lon: 13.4}], ctx({now}));
    assert.equal(unknown.pos.accuracy, 'approximate');
});

test('S2→S5 全空时 S5 必出点，且永远标 approximate', () => {
    const qso = {n1mmId: 'DXI|SHACK|{3}', call: 'DL1ABC'};
    const spots = position.start(qso, ctx());
    assert.equal(spots.action, 'spots');
    assert.match(spots.topic, /^SELECT dx_lat, dx_lon, sender_grid, timestamp FROM spots WHERE spot_call = 'DL1ABC'/);
    const history = position.onSpots(qso, [], ctx());
    assert.equal(history.action, 'history');
    // S4 关闭 → 直接落到 S5。
    const center = position.onHistory(qso, [], ctx());
    assert.equal(center.action, 'update');
    assert.equal(center.pos.source, 'dxcc-center');
    assert.equal(center.pos.accuracy, 'approximate');
    assert.equal(qso.coordSource, 'dxcc-center');
    assert.match(center.topic, /coord_source='dxcc-center', coord_accuracy='approximate'/);
    // ctx.now 传的是毫秒数，落库时间必须归一成 ISO，否则黑匣子按时间排序会乱。
    assert.match(center.pos.ts, /^2026-11-08T12:00:00/);
    assert.match(position.positionEvent(qso, center.pos), /'2026-11-08T12:00:00\.000Z'/);
});

test('S5 认不出的呼号只广播，不编造坐标', () => {
    const qso = {n1mmId: 'id', call: '3Z8ABC'};
    assert.equal(position.resolveCenter('3Z8ABC'), null);
    const out = position.onHistory(qso, [], ctx());
    assert.equal(out.action, 'broadcast');
    assert.equal(out.pos.source, null);
    assert.equal(qso.lat, undefined);
});

test('S5 按最长前缀命中实体，斜杠字头也能对上', () => {
    const direct = position.resolveCenter('K1ABC');
    assert.equal(direct.dxcc, '291');
    assert.equal(position.isUnitedStates('K1ABC'), true);
    assert.equal(position.isUnitedStates('DL1ABC'), false);
    // 表内前缀已去斜杠并按长度倒序，VP8STN 要落在南桑威奇而不是 VP8 的某个属地。
    const slashed = position.resolveCenter('VP8/STN');
    assert.ok(slashed && isFinite(slashed.lat) && isFinite(slashed.lon));
    assert.equal(slashed.accuracy, 'approximate');
});

test('S4 总开关关闭时一个 Callbook 请求都不发', () => {
    callbooks.noteSuccess();
    assert.deepEqual(callbooks.providers('K1ABC', ctx({usOnly: true})), []);
    const out = position.onHistory({n1mmId: 'id', call: 'K1ABC'}, [], ctx());
    assert.equal(out.pos.source, 'dxcc-center');
});

test('S4 开启后 Callook 只放美国实体，HamQTH 需要自备账密', () => {
    callbooks.noteSuccess();
    const creds = {hamqthUser: 'op', hamqthPass: 'pw'};
    const on = {settings: {callbookS4Enabled: true}, creds, now: Date.now()};
    assert.deepEqual(callbooks.providers('K1ABC', Object.assign({usOnly: true}, on)), ['callook', 'hamqth']);
    assert.deepEqual(callbooks.providers('DL1ABC', Object.assign({usOnly: false}, on)), ['hamqth']);
    assert.deepEqual(callbooks.providers('DL1ABC', Object.assign({}, on, {creds: {}})), []);
});

test('S4 请求 URL：Callook 走公开 XML，HamQTH 无 session 时才带账密', () => {
    callbooks.noteSuccess();
    const cbCtx = {creds: {hamqthUser: 'op', hamqthPass: 'pw'}, now: Date.now()};
    assert.match(callbooks.request('callook', 'k1abc', cbCtx).url, /^https:\/\/callook\.info\/K1ABC\/xml$/);
    assert.equal(callbooks.request('callook', '', cbCtx), null);
    assert.equal(callbooks.request('hamqth', 'DL1ABC', {creds: {}, now: Date.now()}), null);
    const first = callbooks.request('hamqth', 'DL1ABC', cbCtx);
    assert.match(first.url, /u=op&p=pw/);
    callbooks.noteLookupResult('hamqth', {QTHinfo: {sid: [{_: 'SESSION123'}]}}, cbCtx.now);
    const reuse = callbooks.request('hamqth', 'DL1ABC', cbCtx);
    assert.match(reuse.url, /session_id=SESSION123/);
    assert.doesNotMatch(reuse.url, /&u=/);
    // session 过期后重新带账密。
    callbooks.noteLookupResult('hamqth', {QTHinfo: {sid: [{_: 'SESSION123'}]}}, cbCtx.now - callbooks.HAMQTH_SESSION_MS - MINUTE);
    assert.match(callbooks.request('hamqth', 'DL1ABC', cbCtx).url, /u=op&p=pw/);
});

test('S4 解析：优先经纬度，退回网格反算，服务端报错不算坐标', () => {
    const latlon = callbooks.parseCoords({QTHinfo: {latitude: [{_: '41.7'}], longitude: [{_: '-72.6'}]}});
    assert.deepEqual(latlon, {lat: 41.7, lon: -72.6, basis: 'latlon', accuracy: 'exact'});
    const grid = callbooks.parseCoords({CQ: {gridsquare: [{_: 'jo62tt'}]}});
    assert.equal(grid.basis, 'grid');
    assert.equal(grid.lat, gridCenter('JO62TT').lat);
    assert.equal(callbooks.parseCoords({QTHinfo: {latitude: '0', longitude: '0'}}), null);
    assert.equal(callbooks.parseCoords({QTHinfo: {grid: 'AA00AA'}}), null);
    const unknown = callbooks.parseLookup('callook', {response: {error: 'Unknown callsign'}});
    assert.equal(unknown.ok, false);
    assert.match(unknown.reason, /Unknown callsign/);
});

test('S4 拿到坐标就按 callbook 落库，拿不到换下一家，全败落 S5', () => {
    callbooks.noteSuccess();
    const qso = {n1mmId: 'id', call: 'K1ABC'};
    const pos = {provider: 'callook', providers: []};
    const hit = position.onCallbook(qso, pos,
        {callbook: {station: {location: {latitude: '41.7', longitude: '-72.6'}}}}, ctx());
    assert.equal(hit.action, 'update');
    assert.equal(hit.pos.source, 'callbook');
    assert.match(hit.topic, /coord_source='callbook'/);
    // 还有下一家就继续问，来源仍是 callbook。
    callbooks.noteSuccess();
    const cbCreds = ctx({creds: {hamqthUser: 'op', hamqthPass: 'pw'}});
    const next = position.onCallbook({n1mmId: 'id', call: 'K1ABC'},
        {provider: 'callook', providers: ['hamqth']}, {callbook: {}}, cbCreds);
    assert.equal(next.action, 'callbook');
    assert.equal(next.provider, 'hamqth');
    assert.match(next.request.url, /^https:\/\/www\.hamqth\.com\/xml\.php/);
    // 全败 → S5 兜底。
    callbooks.noteSuccess();
    const done = position.onCallbook({n1mmId: 'id', call: 'K1ABC'}, {provider: 'hamqth', providers: []}, {}, cbCreds);
    assert.equal(done.pos.source, 'dxcc-center');
});

test('S4 连续 3 次传输失败熔断 10 分钟，一次成功即清零', () => {
    callbooks.noteSuccess();
    const now = Date.UTC(2026, 10, 8, 12, 0, 0);
    const on = {settings: {callbookS4Enabled: true}, creds: {hamqthUser: 'u', hamqthPass: 'p'}, usOnly: true, now};
    assert.equal(callbooks.breakerOpen(now), false);
    position.onCallbookError({n1mmId: 'id', call: 'K1ABC'}, {providers: ['hamqth']}, 'ETIMEDOUT', ctx({now}));
    assert.equal(callbooks.status(now).failing, 1);
    position.onCallbookError({n1mmId: 'id', call: 'K1ABC'}, {providers: ['hamqth']}, 'ETIMEDOUT', ctx({now}));
    assert.equal(callbooks.status(now).open, false, '单次偶发超时不该关掉整条 S4');
    position.onCallbookError({n1mmId: 'id', call: 'K1ABC'}, {providers: []}, 'ETIMEDOUT', ctx({now}));
    assert.equal(callbooks.breakerOpen(now + 9 * MINUTE), true);
    assert.deepEqual(callbooks.providers('K1ABC', on), []);
    assert.equal(callbooks.status(now).openUntil, new Date(now + callbooks.BREAKER_OPEN_MS).toISOString());
    // 熔断期内新 QSO 即使开着 S4 也直接落到 S5，不再发请求。
    const s4 = ctx({now, settings: {callbookS4Enabled: true}, creds: {hamqthUser: 'u', hamqthPass: 'p'}});
    const out = position.onHistory({n1mmId: 'id', call: 'K1ABC'}, [], s4);
    assert.equal(out.pos.source, 'dxcc-center');
    assert.equal(callbooks.breakerOpen(now + callbooks.BREAKER_OPEN_MS + MINUTE), false);
    callbooks.noteSuccess();
    assert.equal(callbooks.status(now).failing, 0);
});

test('QRZ 登录按 1→5→30 分钟指数退避，成功后清零', () => {
    const now = Date.UTC(2026, 10, 8, 12, 0, 0);
    qsoApi.noteLoginOk(now);
    assert.equal(qsoApi.loginBlocked(now), false);
    assert.equal(qsoApi.noteLoginFail('Invalid password', now).waitMs, MINUTE);
    assert.equal(qsoApi.loginBlocked(now + MINUTE - 1), true);
    // 到点的这一次必须放行，否则永远出不去退避窗口。
    assert.equal(qsoApi.loginBlocked(now + MINUTE), false);
    assert.equal(qsoApi.noteLoginFail('Invalid password', now + MINUTE).waitMs, 5 * MINUTE);
    assert.equal(qsoApi.noteLoginFail('Invalid password', now + 6 * MINUTE).waitMs, 30 * MINUTE);
    // 再往后失败也封顶在 30 分钟。
    assert.equal(qsoApi.noteLoginFail('Invalid password', now + 36 * MINUTE).waitMs, 30 * MINUTE);
    assert.equal(qsoApi.loginStatus(now).error, 'Invalid password');
    qsoApi.noteLoginOk(now + 66 * MINUTE);
    assert.deepEqual(qsoApi.loginStatus(now + 66 * MINUTE),
        {fails: 0, retryAt: null, blocked: false, waitMs: 0, error: '', sessionValid: true});
});

test('登录成功走 parseKey，失败结论会立刻进入退避', () => {
    qsoApi.noteLoginOk();
    const ok = qsoApi.parseKey({QRZDatabase: {Session: [{Key: [{_: 'KEY1'}], SubExp: [{_: '2026-12-01'}]}]}});
    assert.deepEqual({key: ok.key, expire: ok.expire, error: ok.error}, {key: 'KEY1', expire: '2026-12-01', error: ''});
    assert.equal(qsoApi.loginBlocked(), false);
    const bad = qsoApi.parseKey({QRZDatabase: {Session: [{Error: [{_: 'Login failed: bad credentials'}]}]}});
    assert.equal(bad.key, null);
    assert.equal(qsoApi.loginBlocked(), true);
    // 无论登录成什么样，降级链都不该因此停摆：先复位再跑后面的用例。
    qsoApi.noteLoginOk();
});

test('QRZ 查到人但没坐标记成 nocoords 负缓存，30 分钟后允许重查', () => {
    const at = Date.now();
    const iso = ms => new Date(ms).toISOString();
    qsoApi.primeCache([
        {call: 'PX9NOCOORD', status: 'found', name: 'No QTH', lat: null, lon: null, grid: '',
            last_seen: iso(at - 10 * MINUTE)},
        {call: 'PX9NOOLD', status: 'found', name: 'Stale miss', lat: null, lon: null, grid: '',
            last_seen: iso(at - 31 * MINUTE)},
        {call: 'PA9FRESH', status: 'found', name: 'Has coords', lat: 52.4, lon: 13.4, grid: 'JO62',
            source: 'latlon', last_seen: iso(at - 11 * 60 * MINUTE)},
        {call: 'PA9EXPIRED', status: 'found', name: 'Old hit', lat: 52.4, lon: 13.4, grid: 'JO62',
            source: 'latlon', last_seen: iso(at - 13 * 60 * MINUTE)}
    ]);
    const miss = qsoApi.cachedLookup('px9nocoord');
    assert.equal(miss.coords, null);
    assert.equal(qsoApi.classify(miss), 'nocoords');
    assert.equal(qsoApi.cachedLookup('PX9NOOLD'), null, '负缓存只留 30 分钟，主人补了网格就该重查');
    assert.equal(qsoApi.classify(qsoApi.cachedLookup('PA9FRESH')), 'found');
    assert.equal(qsoApi.cachedLookup('PA9EXPIRED'), null);
    const qso = {n1mmId: 'id', call: 'PX9NOCOORD'};
    assert.equal(qsoApi.applyCached(qso, miss).kind, 'nocoords');
    assert.equal(qso.lat, undefined);
});

test('库里按网格反算的行还原成近似坐标', () => {
    qsoApi.primeCache([{call: 'PA9GRID', status: 'found', grid: 'JO62', lat: 52.5, lon: 13.4,
        source: 'grid', last_seen: new Date().toISOString()}]);
    const row = qsoApi.cachedLookup('PA9GRID');
    assert.equal(row.coordsSource, 'grid');
    assert.equal(row.coords.accuracy, 'approximate');
    const qso = {n1mmId: 'id', call: 'PA9GRID'};
    const out = qsoApi.applyCached(qso, row);
    assert.equal(out.kind, 'coords');
    assert.match(out.topic, /coord_source='qrz', coord_accuracy='approximate'/);
});

test('AA00aa 一类的占位网格不接受为坐标', () => {
    assert.equal(qsoApi.coordsFor({lat: '', lon: '', grid: 'AA00aa'}), null);
    assert.equal(qsoApi.coordsFor({lat: '0', lon: '0'}), null);
    assert.equal(qsoApi.coordsFor({lat: '91', lon: '10'}), null);
    assert.equal(qsoApi.coordsFor({lat: '', lon: '', grid: 'JO62TT'}).basis, 'grid');
    assert.equal(qsoApi.coordsFor({lat: '52.4', lon: '13.4'}).accuracy, 'exact');
    assert.equal(qsoApi.coordsFor(null), null);
});

test('黑匣子只在有来源时记一条位置，且带上来源', () => {
    assert.equal(position.positionEvent({call: 'DL1ABC'}, {source: null}), null);
    assert.equal(position.positionEvent(null, {source: 'qrz'}), null);
    const qso = {call: 'dl1abc', lat: 52.4, lon: 13.4, grid: 'JO62'};
    const sql = position.positionEvent(qso, {source: 'spot', grid: 'JO62TT', ts: '2026-11-08T12:00:00.000Z'});
    assert.match(sql, /^INSERT INTO callsign_positions \(ts, call, lat, lon, grid, source\) VALUES \(/);
    assert.match(sql, /'2026-11-08T12:00:00\.000Z', 'DL1ABC'/);
    assert.match(sql, /'JO62TT', 'spot'\);$/);
});

test('S3 历史查询排除自己这条行并转义引号', () => {
    assert.match(storage.qso.historyCoords("O'B1", 'DXI|A|{1}'),
        /^SELECT lat, lon, coord_source, coord_accuracy, timestamp FROM qsos WHERE UPPER\(call\) = 'O''B1' AND n1mm_id NOT LIKE '__PLACEHOLDER__\|%' AND lat IS NOT NULL AND lon IS NOT NULL AND n1mm_id <> 'DXI\|A\|\{1\}' ORDER BY id DESC LIMIT 1;$/);
    assert.equal(storage.qso.historyCoords('  ', 'id'), null);
    // 没带 n1mm_id 时也要能查（删除事件等场景）。
    assert.doesNotMatch(storage.qso.historyCoords('DL1ABC', null), /n1mm_id <>/);
});

test('坐标来源与精度是白名单，脏值不会写进库', () => {
    const qso = {n1mmId: "id'1", call: 'DL1ABC', lat: 1, lon: 2, coordSource: 'evil;', coordAccuracy: 'nope'};
    // 来源不在白名单里就不写，避免把拼接值送进 SQL；精度仍按本次结论落库。
    assert.match(position.adopt(qso, {lat: 1, lon: 2}, 'evil;'),
        /^UPDATE qsos SET lat=1, lon=2, coord_accuracy='exact' WHERE n1mm_id='id''1';$/);
    // 合法值照常写入，主键里的引号要转义；近似结论要如实标 approximate。
    const clean = {n1mmId: "id'1", call: 'DL1ABC', lat: 1, lon: 2};
    assert.match(position.adopt(clean, {lat: 1, lon: 2, accuracy: 'exact'}, 'log'),
        /^UPDATE qsos SET lat=1, lon=2, coord_source='log', coord_accuracy='exact' WHERE n1mm_id='id''1';$/);
    assert.match(position.adopt(clean, {lat: 1, lon: 2, accuracy: 'approximate'}, 'spot'),
        /coord_source='spot', coord_accuracy='approximate'/);
    // 没有主键就只更新内存对象，别拼出一条 WHERE 缺失的 UPDATE。
    assert.equal(position.adopt({call: 'DL1ABC'}, {lat: 1, lon: 2, accuracy: 'exact'}, 'qrz'), null);
});
