'use strict';

const {bandOf, hav, gridToLatLng, largeGridFrom} = require('../radio');
const {runtime} = require('../settings/service.js');
const spotSql = require('../storage/spot-sql.js');
const {unesc, modeOf, pskrModeOf, monitoredCalls, unslash, infoCoords,
    dedupKey, pruneDedup} = require('./normalize.js');

const DX_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Referer': 'https://dxwatch.com/',
    'X-Requested-With': 'XMLHttpRequest'
};
const RBN_HEADERS = {
    'User-Agent': DX_HEADERS['User-Agent'],
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Referer': 'https://www.reversebeacon.net/main.php',
    'X-Requested-With': 'XMLHttpRequest'
};

/*
 * 抓取节奏改成常量，不再做成设置项（cfgV 6）：
 *   RBN      10s —— 站点无公开 API 契约，快照本身每 5 分钟重算，社区口径是
 *            不低于 5 秒，更快只会被封；10 秒是既跟得上又安全的下限。
 *   dxwatch  30s —— 同样是网页接口而非官方 API，30 秒足够覆盖 DX 节点的更新速度。
 *   PSKR    120s —— 主数据走 MQTT 推流，这里只是订阅列表的重同步兜底；
 *            官方对 HTTP 检索的口径是不低于 5 分钟，120 秒仅重建订阅不检索。
 */
const POLL_DXWATCH_SEC = 30;
const POLL_RBN_SEC = 10;
const POLL_PSKR_SYNC_SEC = 120;

function nowMs(env) {
    if (typeof env.now === 'function') return env.now();
    return Number.isFinite(env.now) ? env.now : Date.now();
}

/** 采集固定常开：不再依赖前端「开始监听」开关或录制状态。 */
function intakeEnabled() {
    return true;
}

/** True when enough time elapsed since the last tick of this source. */
function due(env, key, intervalSec) {
    const now = nowMs(env);
    const last = Number(env.flow.get(key)) || 0;
    if (last && now - last < intervalSec * 1000 - 500) return false;
    env.flow.set(key, now);
    return true;
}

const MAX_BACKFILL_ATTEMPTS = 5;
const BACKFILL_RETRY_MS = 60000;

function liveRequest(env) {
    if (!intakeEnabled(env.global)) return null;
    const cfg = runtime(env.global);
    if (!cfg.sourceDxwatch) return null;
    // 改过本台呼号时优先补历史；失败按退避重试，成功后清掉待办。
    const pending = pendingMyCall(env, nowMs(env));
    if (pending) {
        const request = backfillRequest(pending.call);
        request.retry_attempt = pending.attempts;
        return request;
    }
    if (!due(env, 'lastDxwatchPoll', POLL_DXWATCH_SEC)) return null;
    const lastId = env.flow.get('lastSpotId') || 0;
    return {
        url: 'https://dxwatch.com/dxsd1/s.php?s=' + lastId + '&r=200&d=1',
        headers: {...DX_HEADERS}
    };
}

/** 取出待回填的本台呼号；到重试时间且未超过次数才返回。 */
function pendingMyCall(env, now) {
    if (!env.global || typeof env.global.get !== 'function') return null;
    const pending = env.global.get('pendingMyCallBackfill');
    if (!pending || typeof pending !== 'object') return null;
    const call = String(pending.call || '').trim().toUpperCase();
    if (!call) {
        env.global.set('pendingMyCallBackfill', null);
        return null;
    }
    const attempts = Number(pending.attempts) || 0;
    if (attempts >= MAX_BACKFILL_ATTEMPTS) {
        env.global.set('pendingMyCallBackfill', null);
        return null;
    }
    const nextMs = Number(pending.next_ms) || 0;
    if (nextMs > now) return null;
    return {call, attempts};
}

/** 回填结果记账：成功即清待办，失败累加次数并推迟下一次。 */
function noteBackfillResult(env, ok) {
    if (!env.backfillCall || !env.global || typeof env.global.get !== 'function') return;
    const pending = env.global.get('pendingMyCallBackfill');
    if (!pending || typeof pending !== 'object') return;
    const call = String(pending.call || '').trim().toUpperCase();
    if (call !== String(env.backfillCall).trim().toUpperCase()) return;
    if (ok) {
        env.global.set('pendingMyCallBackfill', null);
        return;
    }
    const attempts = (Number(pending.attempts) || 0) + 1;
    if (attempts >= MAX_BACKFILL_ATTEMPTS) {
        env.global.set('pendingMyCallBackfill', null);
        return;
    }
    env.global.set('pendingMyCallBackfill', {
        call: pending.call,
        attempts,
        next_ms: nowMs(env) + BACKFILL_RETRY_MS
    });
}

function backfillRequest(call) {
    const normalized = String(call || '').toUpperCase();
    return {
        backfillCall: normalized,
        payload: '',
        url: 'https://dxwatch.com/dxsd1/s.php?s=0&r=200&d=1&cdx=' + encodeURIComponent(normalized),
        headers: {...DX_HEADERS}
    };
}

function mainPageRequest() {
    return {
        url: 'https://www.reversebeacon.net/main.php',
        headers: {
            'User-Agent': DX_HEADERS['User-Agent'],
            'Accept': 'text/html,*/*;q=0.8'
        }
    };
}

function rbnRequest(env) {
    if (!intakeEnabled(env.global)) return null;
    const cfg = runtime(env.global);
    if (!cfg.sourceRbn) return null;
    const h = env.flow.get('rbnH');
    if (!h) return null;
    if (!due(env, 'lastRbnPoll', POLL_RBN_SEC)) return null;
    const lastId = env.flow.get('lastRbnId') || 0;
    return {
        url: 'https://www.reversebeacon.net/spots.php?h=' + h + '&ma=36000&s=' + lastId + '&r=200',
        headers: {...RBN_HEADERS}
    };
}

function extractRbnHash(payload) {
    const m = String(payload || '').match(/RBN_version_hash\s*=\s*"([0-9a-f]+)"/);
    return m ? m[1] : null;
}

function processDxwatch(raw, env) {
    let json = raw;
    if (typeof json === 'string') {
        try { json = JSON.parse(json); }
        catch (e) {
            noteBackfillResult(env, false);
            return {records: [], fresh: [], warning: 'dxwatch: response is not valid JSON'};
        }
    }
    if (!json || !json.s) {
        noteBackfillResult(env, false);
        return {records: [], fresh: []};
    }

    const monitored = monitoredCalls(env.global);
    const isBackfill = !!env.backfillCall;
    const nowSec = nowMs(env) / 1000;
    const cfg = runtime(env.global);
    if (!cfg.sourceDxwatch) return {records: [], fresh: []};
    const freshSec = cfg.freshSec;
    const seen = env.flow.get('seenIds') || {};
    const dedup = env.flow.get('dedupKeys') || {};
    let lastId = env.flow.get('lastSpotId') || 0;
    const records = [];
    const fresh = [];
    let added = 0;

    for (const idStr of Object.keys(json.s)) {
        const id = parseInt(idStr, 10);
        if (!id || seen[id]) continue;
        const row = json.s[idStr];
        if (!Array.isArray(row)) continue;

        const de = String(row[0] || '').trim().toUpperCase();
        const freq = parseFloat(row[1]);
        const target = String(row[2] || '').trim().toUpperCase();
        const comment = unesc(row[3] == null ? '' : row[3]);
        const spotTime = String(row[4] || '');
        const ageSec = parseInt(row[5], 10);

        if (!de || !target || isNaN(ageSec) || ageSec < 0) continue;
        if (!monitored.includes(target)) continue;
        if (isBackfill && (ageSec / 86400 > 7 || added >= 150)) continue;

        const ci = json.ci || {};
        const dePos = infoCoords(ci[de] || []);
        const dxPos = infoCoords(ci[target] || []);
        let distKm = null;
        if (dePos.lat !== null && dePos.lon !== null && dxPos.lat !== null && dxPos.lon !== null) {
            distKm = hav(dxPos.lat, dxPos.lon, dePos.lat, dePos.lon);
        }

        let snr = null;
        const rcvd = comment.match(/Rcvd:\s*([+-]?\d+)/i);
        const dbm = comment.match(/([+-]?\d+)\s*dB/i);
        const sm = rcvd || dbm;
        if (sm) snr = parseInt(sm[1], 10);
        let signal = null;
        const rst = comment.match(/\b([1-5][1-9]{2})\b/);
        if (rst) signal = rst[1];

        const dKey = dedupKey(target, de, freq, nowSec - ageSec);
        if (dedup[dKey]) {
            seen[id] = 1;
            if (!isBackfill && id > lastId) lastId = id;
            continue;
        }
        records.push({
            spot_id: id,
            timestamp: new Date((nowSec - ageSec) * 1000).toISOString(),
            monitored_call: target,
            de,
            freq: isNaN(freq) ? null : freq,
            spot_call: target,
            comment,
            spot_time: spotTime,
            mode: modeOf(comment),
            signal,
            snr,
            lat: dePos.lat,
            lon: dePos.lon,
            dx_lat: dxPos.lat,
            dx_lon: dxPos.lon,
            band: bandOf(freq),
            distance_km: distKm === null ? null : Math.round(distKm),
            distance_miles: distKm === null ? null : Math.round(distKm * 0.62137)
        });
        if (ageSec <= freshSec) fresh.push(records[records.length - 1]);
        seen[id] = 1;
        dedup[dKey] = nowSec;
        added++;
        if (!isBackfill && id > lastId) lastId = id;
    }

    const idList = Object.keys(seen).map(Number);
    if (idList.length > 2000) {
        idList.sort((a, b) => a - b);
        const keep = new Set(idList.slice(-2000));
        idList.forEach(k => { if (!keep.has(k)) delete seen[k]; });
    }
    env.flow.set('seenIds', seen);
    pruneDedup(dedup, nowSec);
    env.flow.set('dedupKeys', dedup);
    if (!isBackfill) env.flow.set('lastSpotId', lastId);
    else noteBackfillResult(env, true);
    return {records, fresh, state: {seenIds: seen, dedupKeys: dedup, lastSpotId: lastId}};
}

function processRbn(raw, env) {
    if (env.statusCode !== 200) {
        env.flow.set('rbnH', null);
        return {records: [], fresh: [], refreshHash: true};
    }
    let json = raw;
    if (typeof json === 'string') {
        try { json = JSON.parse(json); }
        catch (e) { return {records: [], fresh: [], warning: 'RBN: response is not valid JSON'}; }
    }
    if (!json || !json.spots) return {records: [], fresh: []};

    const monitored = monitoredCalls(env.global);
    const nowSec = nowMs(env) / 1000;
    const cfg = runtime(env.global);
    if (!cfg.sourceRbn) return {records: [], fresh: []};
    const freshSec = cfg.freshSec;
    const ci = json.call_info || {};
    const dedup = env.flow.get('dedupKeys') || {};
    let lastId = env.flow.get('lastRbnId') || 0;
    if (json.lastid_c && json.lastid_c > lastId) lastId = json.lastid_c;
    const records = [];
    const fresh = [];

    for (const idStr of Object.keys(json.spots)) {
        const id = parseInt(idStr, 10);
        if (!id) continue;
        if (id > lastId) lastId = id;
        const row = json.spots[idStr];
        if (!Array.isArray(row)) continue;

        const de = String(row[0] || '').trim().toUpperCase();
        const freq = parseFloat(row[1]);
        const target = String(row[2] || '').trim().toUpperCase();
        const snr = parseInt(row[3], 10);
        const wpm = parseInt(row[4], 10);
        const spotTime = String(row[5] || '');
        const epoch = parseInt(row[10], 10);

        if (!de || !target || isNaN(epoch)) continue;
        if (!monitored.includes(target)) continue;
        const dKey = dedupKey(target, de, freq, epoch);
        if (dedup[dKey]) continue;

        const dePos = infoCoords(ci[de] || ci[de.replace(/-\d+$/, '')] || []);
        const dxPos = infoCoords(ci[target] || []);
        let distKm = null;
        if (dePos.lat !== null && dePos.lon !== null && dxPos.lat !== null && dxPos.lon !== null) {
            distKm = hav(dxPos.lat, dxPos.lon, dePos.lat, dePos.lon);
        }
        records.push({
            spot_id: -id,
            timestamp: new Date(epoch * 1000).toISOString(),
            monitored_call: target,
            de,
            freq: isNaN(freq) ? null : freq,
            spot_call: target,
            comment: 'CW' + (isNaN(wpm) ? '' : ' ' + wpm + ' WPM'),
            spot_time: spotTime,
            mode: 'CW',
            signal: null,
            snr: isNaN(snr) ? null : snr,
            lat: dePos.lat,
            lon: dePos.lon,
            dx_lat: dxPos.lat,
            dx_lon: dxPos.lon,
            band: bandOf(freq),
            distance_km: distKm === null ? null : Math.round(distKm),
            distance_miles: distKm === null ? null : Math.round(distKm * 0.62137)
        });
        if (nowSec - epoch <= freshSec) fresh.push(records[records.length - 1]);
        dedup[dKey] = nowSec;
    }

    env.flow.set('lastRbnId', lastId);
    pruneDedup(dedup, nowSec);
    env.flow.set('dedupKeys', dedup);
    return {records, fresh, state: {dedupKeys: dedup, lastRbnId: lastId}};
}

function processPskr(raw, env) {
    let json = raw;
    if (typeof json === 'string') {
        try { json = JSON.parse(json); }
        catch (e) { return {records: [], fresh: []}; }
    }
    if (!json || typeof json !== 'object') return {records: [], fresh: []};

    const target = unslash(json.sc);
    const de = unslash(json.rc);
    if (!target || !de) return {records: [], fresh: []};

    const nowSec = nowMs(env) / 1000;
    const cfg = runtime(env.global);
    if (!cfg.sourcePskr) return {records: [], fresh: []};
    // 入库范围：监控呼号作为发送方、本台作为接收方、或任一端落在本台大网格内。
    const monitored = monitoredCalls(env.global);
    const myCall = String(cfg.myCall || '').trim().toUpperCase();
    const local4 = largeGridFrom(cfg.grid);
    const senderGrid = unslash(json.sl);
    const receiverGrid = unslash(json.rl);
    const localHit = Boolean(local4) &&
        (senderGrid.startsWith(local4) || receiverGrid.startsWith(local4));
    // 区域邻台（落在本台 4 位大网格）是分析页的数据基础，不能依赖“开始监控”开关
    // 或监控呼号列表：否则未开监控/未配呼号时 neighbors 永远为空。
    const regional = localHit || de === myCall;
    const watched = intakeEnabled(env.global) &&
        (monitored.includes(target) || de === myCall);
    if (!regional && !watched) {
        return {records: [], fresh: []};
    }
    const freshSec = cfg.freshSec;
    const epoch = parseInt(json.t, 10) || Math.floor(nowSec);
    if (nowSec - epoch < -120) return {records: [], fresh: []};
    const tooOld = nowSec - epoch > freshSec;
    const freqHz = parseFloat(json.f);
    const freq = isFinite(freqHz) && freqHz > 0 ? Math.round(freqHz / 10) / 100 : null;
    const snr = parseInt(json.rp, 10);
    const sq = parseInt(json.sq, 10);
    if (!sq) return {records: [], fresh: []};

    const dedup = env.flow.get('dedupKeys') || {};
    const dKey = dedupKey(target, de, freq, epoch);
    if (dedup[dKey]) return {records: [], fresh: []};
    dedup[dKey] = nowSec;
    pruneDedup(dedup, nowSec);
    env.flow.set('dedupKeys', dedup);

    const dePos = gridToLatLng(json.rl);
    const dxPos = gridToLatLng(json.sl);
    let distKm = null;
    if (dePos && dxPos) distKm = hav(dxPos[0], dxPos[1], dePos[0], dePos[1]);
    const iso = new Date(epoch * 1000).toISOString();
    const dxccSender = parseInt(json.sa, 10);
    const dxccReceiver = parseInt(json.ra, 10);
    const record = {
        spot_id: -sq,
        timestamp: iso,
        // 被监听语义：发送方（被听到的 DX）在监控名单 → 它；否则接收方（监听台）
        // 在名单或就是本台 → 它；纯地域邻台两端都不被监控时置空，绝不把陌生监听台
        // 冒充成「被监听」。否则 SPOT 分屏按 spot_call 回放历史时，绿色标记会显示
        // 陌生监听台（被监听=监听台=同一呼号）。置空后展示层回退到 spot_call=DX 本身，
        // 而可通性预判只读 spot_call/de/sender_grid/receiver_grid 与 neighbors，不受影响。
        monitored_call: monitored.includes(target) ? target
            : monitored.includes(de) ? de : '',
        de,
        freq,
        spot_call: target,
        comment: 'PSKR ' + String(json.md || '').toUpperCase() + (isNaN(snr) ? '' : ' ' + snr + ' dB'),
        spot_time: iso.replace('T', ' ').substring(0, 19),
        mode: pskrModeOf(json.md),
        signal: null,
        snr: isNaN(snr) ? null : snr,
        lat: dePos ? dePos[0] : null,
        lon: dePos ? dePos[1] : null,
        dx_lat: dxPos ? dxPos[0] : null,
        dx_lon: dxPos ? dxPos[1] : null,
        sender_grid: senderGrid || null,
        receiver_grid: receiverGrid || null,
        dxcc_sender: Number.isFinite(dxccSender) ? dxccSender : null,
        dxcc_receiver: Number.isFinite(dxccReceiver) ? dxccReceiver : null,
        band: bandOf(freq),
        distance_km: distKm === null ? null : Math.round(distKm),
        distance_miles: distKm === null ? null : Math.round(distKm * 0.62137)
    };
    return {records: [record], fresh: tooOld ? [] : [record], state: {dedupKeys: dedup}};
}

function ingest(source, raw, env) {
    let result;
    if (source === 'dxwatch') result = processDxwatch(raw, env);
    else if (source === 'rbn') result = processRbn(raw, env);
    else if (source === 'pskr') result = processPskr(raw, env);
    else throw new Error('unknown spot source: ' + source);
    // 黑匣子留痕：每条 spot 记录来源（fresh 与 records 是同一对象引用，一并生效）。
    for (const record of result.records) record.source = source;
    return result;
}

function syncPskrSubscriptions(env) {
    const cfg = runtime(env.global);
    const field = largeGridFrom(cfg.grid).slice(0, 2);
    // 大网格变更（如 OL→OM）必须立刻重建订阅，不能被同步间隔拖住；
    // 同一大区内的网格微调（OL52→OL53）订阅主题不变，由客户端按 4 位过滤。
    const fieldChanged = field !== String(env.flow.get('pskrField') || '');
    if (cfg.sourcePskr && !fieldChanged && !due(env, 'lastPskrSync', POLL_PSKR_SYNC_SEC)) {
        return {actions: [], warning: null};
    }
    const calls = monitoredCalls(env.global)
        .map(c => String(c).trim().toUpperCase()).filter(Boolean).slice(0, cfg.maxCallsigns);
    const wanted = {};
    if (cfg.sourcePskr) {
        for (const c of calls) {
            const key = c.replace(/\//g, '.');
            // 发送方 = 被监控呼号（别人听我）与接收方 = 被监控呼号（我听别人）都要。
            wanted['pskr/filter/v2/+/+/' + key + '/#'] = {qos: 0};
            wanted['pskr/filter/v2/+/+/+/' + key + '/#'] = {qos: 0};
        }
        if (field.length === 2) {
            // PSKReporter MQTT 的 + 只能整层通配、# 只能在末尾，locator 层不支持 OL42* 这种前缀匹配；
            // 官方按地域订阅只有 v2_field（2 字母 field）。broker 已过滤，客户端再按 4 位大网格收紧。
            // 流量代价：OL field 约 20°×10°，高峰每分钟数百至数千条，只有落在大网格内的行会入库。
            wanted['pskr/filter/v2_field/+/+/' + field + '/+'] = {qos: 0};
            wanted['pskr/filter/v2_field/+/+/+/' + field] = {qos: 0};
        }
    }
    if (fieldChanged) env.flow.set('pskrField', field);
    const prev = env.flow.get('pskrSubs') || {};
    const actions = [];
    for (const topic of Object.keys(prev)) {
        if (!wanted[topic]) actions.push({action: 'unsubscribe', topic});
    }
    for (const topic of Object.keys(wanted)) {
        actions.push({action: 'subscribe', topic, qos: 0});
    }
    const changed = JSON.stringify(prev) !== JSON.stringify(wanted);
    if (changed) env.flow.set('pskrSubs', wanted);
    return {
        actions,
        warning: changed ? 'PSKR subscriptions: ' + (Object.keys(wanted).join(' | ') || '(none)') : null
    };
}

/**
 * 对手栏目的取数入口：名单与 TTL 都在查询时现读，避免前端缓存旧名单。
 * rawCandidate 是旧版前端传来的候选名单，只允许在当前名单内取交集，
 * 这样长期不刷新的页面也不会把已移除的呼号重新带回来。
 */
function watchedQuery(global, rawLimit, rawCandidate) {
    const cfg = runtime(global);
    const allowed = monitoredCalls(global);
    let calls = allowed;
    if (rawCandidate) {
        const wanted = String(rawCandidate).split(',')
            .map(call => call.trim().toUpperCase())
            .filter(Boolean);
        calls = allowed.filter(call => wanted.includes(call));
    }
    return spotSql.watchedQuery(calls, cfg.opponentWindowMin, rawLimit);
}

module.exports = {ingest, processDxwatch, processRbn, processPskr, intakeEnabled,
    liveRequest, backfillRequest, mainPageRequest, rbnRequest, extractRbnHash,
    syncPskrSubscriptions, watchedQuery};
