import {getLeaflet} from '../../shared/map/leaflet.mjs';
import {createBaseMap, fitPoints, fitWorld, setWorldMinZoom} from '../../shared/map/base-map.mjs';
import {createTerminator} from '../../shared/map/terminator.mjs';
import {addTrackPaths} from '../../shared/map/layers.mjs';
import {
    qsoTtlMs as sharedQsoTtlMs, bornAtOf as sharedBornAtOf, dieAtOf as sharedDieAtOf
} from '../../shared/map/marker-life.mjs';
import {greatCirclePaths} from '../../shared/geo/great-circle.mjs';
import {gridToLatLon} from '../../shared/geo/maidenhead.mjs';
import {createQsoStore, fetchQsos, fetchQsoCount, isPlaceholderQso} from '../../shared/data/qsos.mjs';
import {fetchSpots} from '../../shared/data/spots.mjs';
import {applyStationMessage, getStationState} from '../../shared/data/station.mjs';
import {bandColorOf, bandLabel, dbRowToQso} from '../settings-model.mjs?v=2.4.1';
import {formatDuration} from '../../shared/core/clock.mjs';
import {quietHoursActive} from '../../shared/monitoring/quiet-hours.mjs';
import {MySpotBatcher, MY_SPOT_WINDOW_MS} from '../../shared/alerts/my-spot-batch.mjs';
import {$, $$, escapeHtml, timeAgo} from '../ui.mjs';

const QSO_RATE_BUCKETS = 12;
/* 自动适配留白不再是设置项（cfgV6 移除 fitPad），固定用 8%。 */
const FIT_PAD = 0.08;
const ICAO_ALPHABET = {
    A: 'Alfa', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot',
    G: 'Golf', H: 'Hotel', I: 'India', J: 'Juliett', K: 'Kilo', L: 'Lima',
    M: 'Mike', N: 'November', O: 'Oscar', P: 'Papa', Q: 'Quebec', R: 'Romeo',
    S: 'Sierra', T: 'Tango', U: 'Uniform', V: 'Victor', W: 'Whiskey',
    X: 'X-ray', Y: 'Yankee', Z: 'Zulu', '0': 'Zero', '1': 'One', '2': 'Two',
    '3': 'Three', '4': 'Four', '5': 'Five', '6': 'Six', '7': 'Seven', '8': 'Eight', '9': 'Nine'
};

export function createQsoPage(ctx) {
    const L = getLeaflet();
    const store = createQsoStore();
    const state = {
        view: 'spots', map: null, base: null, terminator: null, homeLayer: null,
        qsos: [], byId: new Map(), latestId: null, mySpots: new Map(),
        allTs: new Map(), all: new Map(), radio: null, score: null, lastQso: null,
        qsoCount: {total: 0, placeholders: 0, real: 0},
        radios: {}, seats: [], station: {radio: null, radios: {}, seats: [], score: null}
    };
    let alertTimer = null;
    let countTimer = null;
    /* 「我的 SPOT」在 30 秒窗口内合并为一次告警。 */
    const mySpotBatcher = new MySpotBatcher(MY_SPOT_WINDOW_MS);
    let mySpotTimer = null;
    let mySpotLatest = null;
    const home = () => gridToLatLon(ctx.settings.grid);
    const color = band => bandColorOf(ctx.settings, band);
    /* QSO 标记存活时间：0/非法值 = 永久（仅受 qsoMax 数量上限约束）；>0 = 自该 QSO
     * 时间(ts)起多少分钟后淡出移除。仅影响地图显示层，日志数据仍完整持久化。
     * 算法在 shared/map/marker-life.mjs，OP 视图与大屏地图共用同一份。 */
    const qsoTtlMs = () => sharedQsoTtlMs(ctx.settings);
    const qsoBornAt = qso => {
        const born = sharedBornAtOf(qso);
        return born === null ? Date.now() : born;
    };
    const qsoDieAt = bornAt => sharedDieAtOf(bornAt, qsoTtlMs());
    const settingNumber = (key, fallback, min, max) => {
        const value = Number(ctx.settings && ctx.settings[key]);
        if (!Number.isFinite(value)) return fallback;
        return Math.min(max, Math.max(min, value));
    };
    const rateBucketMin = () => settingNumber('rateBucketMin', 5, 1, 30);
    const minBuckets = () => Math.round(settingNumber('minBuckets', 30, 6, 120));
    const gcSamples = () => settingNumber('gcSamples', 64, 16, 128);
    const fitMaxZoom = () => settingNumber('autoFitMaxZoom', 7, 3, 10);
    const historyLimit = () => Math.round(settingNumber('qsoHistoryLimit', 500, 100, 2000));
    const terminatorOptions = () => ({
        L,
        shifts: [0],
        intervalMs: settingNumber('terminatorSec', 60, 30, 600) * 1000,
        visible: ctx.settings.terminatorShow !== false
    });

    function alertAllowed(spot) {
        const minSnr = settingNumber('alertSnrMin', -30, -30, 30);
        const minDistance = settingNumber('alertDistanceKmMin', 0, 0, 20000);
        if (minSnr > -30 && typeof spot.snr === 'number' && spot.snr < minSnr) return false;
        const distance = Number(spot.distance_km);
        if (minDistance > 0 && Number.isFinite(distance) && distance < minDistance) return false;
        return true;
    }

    /* Quiet hours use the browser's local clock; the helper treats an end
     * before the start as a window across midnight. */
    function inQuietHours(now = new Date()) {
        return quietHoursActive(ctx.settings.quietFrom, ctx.settings.quietTo, now);
    }

    let toneContext = null;
    function playAlertTone() {
        if (!ctx.settings.alertSound) return;
        const volume = settingNumber('alertSoundVolume', 0.5, 0, 1);
        if (!volume) return;
        try {
            const AudioCtor = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtor) return;
            toneContext = toneContext || new AudioCtor();
            if (toneContext.state === 'suspended') void toneContext.resume();
            const oscillator = toneContext.createOscillator();
            const gain = toneContext.createGain();
            const start = toneContext.currentTime;
            oscillator.type = 'sine';
            oscillator.frequency.value = 880;
            gain.gain.setValueAtTime(0.0001, start);
            gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume * 0.3), start + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.18);
            oscillator.connect(gain);
            gain.connect(toneContext.destination);
            oscillator.start(start);
            oscillator.stop(start + 0.2);
        } catch {
            // Optional tone; blocked or unsupported audio is ignored.
        }
    }

    function init() {
        const element = document.createElement('div');
        element.className = 'qso-map';
        $('#qsoView').appendChild(element);
        state.base = createBaseMap(element, {L, provider: ctx.settings.tiles});
        state.map = state.base.map;
        state.terminator = createTerminator(state.map, terminatorOptions());
        fitWorld(state.map);
        rebuildHome();
        void loadMySpots();
    }

    function rebuildHome() {
        if (!state.map) return;
        if (state.homeLayer) state.map.removeLayer(state.homeLayer);
        state.homeLayer = null;
        const point = home();
        if (point) {
            state.homeLayer = L.marker(point, {
                interactive: false,
                icon: L.divIcon({
                    className: 'qso-home',
                    html: '<span style="color:#00e5ff;font-size:16px;text-shadow:0 0 6px #00e5ff">✦</span>',
                    iconSize: [16, 16], iconAnchor: [8, 8]
                })
            }).addTo(state.map);
        }
    }

    function fitQsoMap() {
        if (!state.map) return;
        setWorldMinZoom(state.map);
        if (!ctx.settings.qsoAutoFit) return;
        const points = state.qsos.filter(q => q.lat !== null && q.lat !== undefined &&
            q.lon !== null && q.lon !== undefined).map(q => [q.lat, q.lon]);
        const point = home();
        if (point) points.push(point);
        fitPoints(state.map, points, {L, maxZoom: fitMaxZoom(), pad: FIT_PAD});
    }

    function scheduleQsoFit() {
        if (state.view !== 'qso') return;
        clearTimeout(state._fitTimer);
        state._fitTimer = setTimeout(fitQsoMap, 150);
    }

    /* 位置来源提示段：后端降级链（QRZ 订阅 → SPOT 网格 → 本台历史坐标 →
     * 免费 Callbook → DXCC 参考点）把出处写进 coordSource，coordAccuracy 为
     * approximate 的再补一段「近似位置」。老数据两个键都为空时返回空数组，
     * 提示里不会出现多余的分隔符。 */
    function posSourceParts(qso) {
        const parts = [];
        if (qso.coordSource) parts.push(ctx.t('posSource.' + qso.coordSource));
        if (qso.coordAccuracy === 'approximate') parts.push(ctx.t('posSource.approximate'));
        return parts;
    }

    function qsoTooltip(qso) {
        const timestamp = new Date(qso.ts);
        return [qso.call, [bandLabel(qso.band, qso.freqKhz), qso.mode].filter(Boolean).join(' '),
            Number.isNaN(timestamp.getTime()) ? '' : timeAgo(ctx, timestamp),
            qso.isMult ? 'MULT' : '', ...posSourceParts(qso)].filter(Boolean).join(' · ');
    }

    function removeQsoMarker(id) {
        /* 标记过期/被替换时同步摘掉状态，否则 auto-fit 会把早已消失的点继续算进范围。 */
        state.qsos = state.qsos.filter(item => item.n1mmId !== id);
        const entry = state.byId.get(id);
        if (!entry || !state.map) return;
        entry.layers.forEach(layer => {
            if (state.map.hasLayer(layer)) state.map.removeLayer(layer);
        });
        state.byId.delete(id);
        if (state.latestId === id) state.latestId = null;
    }

    function addQsoMarker(qso) {
        if (!state.map) return;
        /* N1MM 的 gridsquare 在网格类比赛里就是对方网格，可直接落点；
         * 没被 SPOT 过、lat/lon 还没补全的 QSO 因此也能出现在地图上。 */
        let lat = Number(qso.lat), lon = Number(qso.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            const ll = qso.grid ? gridToLatLon(String(qso.grid).trim()) : null;
            if (!ll) return;
            lat = ll.lat;
            lon = ll.lon;
        }
        qso = Object.assign({}, qso, {lat, lon});
        const bornAt = qsoBornAt(qso), dieAt = qsoDieAt(bornAt);
        if (Number.isFinite(dieAt) && Date.now() >= dieAt) {
            removeQsoMarker(qso.n1mmId);
            return;
        }
        removeQsoMarker(qso.n1mmId);
        const hex = color(qso.band), layers = [], lines = [];
        const point = home();
        if (point && ctx.settings.qsoLines) {
            const paths = greatCirclePaths(point[0], point[1], qso.lat, qso.lon, gcSamples());
            const track = addTrackPaths(state.map, paths, {
                L, color: hex, weight: 1.5, opacity: 0.55, interactive: false
            });
            layers.push(...track);
            lines.push(...track);
        }
        /* 近似位置的点画成同色虚线描边的空心环并加一层光晕，精确点仍是实心圆；
         * 坐标、尺寸、isMult 角标与波段配色映射一律不动。 */
        const approx = qso.coordAccuracy === 'approximate';
        const dotStyle = approx
            ? `color:${hex};border-color:${hex};background:transparent`
            : `background:${hex}`;
        const marker = L.marker([qso.lat, qso.lon], {
            icon: L.divIcon({
                className: 'qso-dot-wrap',
                html: `<div class="qso-dot${approx ? ' qso-dot-approx' : ''}" style="${dotStyle}">${qso.isMult ? '<span class="qso-mult-badge">M</span>' : ''}</div>`,
                iconSize: [12, 12], iconAnchor: [6, 6]
            })
        }).addTo(state.map);
        marker.bindTooltip(qsoTooltip(qso), {direction: 'top'});
        layers.push(marker);
        const entry = {layers, lines, color: hex, _bornAt: bornAt, _dieAt: dieAt};
        state.byId.set(qso.n1mmId, entry);
        if (Number.isFinite(dieAt)) ctx.spot.applyMarkerFade(entry, Date.now());
        state.qsos.push(qso);
        while (state.qsos.length > ctx.settings.qsoMax) removeQsoMarker(state.qsos.shift().n1mmId);
        scheduleQsoFit();
    }

    function markLatestQso(id) {
        if (!id || state.latestId === id) return;
        const old = state.byId.get(state.latestId);
        if (old) old.lines.forEach(line => line.setStyle({color: old.color, weight: 1.5, opacity: 0.55}));
        state.latestId = id;
        const current = state.byId.get(id);
        if (current) current.lines.forEach(line => line.setStyle({color: '#2ecc71', weight: 2.5, opacity: 0.95}));
    }

    function mySpotKey(spot) {
        if (spot.spot_id !== null && spot.spot_id !== undefined) return `id${spot.spot_id}`;
        return [spot.spot_call || '?', spot.band || '', spot.freq || '', spot.timestamp || ''].join('|');
    }

    /* spots DTO 里 spot_call 是被听到的台（本台呼号），de 才是监听台。
     * 监听台缺失时返回空串，由展示层用占位符处理，绝不能再回退到本台呼号。 */
    function spotterOf(spot) {
        return String((spot && spot.de) || '').trim().toUpperCase();
    }

    /* bornAt lets history/backfill restore the spot's real age so a reloaded
     * page keeps the remaining part of mySpotTtl instead of extending it. */
    function addMySpot(spot, bornAt) {
        if (!state.map) return;
        const lat = Number(spot.lat), lon = Number(spot.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const now = Date.now(), survival = ctx.settings.mySpotTtl * 60000;
        const born = Number.isFinite(bornAt) ? Math.min(now, bornAt) : now;
        if (now - born >= survival) return;
        const key = mySpotKey(spot), old = state.mySpots.get(key);
        if (old) old.layers.forEach(layer => state.map.removeLayer(layer));
        const layers = [], point = home();
        if (point) {
            layers.push(...addTrackPaths(state.map,
                greatCirclePaths(point[0], point[1], lat, lon, gcSamples()),
                {L, color: '#e74c3c', weight: 2, opacity: 0.9, interactive: false}));
        }
        const marker = L.marker([lat, lon], {icon: ctx.spot.dotIcon('#e74c3c', 12)}).addTo(state.map);
        marker.bindTooltip([spotterOf(spot) || '—', bandLabel(spot.band, Number(spot.freq)), spot.mode]
            .filter(Boolean).join(' · '), {direction: 'top'});
        layers.push(marker);
        const entry = {layers, spot, _dieAt: born + survival, _bornAt: born};
        state.mySpots.set(key, entry);
        ctx.spot.applyMarkerFade(entry, now);
        trimMySpots();
    }

    /* 本台被播报的记录不随页面刷新消失：按当前呼号补一次历史，只保留
     * 仍在 mySpotTtl 内的行（与大屏「我的 SPOT」层同一数据源）。 */
    async function loadMySpots() {
        const my = String(ctx.settings.myCall || '').trim().toUpperCase();
        if (!my) return;
        let rows;
        try {
            rows = await fetchSpots({call: my, limit: 100});
        } catch {
            return;
        }
        if (!Array.isArray(rows) || !state.map) return;
        if (String(ctx.settings.myCall || '').trim().toUpperCase() !== my) return;
        rows.forEach(row => {
            const born = new Date(row.timestamp).getTime();
            if (Number.isFinite(born)) addMySpot(row, born);
        });
    }

    function trimMySpots() {
        if (!state.map) {
            state.mySpots.clear();
            return;
        }
        while (state.mySpots.size > ctx.settings.mySpotMax) {
            /* 历史行是「新→旧」回放的，Map 的插入顺序并不等于时间顺序；
             * 必须按到期时间挑最早的一条，否则先删掉的会是刚播报的新 SPOT。 */
            let key = null, oldest = Infinity;
            state.mySpots.forEach((entry, candidate) => {
                if (entry._dieAt < oldest) {
                    oldest = entry._dieAt;
                    key = candidate;
                }
            });
            if (key === null) break;
            state.mySpots.get(key).layers.forEach(layer => state.map.removeLayer(layer));
            state.mySpots.delete(key);
        }
    }

    function applyMySpotLimits() {
        const survival = ctx.settings.mySpotTtl * 60000;
        state.mySpots.forEach(entry => { entry._dieAt = entry._bornAt + survival; });
        trimMySpots();
        fadeMySpots(Date.now());
    }

    function clearMySpots() {
        if (state.map) state.mySpots.forEach(entry => entry.layers.forEach(layer => state.map.removeLayer(layer)));
        state.mySpots.clear();
    }

    function fadeMySpots(now) {
        if (!state.map) return;
        state.mySpots.forEach((entry, key) => {
            if (now >= entry._dieAt) {
                entry.layers.forEach(layer => state.map.removeLayer(layer));
                state.mySpots.delete(key);
            } else ctx.spot.applyMarkerFade(entry, now);
        });
    }

    function fadeQsoMarkers(now) {
        if (!state.map) return;
        for (const [id, entry] of [...state.byId]) {
            if (!Number.isFinite(entry._dieAt)) continue;
            if (now >= entry._dieAt) removeQsoMarker(id);
            else ctx.spot.applyMarkerFade(entry, now);
        }
    }

    /* 设置变更后重算所有 QSO 标记的存活截止点：立即移除过期项，其余重新淡出。 */
    function applyQsoTtl() {
        const ttl = qsoTtlMs(), now = Date.now();
        for (const [id, entry] of [...state.byId]) {
            const bornAt = Number.isFinite(entry._bornAt) ? entry._bornAt : now;
            entry._bornAt = bornAt;
            entry._dieAt = ttl > 0 ? bornAt + ttl : Infinity;
            if (Number.isFinite(entry._dieAt) && now >= entry._dieAt) {
                removeQsoMarker(id);
                continue;
            }
            ctx.spot.applyMarkerFade(entry, now);
        }
        scheduleQsoFit();
    }

    function rebuildQsoMap() {
        if (!state.map) return;
        const qsos = state.qsos.slice(), latest = state.latestId;
        [...state.byId.keys()].forEach(removeQsoMarker);
        state.qsos = [];
        qsos.forEach(addQsoMarker);
        state.latestId = null;
        if (latest) markLatestQso(latest);
        const spots = [...state.mySpots.values()].filter(entry => Date.now() < entry._dieAt);
        clearMySpots();
        for (const old of spots) {
            addMySpot(old.spot);
            const current = state.mySpots.get(mySpotKey(old.spot));
            if (current) {
                current._dieAt = old._dieAt;
                current._bornAt = old._bornAt;
                ctx.spot.applyMarkerFade(current, Date.now());
            }
        }
        rebuildHome();
        fitQsoMap();
    }

    function rememberQso(qso) {
        if (!qso.n1mmId) return;
        state.allTs.set(qso.n1mmId, new Date(qso.ts).getTime());
        state.all.set(qso.n1mmId, {
            ts: qso.ts, band: bandLabel(qso.band, qso.freqKhz)
        });
    }

    function handleQso(qso) {
        if (isPlaceholderQso(qso)) return;
        store.ingest(qso);
        state.lastQso = qso;
        rememberQso(qso);
        renderLastQso();
        addQsoMarker(qso);
        if (qso.n1mmId) markLatestQso(qso.n1mmId);
        renderQsoPanel();
        void refreshQsoCount(300);
    }

    function handleQsoDelete(message) {
        store.remove(message);
        removeQsoMarker(message.n1mmId);
        state.allTs.delete(message.n1mmId);
        state.all.delete(message.n1mmId);
        const index = state.qsos.findIndex(qso => qso.n1mmId === message.n1mmId);
        if (index >= 0) state.qsos.splice(index, 1);
        // 顶栏正显示的那条被删了：退到剩下最新的一条，一条不剩就回到占位符。
        if (state.lastQso && state.lastQso.n1mmId === message.n1mmId) {
            let newest = null, newestAt = -1;
            for (const item of state.qsos) {
                const at = new Date(item.ts).getTime();
                if (Number.isFinite(at) && at > newestAt) { newest = item; newestAt = at; }
            }
            state.lastQso = newest;
        }
        renderQsoPanel();
        void refreshQsoCount(300);
    }

    function renderLastQso() {
        const qso = state.lastQso;
        if (!qso) return;
        const timestamp = new Date(qso.ts);
        $('#qLastCall').textContent = qso.call || '—';
        $('#qLastInfo').textContent = [bandLabel(qso.band, qso.freqKhz), qso.mode,
            Number.isNaN(timestamp.getTime()) ? '' : timeAgo(ctx, timestamp)].filter(Boolean).join(' · ');
    }

    function renderQsoRate() {
        const bucketMin = rateBucketMin(), bucketMs = bucketMin * 60000;
        const slot = Math.floor(Date.now() / bucketMs);
        const counts = new Array(QSO_RATE_BUCKETS).fill(0);
        let total = 0;
        state.allTs.forEach(timestamp => {
            if (!Number.isFinite(timestamp)) return;
            const index = QSO_RATE_BUCKETS - 1 - (slot - Math.floor(timestamp / bucketMs));
            if (index >= 0 && index < QSO_RATE_BUCKETS) {
                counts[index]++;
                total++;
            }
        });
        const max = Math.max(1, ...counts), chart = $('#qRateChart');
        chart.textContent = '';
        counts.forEach((count, index) => {
            const bar = document.createElement('div');
            bar.className = 'qso-rate-bar';
            bar.title = `${(QSO_RATE_BUCKETS - 1 - index) * bucketMin}–${(QSO_RATE_BUCKETS - index) * bucketMin} min: ${count}`;
            const fill = document.createElement('div');
            fill.className = 'qso-rate-fill';
            fill.style.height = `${Math.max(count ? 6 : 1, count / max * 100)}%`;
            if (count) fill.classList.add('has-qso');
            bar.appendChild(fill);
            chart.appendChild(bar);
        });
        /* 柱状图固定 12 个桶，窗口长度是 12 × rateBucketMin 分钟；
         * 换算成每小时的速率，不能直接把窗口内条数当成 "/h"（桶宽可调 1–30 分钟）。 */
        const perHour = bucketMin > 0
            ? Math.round(total * 60 / (bucketMin * QSO_RATE_BUCKETS))
            : total;
        $('#qRateSum').textContent = `${total} QSO · ${perHour}/h`;
    }

    function renderQsoMinute() {
        const buckets = minBuckets();
        const slot = Math.floor(Date.now() / 60000), counts = new Array(buckets).fill(0);
        let total = 0;
        state.allTs.forEach(timestamp => {
            if (!Number.isFinite(timestamp)) return;
            const index = buckets - 1 - (slot - Math.floor(timestamp / 60000));
            if (index >= 0 && index < buckets) {
                counts[index]++;
                total++;
            }
        });
        const max = Math.max(1, ...counts), chart = $('#qMinChart');
        chart.textContent = '';
        counts.forEach((count, index) => {
            const bar = document.createElement('div');
            bar.className = 'qso-min-bar';
            bar.title = `${buckets - 1 - index} min: ${count}`;
            const fill = document.createElement('div');
            fill.className = 'qso-min-fill';
            fill.style.height = `${Math.max(count ? 6 : 1, count / max * 100)}%`;
            if (count) fill.classList.add('has-qso');
            bar.appendChild(fill);
            chart.appendChild(bar);
        });
        $('#qMinSum').textContent = `${total} QSO · ${(total / buckets).toFixed(1)}/min`;
    }

    function renderDist(element, values, vertical) {
        element.textContent = '';
        const rows = [...values.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
        if (!rows.length) {
            element.innerHTML = '<div class="qso-dist-empty">—</div>';
            return;
        }
        const max = Math.max(1, ...rows.map(row => row[1]));
        for (const [label, count] of rows) {
            if (!vertical) {
                const row = document.createElement('div');
                row.className = 'qso-dist-row';
                row.title = `${label}: ${count}`;
                const text = document.createElement('span');
                text.className = 'qso-dist-label';
                text.textContent = label;
                const bar = document.createElement('div');
                bar.className = 'qso-dist-bar';
                const fill = document.createElement('div');
                fill.className = 'qso-dist-fill';
                fill.style.width = `${Math.max(3, count / max * 100)}%`;
                bar.appendChild(fill);
                const number = document.createElement('span');
                number.className = 'qso-dist-count';
                number.textContent = count;
                row.append(text, bar, number);
                element.appendChild(row);
            } else {
                const column = document.createElement('div');
                column.className = 'qso-col';
                column.title = `${label}: ${count}`;
                const value = document.createElement('span');
                value.className = 'qso-col-val';
                value.textContent = count;
                const bar = document.createElement('div');
                bar.className = 'qso-col-bar';
                const fill = document.createElement('div');
                fill.className = 'qso-col-fill';
                fill.style.height = `${Math.max(4, count / max * 100)}%`;
                bar.appendChild(fill);
                const text = document.createElement('span');
                text.className = 'qso-col-label';
                text.textContent = label;
                column.append(value, bar, text);
                element.appendChild(column);
            }
        }
    }

    function renderQsoDist() {
        const bands = new Map();
        state.all.forEach(value => {
            const band = value.band || '—';
            bands.set(band, (bands.get(band) || 0) + 1);
        });
        renderDist($('#qBandDist'), bands, true);
    }

    /* 与 lib/devices/ownership.js 的 SEAT_HEARTBEAT_TIMEOUT_MS 一致：60 秒无报文即离线。 */
    const RADIO_HEARTBEAT_TIMEOUT_MS = 60000;

    function normalizeRadio(source, seat) {
        return {
            seat: String(seat || ''),
            radioNr: source && source.radioNr !== undefined ? String(source.radioNr || '') : '',
            freqKhz: Number(source && source.freqKhz),
            mode: source && source.mode ? String(source.mode) : '',
            isTransmitting: !!(source && source.isTransmitting === true),
            /* /api/station/state 的 seats 与 RadioInfo 都带 isRunning：
             * 丢掉它会让顶栏的 RUN/S&P 徽标永远是 "—"（操作员呼号按策略不展示）。 */
            isRunning: source && typeof source.isRunning === 'boolean' ? source.isRunning : null,
            ts: (source && source.ts) || null,
            stationName: (source && source.stationName) || '',
            radioName: (source && source.radioName) || ''
        };
    }

    /**
     * 本台状态栏的数据源：服务端 /api/station/state 的 seats（N1MM RadioInfo
     * 按席位/RadioNr 区分）+ 实时 WS 报文，按 RadioNr 稳定排序，报文到达顺序不影响。
     */
    function liveRadios() {
        const bySeat = new Map();
        const merge = radio => {
            if (!radio.seat) return;
            const previous = bySeat.get(radio.seat) || {};
            bySeat.set(radio.seat, Object.assign({}, previous, radio));
        };
        for (const seat of Array.isArray(state.seats) ? state.seats : []) {
            if (seat && seat.seat) merge(normalizeRadio(seat, seat.seat));
        }
        for (const [key, message] of Object.entries(state.radios || {})) {
            if (!message || typeof message !== 'object') continue;
            merge(normalizeRadio(message, message.seat || key));
        }
        return [...bySeat.values()].sort((a, b) => {
            const an = Number(a.radioNr), bn = Number(b.radioNr);
            const av = Number.isFinite(an) ? an : Number.MAX_SAFE_INTEGER;
            const bv = Number.isFinite(bn) ? bn : Number.MAX_SAFE_INTEGER;
            if (av !== bv) return av - bv;
            return String(a.seat).localeCompare(String(b.seat));
        });
    }

    function radioOnline(radio) {
        const ts = radio && radio.ts ? Date.parse(radio.ts) : NaN;
        return Number.isFinite(ts) && Date.now() - ts <= RADIO_HEARTBEAT_TIMEOUT_MS;
    }

    function updateQsoAge() {
        const timestamp = state.lastQso ? new Date(state.lastQso.ts) : null;
        $('#qtAge').textContent = timestamp && !Number.isNaN(timestamp.getTime())
            ? formatDuration(Date.now() - timestamp.getTime()) : '--:--:--';
    }

    /**
     * 这条 QSO 是哪部电台打的：按 N1MM 席位名优先、RadioNr 次之回到本台席位列表。
     * 只有单席位时不必区分；RadioNr 撞号且席位名也对不上就不硬认，避免把
     * 另一台电台的 RUN/S&P 贴到这条 QSO 上（那正是顶栏来回跳的来源）。
     */
    function qsoRadio(qso) {
        const seats = liveRadios();
        if (seats.length === 1) return seats[0];
        const name = String(qso.stationName || '').trim().toUpperCase();
        if (name) {
            const hit = seats.find(item =>
                String(item.stationName || '').trim().toUpperCase() === name);
            if (hit) return hit;
        }
        const nr = String(qso.radioNr || '').trim();
        if (nr) {
            const hits = seats.filter(item => String(item.radioNr || '').trim() === nr);
            if (hits.length === 1) return hits[0];
        }
        return null;
    }

    /* 顶栏常驻：不管有没有 QSO 都占住地图上方这一行，没有上一条 QSO 时整排显示占位符，
     * 免得首条 QSO 到达时才把地图往下挤。内容仍只讲「上一个 QSO」这一件事：
     * 来源(RUN/S&P)、频率、频段、模式、交换、打了它的操作员、距今多久。
     * 绝不回落到当前 VFO，也不再罗列两部电台现在的频率——那是主面板的活，
     * 放在这里只会随报文交替而跳。 */
    function renderQsoTopbar() {
        const bar = $('#qsoTopbar');
        if (bar) bar.classList.remove('hidden');
        const qso = state.lastQso;
        const radio = qso ? qsoRadio(qso) : null;
        const running = radio && typeof radio.isRunning === 'boolean' ? radio.isRunning : null;
        const badge = $('#qtRun');
        badge.textContent = running === null ? '—' : running ? 'RUN' : 'S&P';
        badge.className = `qt-run${running === null ? '' : running ? ' is-run' : ' is-sp'}`;
        $('#qtFreq').textContent = qso && Number.isFinite(qso.freqKhz) ? qso.freqKhz.toFixed(2) : '--.--';
        $('#qtCall').textContent = (qso && qso.call) || '—';
        $('#qtRst').textContent = qso ? `${qso.rstSnt || '--'}/${qso.rstRcv || '--'}` : '--/--';
        $('#qtExch').textContent = (qso && qso.exchange) || '—';
        $('#qtBand').textContent = qso ? bandLabel(qso.band, qso.freqKhz) || '—' : '—';
        $('#qtMode').textContent = (qso && qso.mode) || '—';
        // 右侧静态归属：哪部电台、哪个 OP 打的（空字符串时 .qt-meta span:empty 自动隐藏）。
        $('#qtRadios').textContent = radio && (radio.radioNr || radio.stationName)
            ? `R${radio.radioNr || '?'}${radio.stationName ? ' ' + radio.stationName : ''}` : '';
        // 打这条 QSO 的操作员取 N1MM ContactInfo 的 <operator>，缺失才退回该席位当前操作员。
        const opNode = $('#qtOp');
        if (opNode) opNode.textContent = qso
            ? String(qso.operator || (radio && radio.operator) || '').trim() : '';
        updateQsoAge();
    }

    function renderQsoHero() {
        const radios = liveRadios();
        if (!radios.length) {
            $('#qsoHero').innerHTML = '<div class="qso-radio-card"><div class="qso-freq-row">' +
                '<span class="qso-freq">--.--</span><span class="qso-unit">kHz</span>' +
                '<span class="st-mode">---</span></div><div class="qso-opcall"></div></div>';
            return;
        }
        $('#qsoHero').innerHTML = radios.map(radio => {
            const online = radioOnline(radio);
            const frequency = Number.isFinite(radio.freqKhz)
                ? radio.freqKhz.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})
                : '--.--';
            // 能区分是哪部电台：RadioNr 徽标 + 席位名/电台号 + 电台型号；不显示原始 seatKey。
            const identity = [
                radio.stationName || (radio.radioNr ? 'R' + radio.radioNr : ''),
                radio.radioName
            ].filter(Boolean).join(' · ');
            const classes = ['qso-radio-card'];
            if (radio.isTransmitting) classes.push('is-tx');
            if (!online) classes.push('is-offline');
            // 发射标识放在第二行：它只挤占可省略的席位文字，不进频率行，
            // 所以无论是否发射，卡片宽度和高度都不变，也不会顶开同排/相邻卡片。
            return '<div class="' + classes.join(' ') + '">' +
                '<div class="qso-freq-row">' +
                '<span class="qr-badge">R' + escapeHtml(radio.radioNr || '?') + '</span>' +
                '<span class="qso-freq">' + frequency + '</span>' +
                '<span class="qso-unit">kHz</span>' +
                '<span class="st-mode">' + escapeHtml(radio.mode || '---') + '</span>' +
                '</div>' +
                '<div class="qso-opcall">' +
                '<span class="qso-opcall-text">' + escapeHtml(identity) + '</span>' +
                (radio.isTransmitting
                    ? '<span class="st-tx">' + escapeHtml(ctx.t('stTx')) + '</span>' : '') +
                '</div>' +
                (online ? '' : '<div class="qso-radio-offline">' +
                    escapeHtml(ctx.t('dev.status.offline')) + '</div>') +
                '</div>';
        }).join('');
    }

    /* QSO 总数一律读库：Score 只负责同步占位行，不能再当展示口径。
     * 占位行没有通联明细，数字后加 *N 并用 title 说明，避免被当成真实 QSO。 */
    const placeholderTitle = count =>
        `含 ${count} 条占位记录（无通联明细） / ${count} placeholder record(s) without contact details`;

    function renderQsoCount() {
        const node = $('#qQsos');
        if (!node) return;
        const count = state.qsoCount || {};
        const total = Number.isFinite(count.total) ? count.total : store.size;
        const placeholders = Number(count.placeholders) || 0;
        if (placeholders > 0) {
            node.innerHTML = String(total) + '<sup class="qso-placeholder-mark" title="' +
                escapeHtml(placeholderTitle(placeholders)) + '">*</sup>';
        } else {
            node.textContent = String(total);
        }
    }

    async function refreshQsoCount(delay = 0) {
        if (delay > 0) {
            clearTimeout(countTimer);
            countTimer = setTimeout(() => {
                countTimer = null;
                void refreshQsoCount(0);
            }, delay);
            return;
        }
        try {
            state.qsoCount = await fetchQsoCount();
            renderQsoCount();
        } catch {
            // 计数接口失败时保留上一次结果，不清零。
        }
    }

    function renderQsoPanel() {
        renderQsoTopbar();
        renderQsoHero();
        const score = state.score, qso = state.lastQso;
        renderQsoCount();
        if (score) {
            $('#qMults').textContent = score.mults || 0;
            $('#qPoints').textContent = score.points || 0;
            $('#qScore').textContent = score.score || 0;
        }
        if (qso) {
            $('#qLastCall').textContent = qso.call || '—';
            const timestamp = new Date(qso.ts);
            $('#qLastInfo').textContent = [bandLabel(qso.band, qso.freqKhz), qso.mode,
                qso.freqKhz ? qso.freqKhz.toFixed(2) : '',
                Number.isNaN(timestamp.getTime()) ? '' : timeAgo(ctx, timestamp)].filter(Boolean).join(' · ');
        }
        renderQsoRate();
        renderQsoMinute();
        renderQsoDist();
    }

    function handleStationMessage(message) {
        state.station = applyStationMessage(state.station, message);
        if (message.type === 'score') {
            state.score = state.station.score;
            // Score 落库会补齐占位行，等写入完成后再刷新数据库总数。
            void refreshQsoCount(300);
        }
        if (message.type === 'radio') {
            state.radio = state.station.radio;
            state.radios = state.station.radios;
            // 实时报文同样写进 seats，状态栏不依赖报文到达顺序。
            const key = String(message.seat || message.radioNr || '');
            if (key) {
                const list = (Array.isArray(state.seats) ? state.seats : []).slice();
                const index = list.findIndex(item => item && String(item.seat) === key);
                const entry = normalizeRadio(message, key);
                if (index >= 0) list[index] = Object.assign({}, list[index], entry);
                else list.push(entry);
                state.seats = list;
            }
        }
        renderQsoPanel();
    }

    /* 把一份 /api/station/state 快照并进共享站态。OP 的 30 秒轮询也带同一份
     * 数据，首轮请求超时时由它补上，两个视图读到的永远是同一份。 */
    function adoptStation(station) {
        if (!station || typeof station !== 'object') return false;
        /* 电台按 key 合并：这一轮快照发出时可能还没含刚到的 WS 报文，
         * 整表替换会把刚点亮的电台又抹掉。席位列表非空才替换，空表保留现状。 */
        if (station.radios) state.radios = Object.assign({}, state.radios || {}, station.radios);
        if (Array.isArray(station.seats) && station.seats.length) state.seats = station.seats;
        if (station.radio) state.radio = station.radio;
        if (station.score) state.score = station.score;
        state.station = Object.assign({}, station, {radios: state.radios, seats: state.seats});
        renderQsoPanel();
        return true;
    }

    /* 页面重载时同源连接被静态资源占满，首个站态请求可能 15 秒超时；
     * 单次失败不重试的话，QSO/OP 整个会话都拿不到实时电台与席位。
     * 退避重试 3 次，成功即停。 */
    async function fetchStation(attempt = 0) {
        try {
            const station = await getStationState();
            adoptStation(station);
            return true;
        } catch {
            if (attempt < 3) {
                setTimeout(() => { void fetchStation(attempt + 1); }, 2000 * (attempt + 1));
            }
            return false;
        }
    }

    async function loadStation() {
        void refreshQsoCount();
        await fetchStation();
        try {
            const rows = await fetchQsos({limit: historyLimit()});
            store.replay(rows);
            const qsos = store.all().map(dbRowToQso);
            for (const qso of qsos) {
                rememberQso(qso);
                /* 坐标判定交给 addQsoMarker：它会再按 gridsquare 兜底，
                 * 这里先按 lat 过滤会让有网格但还没补经纬度的历史 QSO 永远不落点。 */
                addQsoMarker(qso);
            }
            if (rows.length) {
                state.lastQso = dbRowToQso(rows[0]);
                renderLastQso();
                renderQsoPanel();
                if (state.lastQso.n1mmId) markLatestQso(state.lastQso.n1mmId);
            }
        } catch {
            // Keep the waiting state if history is unavailable.
        }
    }

    function spellCall(call) {
        return String(call || '').toUpperCase().split('').map(character => {
            if (ICAO_ALPHABET[character]) return ICAO_ALPHABET[character];
            return character === '/' ? 'slash' : '';
        }).filter(Boolean).join(' ');
    }

    function speakAlert(text) {
        return ctx.voice ? ctx.voice.speak(text) : false;
    }

    function hideSpotAlert() {
        clearTimeout(alertTimer);
        alertTimer = null;
        $('#spotAlert').classList.add('hidden');
    }

    function hideSpotAlertAndVoice() {
        hideSpotAlert();
        clearMySpotBatch();
        if ('speechSynthesis' in window) speechSynthesis.cancel();
    }

    function fillAlert(spot, call, own, ruleNames) {
        const box = $('#spotAlert');
        const rules = $('#saRules');
        if (rules) {
            rules.textContent = ruleNames ? `${ctx.t('alTriggeredBy')}: ${ruleNames}` : '';
            rules.classList.toggle('hidden', !ruleNames);
        }
        $('#saCall').textContent = own ? ctx.settings.myCall || '—' : call || spot.call || '—';
        $('#saBand').textContent = spot.band || '';
        $('#saMode').textContent = spot.mode || '';
        $('#saFreq').textContent = spot.freq ? `${spot.freq} kHz` : '';
        const de = spotterOf(spot);
        $('#saDe').textContent = de ? `DE ${de}` : '';
        $('#saSnr').textContent = spot.snr !== null && spot.snr !== undefined
            ? `SNR ${spot.snr} dB` : spot.signal || '';
        const timestamp = new Date(spot.timestamp);
        $('#saTime').textContent = Number.isNaN(timestamp.getTime()) ? '' : timeAgo(ctx, timestamp);
        box.style.borderLeftColor = own ? '#e74c3c' : color(spot.band);
        box.classList.remove('alert-in', 'hidden');
        void box.offsetWidth;
        box.classList.add('alert-in');
        clearTimeout(alertTimer);
        alertTimer = setTimeout(hideSpotAlert, settingNumber('alertPopupMs', 8000, 2000, 30000));
    }

    /* 「我的 SPOT」批量播报：30 秒窗口内只告警一次，N≥2 时播报「你有 N 条新 SPOT」。 */
    function mySpotsPhrase(count) {
        const text = String(ctx.t('voiceMySpots', {n: count}));
        return text === 'voiceMySpots' ? `You have ${count} new spots` : text;
    }

    function clearMySpotBatch() {
        if (mySpotTimer) clearTimeout(mySpotTimer);
        mySpotTimer = null;
        mySpotLatest = null;
        mySpotBatcher.take();
    }

    function flushMySpots() {
        if (mySpotTimer) clearTimeout(mySpotTimer);
        mySpotTimer = null;
        const batch = mySpotBatcher.take();
        const spot = mySpotLatest;
        mySpotLatest = null;
        if (!batch || !spot) return;
        /* 本台被播报与视图无关：Spot / 传播 / OP 视图都要弹窗+播报，
         * 否则停在各自主视图的操作员收不到自己被打点的提醒。 */
        if (inQuietHours() || !alertAllowed(spot)) return;
        if (ctx.settings.mySpotPopup || ctx.settings.mySpotVoice) playAlertTone();
        if (ctx.settings.mySpotPopup) fillAlert(spot, ctx.settings.myCall, true);
        if (ctx.settings.mySpotVoice) {
            speakAlert(batch.count > 1 ? mySpotsPhrase(batch.count)
                : String(ctx.t('voiceMySpot')));
        }
    }

    function queueMySpot(spot) {
        const {started} = mySpotBatcher.push(Date.now());
        mySpotLatest = spot;
        if (started) mySpotTimer = setTimeout(flushMySpots, MY_SPOT_WINDOW_MS);
    }

    /* 对手提醒已统一由服务端告警模块按 新频率 / 新频段 / 换频段 判定后下发；
     * 这里只负责「我的 SPOT」，不再对对手的新 SPOT 弹窗或播报。 */
    function showSpotAlert(spot, _call, own) {
        if (!own) return;
        queueMySpot(spot);
    }

    /* Server-side rule alert: reuses the existing card, tone, speech and quiet
     * hours. The server already applied the dedupe window and minimum interval,
     * so this only renders what it decided to deliver. */
    function showRuleAlert(alert, options) {
        const allowOp = Boolean(options && options.allowOp);
        const targeted = Array.isArray(alert && alert.seats) && alert.seats.length > 0;
        if (!alert || (!allowOp && targeted)) return;
        if (state.view !== 'qso' && !(allowOp && state.view === 'op')) return;
        if (inQuietHours()) return;
        const notify = alert.notify || {};
        if (notify.sound) playAlertTone();
        if (notify.popup !== false) {
            fillAlert({
                band: alert.band,
                mode: alert.mode,
                freq: alert.freq,
                de: alert.de,
                snr: alert.snr,
                timestamp: alert.at
            }, alert.call, false, alert.ruleNames);
        }
        if (notify.voice) {
            const key = alert.kind === 'newFreq' ? 'voiceNewFreq'
                : alert.kind === 'bandChange' ? 'voiceChangeBand'
                    : alert.kind === 'newBand' ? 'voiceAlertNewBand'
                        : alert.state === 'newMultiplier' ? 'voiceAlertNewMult' : 'voiceAlertRule';
            speakAlert(String(ctx.t(key)).replace(/\{call\}/g, spellCall(alert.call)));
        }
    }

    function setViewMode(mode) {
        if (state.view === mode) return;
        const leaving = state.view;
        state.view = mode;
        const isQso = mode === 'qso', isProp = mode === 'prop', isOp = mode === 'op', isDev = mode === 'dev';
        const isOpComp = mode === 'opcomp', isBandStats = mode === 'bandstats', isRadioStats = mode === 'radiostats';
        const isFull = isQso || isProp || isOp || isDev || isOpComp || isBandStats || isRadioStats;
        $('#grid').classList.toggle('hidden', isFull);
        $('#qsoView').classList.toggle('hidden', !isQso);
        $('#propView').classList.toggle('hidden', !isProp);
        $('#opView').classList.toggle('hidden', !isOp);
        $('#devView').classList.toggle('hidden', !isDev);
        $('#opCompView').classList.toggle('hidden', !isOpComp);
        $('#bandStatsView').classList.toggle('hidden', !isBandStats);
        $('#radioInfoView').classList.toggle('hidden', !isRadioStats);
        $('#recordsPanel').classList.toggle('hidden', isFull);
        $('#qsoPanel').classList.toggle('hidden', !isQso);
        $('#btnSpotView').classList.toggle('active', mode === 'spots');
        $('#btnQsoView').classList.toggle('active', isQso);
        $('#btnPropView').classList.toggle('active', isProp);
        $('#btnOpView').classList.toggle('active', isOp);
        $('#btnDevView').classList.toggle('active', isDev);
        $('#btnOpComp').classList.toggle('active', isOpComp);
        $('#btnBandStats').classList.toggle('active', isBandStats);
        $('#btnRadioInfo').classList.toggle('active', isRadioStats);
        document.body.classList.toggle('qso-mode', isQso);
        document.body.classList.toggle('prop-mode', isProp);
        document.body.classList.toggle('op-mode', isOp);
        document.body.classList.toggle('dev-mode', isDev);
        // 三个统计视图共用一套 body 类，样式（隐藏工具条余量、铺满高度）只写一份。
        document.body.classList.toggle('stats-mode', isOpComp || isBandStats || isRadioStats);
        if (leaving === 'prop' && !isProp) ctx.prop?.hide();
        if (leaving === 'op' && !isOp) ctx.op?.hide();
        if (leaving === 'dev' && !isDev) ctx.devices?.hide();
        if (leaving === 'opcomp' && !isOpComp) ctx.opComp?.hide();
        if (leaving === 'bandstats' && !isBandStats) ctx.bandStats?.hide();
        if (leaving === 'radiostats' && !isRadioStats) ctx.radioInfo?.hide();
        if (isQso) {
            state.map.invalidateSize();
            fitQsoMap();
            renderQsoPanel();
        } else if (isProp) {
            ctx.prop?.show();
        } else if (isOp) {
            hideSpotAlertAndVoice();
            ctx.op?.show();
        } else if (isDev) {
            hideSpotAlertAndVoice();
            ctx.devices?.show();
        } else if (isOpComp) {
            hideSpotAlertAndVoice();
            ctx.opComp?.show();
        } else if (isBandStats) {
            hideSpotAlertAndVoice();
            ctx.bandStats?.show();
        } else if (isRadioStats) {
            hideSpotAlertAndVoice();
            ctx.radioInfo?.show();
        } else {
            hideSpotAlertAndVoice();
            ctx.spot.refreshMaps();
            ctx.spot.resync();
        }
        ctx.settingsPage?.closeAppMenu();
    }

    function refreshMap() {
        if (state.map) {
            state.map.invalidateSize();
            fitQsoMap();
        }
    }

    function applyDisplaySettings() {
        state.terminator?.setVisible(ctx.settings.terminatorShow !== false);
        state.terminator?.setIntervalMs(settingNumber('terminatorSec', 60, 30, 600) * 1000);
        if (state.view === 'qso') {
            rebuildQsoMap();
            renderQsoPanel();
        }
    }

    function tick(now = Date.now()) {
        fadeMySpots(now);
        fadeQsoMarkers(now);
        if (state.lastQso) {
            renderLastQso();
            if (state.view === 'qso') renderQsoPanel();
        }
    }

    return {
        state, store, init, loadStation, adoptStation, handleQso, handleQsoDelete, handleStationMessage,
        renderQsoPanel, renderLastQso, updateQsoAge, rebuildQsoMap, rebuildHome,
        fitQsoMap, refreshMap, setViewMode, setTileProvider: key => state.base.setTileProvider(key),
        addMySpot, clearMySpots, applyMySpotLimits, applyQsoTtl, showSpotAlert, showRuleAlert, applyDisplaySettings,
        hideSpotAlert, hideSpotAlertAndVoice, tick
    };
}
