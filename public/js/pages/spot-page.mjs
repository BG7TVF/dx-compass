import {getLeaflet} from '../../shared/map/leaflet.mjs';
import {
    createBaseMap, fitPoints, fitWorld
} from '../../shared/map/base-map.mjs';
import {createTerminator} from '../../shared/map/terminator.mjs';
import {addTrackPaths} from '../../shared/map/layers.mjs';
import {greatCirclePaths} from '../../shared/geo/great-circle.mjs';
import {createSpotStore, fetchSpots, spotKey} from '../../shared/data/spots.mjs';
import {bandColorOf, ttlForMode} from '../settings-model.mjs';
import {$, $$, formatTime, timeAgo} from '../ui.mjs';

const MAX_CELLS = 9;
/* 自动适配留白不再是设置项（cfgV6 移除 fitPad），固定用 8%。 */
const FIT_PAD = 0.08;

function readNumber(settings, key, fallback, min, max) {
    const value = Number(settings && settings[key]);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, value));
}

function readBool(settings, key, fallback) {
    const value = settings && settings[key];
    return typeof value === 'boolean' ? value : fallback;
}

export function createSpotPage(ctx) {
    const L = getLeaflet();
    const store = createSpotStore();
    const state = {
        layout: '1x1', cells: [], callsigns: [], totalSpots: 0,
        connState: 'disconnected',
        rotation: {
            offset: 0, timer: null, running: false,
            intervalSec: parseInt(localStorage.getItem('dxcompass-rot-sec'), 10) || 15
        }
    };

    const ttl = spot => ttlForMode(ctx.settings, spot.mode);
    const color = band => bandColorOf(ctx.settings, band);
    /* Layout membership (which cells participate in the current 1x1/2x2/3x3
     * grid) must stay independent from "currently painted": callsigns, rotation
     * and history replay keep running while another view hides the whole grid. */
    const layoutCells = () => state.cells.filter(cell => cell.el.style.display !== 'none');
    /* A cell is renderable only when it is actually laid out: getClientRects()
     * is empty when any ancestor is display:none, and the container sizes catch
     * the zero-height/zero-width case that produced the 0x0 heat canvases. */
    const cellRenderable = cell => Boolean(cell && cell.map) &&
        cell.el.getClientRects().length > 0 &&
        cell.map.getContainer().clientWidth > 0 &&
        cell.map.getContainer().clientHeight > 0;
    const visibleCells = () => layoutCells().filter(cellRenderable);
    const heatEnabled = () => readBool(ctx.settings, 'heatShow', true);
    const heatOptions = () => ({
        radius: readNumber(ctx.settings, 'heatRadius', 38, 10, 80),
        blur: readNumber(ctx.settings, 'heatBlur', 28, 5, 60),
        minOpacity: readNumber(ctx.settings, 'heatOpacity', 0.3, 0.05, 1),
        maxZoom: readNumber(ctx.settings, 'autoFitMaxZoom', 7, 3, 10)
    });
    const markerSize = which => readNumber(ctx.settings,
        which === 'monitored' ? 'monitoredSize' : 'spotterSize',
        which === 'monitored' ? 14 : 12, 4, 24);
    const gcEnabled = () => readBool(ctx.settings, 'gcShow', true);
    const gcSamples = () => readNumber(ctx.settings, 'gcSamples', 64, 16, 128);
    const markerLimit = () => readNumber(ctx.settings, 'markerMax', 500, 100, 2000);
    const fitMaxZoom = () => readNumber(ctx.settings, 'autoFitMaxZoom', 7, 3, 10);
    const historyLimit = () => readNumber(ctx.settings, 'historyLimit', 500, 100, 2000);
    const terminatorOptions = () => ({
        L,
        shifts: [0],
        intervalMs: readNumber(ctx.settings, 'terminatorSec', 60, 30, 600) * 1000,
        visible: readBool(ctx.settings, 'terminatorShow', true)
    });
    const rotationPages = () => Math.max(1, Math.ceil(
        state.callsigns.filter(Boolean).length / (layoutCells().length || 1)));
    const rotationNeeded = () => rotationPages() > 1;

    function setConnState(value) {
        state.connState = value === 'closed' ? 'disconnected' : value;
        $('#connDot').className = `conn-dot ${state.connState}`;
        $('#connText').textContent = state.connState === 'connected' ? ctx.t('connected') :
            state.connState === 'connecting' ? ctx.t('connecting') : ctx.t('disconnected');
    }

    function heatCounts(cell) {
        const counts = {};
        for (const group of cell.markers) {
            const spot = group._spot;
            if (!isHeatSpot(spot)) continue;
            const band = spot.band || '?';
            counts[band] = (counts[band] || 0) + 1;
        }
        return counts;
    }

    function renderCellInfo(cell) {
        const chips = [];
        const counts = heatCounts(cell);
        for (const band of Object.keys(cell.bandInfo)) {
            const spot = cell.bandInfo[band].spot;
            const bandColor = color(band);
            const signal = spot.snr !== null && spot.snr !== undefined
                ? `${spot.snr} dB` : (spot.signal || '');
            const heatable = counts[band] > 0;
            const className = `ci-chip${heatable ? ' heat-on' : ''}` +
                `${cell.activeBand === band && heatable ? ' active' : ''}`;
            chips.push(`<div class="${className}" data-band="${band}" style="border-color:${bandColor}">
                <span class="ci-band" style="color:${bandColor}">${band}</span>
                <span class="ci-freq">${spot.freq ? `${spot.freq} kHz` : ''}</span>
                <span class="ci-mode">${spot.mode || ''}</span>
                <span class="ci-sig">${signal}</span>
                <span class="ci-age">${timeAgo(ctx, new Date(spot.timestamp))}</span>
            </div>`);
        }
        cell.info.innerHTML = chips.join('');
    }

    function isHeatSpot(spot) {
        return (spot.mode === 'CW' || spot.mode === 'DIGI') &&
            typeof spot.snr === 'number' && Number.isFinite(spot.snr) &&
            spot.lat !== null && spot.lat !== undefined &&
            spot.lon !== null && spot.lon !== undefined;
    }

    function updateHeat(cell, band, now = Date.now()) {
        /* Never create/draw a heat layer on a map that is not laid out: the
         * canvas would be sized 0x0 and simpleheat's getImageData would throw. */
        if (!cellRenderable(cell)) return;
        const points = [];
        for (const group of cell.markers) {
            const spot = group._spot;
            if ((spot.band || '?') !== band || !isHeatSpot(spot)) continue;
            const total = group._dieAt - group._bornAt;
            const opacity = total > 0 ? Math.max(0, Math.min(1, (group._dieAt - now) / total)) : 1;
            const weight = Math.max(0.1, Math.min(1, (spot.snr + 25) / 40));
            points.push([spot.lat, spot.lon, weight * opacity]);
        }
        let layer = cell.heat[band];
        if (!heatEnabled()) {
            if (layer && cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            return;
        }
        if (!points.length && !layer) return;
        if (!layer) {
            layer = L.heatLayer([], {
                ...heatOptions(),
                gradient: {0.2: '#2b4bff', 0.4: '#00e5ff', 0.6: '#2ecc71',
                    0.75: '#f1c40f', 0.9: '#e67e22', 1: '#e74c3c'}
            });
            cell.heat[band] = layer;
        }
        /* Decide visibility first: setLatLngs() queues a redraw frame, so it
         * must never run on a layer we are about to remove — the frame would
         * fire after Leaflet nulls _map and read getSize() of null. */
        const show = cell.activeBand === band && points.length > 0;
        if (!show) {
            if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            return;
        }
        if (!cell.map.hasLayer(layer)) cell.map.addLayer(layer);
        layer.setLatLngs(points);
    }

    function refreshActiveBand(cell) {
        const counts = heatCounts(cell), bands = Object.keys(counts);
        if (cell.activeBand && !counts[cell.activeBand]) {
            cell.activeBand = null;
            cell.bandPinned = false;
        }
        if (!cell.activeBand && bands.length) {
            cell.activeBand = bands.reduce((best, band) => counts[band] > counts[best] ? band : best, bands[0]);
        } else if (!cell.bandPinned && cell.activeBand && bands.length) {
            cell.activeBand = bands.reduce((best, band) => counts[band] > counts[best] ? band : best, cell.activeBand);
        }
        if (!cellRenderable(cell)) return;
        new Set([...Object.keys(cell.heat), ...bands]).forEach(band => updateHeat(cell, band));
    }

    function selectBand(cell, band) {
        if (heatCounts(cell)[band] === undefined) return;
        cell.activeBand = band;
        cell.bandPinned = true;
        Object.keys(cell.heat).forEach(key => updateHeat(cell, key));
        renderCellInfo(cell);
    }

    function fitCellView(cell) {
        if (!cellRenderable(cell)) return;
        const points = [];
        for (const group of cell.markers) {
            const spot = group._spot;
            if (spot.lat !== null && spot.lat !== undefined && spot.lon !== null && spot.lon !== undefined) {
                points.push([spot.lat, spot.lon]);
            }
            if (spot.dx_lat !== null && spot.dx_lat !== undefined &&
                spot.dx_lon !== null && spot.dx_lon !== undefined) {
                points.push([spot.dx_lat, spot.dx_lon]);
            }
        }
        fitPoints(cell.map, points, {L, maxZoom: fitMaxZoom(), pad: FIT_PAD});
    }

    function scheduleFit(cell) {
        clearTimeout(cell._fitTimer);
        cell._fitTimer = setTimeout(() => fitCellView(cell), 150);
    }

    /* 单元格角标口径 = 当前可见标记数，而不是历史累计：TTL 到期、markerMax
     * 裁剪都必须从这里回减，否则数字只增不减、和地图上的点对不上。 */
    function syncCellCount(cell) {
        cell.count = cell.markers.length;
        cell.countEl.textContent = String(cell.count);
        cell.countEl.classList.toggle('has-spots', cell.count > 0);
    }

    function clearCell(cell) {
        for (const group of cell.markers) {
            clearTimeout(group._ttl);
            for (const layer of group.layers || [group]) {
                if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            }
        }
        cell.markers = [];
        syncCellCount(cell);
        cell.info.innerHTML = '';
        cell.bandInfo = {};
        Object.values(cell.heat).forEach(layer => {
            if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
        });
        cell.heat = {};
        cell.activeBand = null;
        cell.bandPinned = false;
        cell.seen.clear();
        clearTimeout(cell._fitTimer);
        if (cell.map) fitWorld(cell.map);
    }

    function dotIcon(hex, size) {
        return L.divIcon({
            className: 'fresh-marker',
            html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${hex};border:2px solid #fff;box-shadow:0 0 6px ${hex};"></div>`,
            iconSize: [size, size], iconAnchor: [size / 2, size / 2]
        });
    }

    function applyMarkerFade(group, now) {
        const total = group._dieAt - group._bornAt;
        if (total <= 0) return;
        const opacity = Math.max(0, Math.min(1, (group._dieAt - now) / total));
        for (const layer of group.layers) {
            if (layer instanceof L.Polyline) layer.setStyle({opacity: 0.85 * opacity});
            else {
                const element = layer.getElement && layer.getElement();
                if (element) element.style.opacity = opacity;
            }
        }
    }

    function removeMarker(cell, group) {
        const index = cell.markers.indexOf(group);
        if (index >= 0) cell.markers.splice(index, 1);
        group.layers.forEach(layer => {
            if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
        });
        syncCellCount(cell);
        refreshActiveBand(cell);
        renderCellInfo(cell);
        scheduleFit(cell);
    }

    function addMarkerToCell(cell, spot, ttlMs) {
        /* 一格只该画「谁听到了这个台」，所以监听台就是本格呼号自己的行必须挡掉。
         * 客户现场实测：BY5HB 这格的热团压在它自己 QTH（PM00BB）上，那 2 行的 de 与
         * monitored_call 都等于 BY5HB——因为它此刻是以监听台身份在上报，服务端把
         * monitored.includes(de) 的那条分支命中了（lib/spots/service.js）。这类行既
         * 不是别人在听它，也就不能算进它的监听密集度。另有一批 spot_call 兜底漏进来的
         * 自报行（de=本格、monitored_call 为空），共享库 select() 的 spot_call 兜底被
         * tests/shared-stores.test.mjs 钉住不能动，只能在唯一的进格入口按 de 拦。 */
        const cellCall = String(cell.call || '').toUpperCase();
        if (cellCall && String(spot.de || '').toUpperCase() === cellCall) return;
        const hasDe = spot.lat !== null && spot.lat !== undefined && spot.lon !== null && spot.lon !== undefined;
        const hasDx = spot.dx_lat !== null && spot.dx_lat !== undefined &&
            spot.dx_lon !== null && spot.dx_lon !== undefined;
        if (!hasDe && !hasDx) return;
        const key = spotKey(spot);
        if (!key || cell.seen.has(key)) return;
        cell.seen.add(key);
        const fullTtl = ttl(spot);
        if (ttlMs === undefined) ttlMs = fullTtl;
        if (ttlMs <= 0) return;
        const layers = [];
        let monitoredMarker = null;
        let spotterMarker = null;
        let tracks = [];
        if (hasDx) {
            monitoredMarker = L.marker([spot.dx_lat, spot.dx_lon], {
                icon: dotIcon('#2ecc71', markerSize('monitored'))
            }).addTo(cell.map);
            monitoredMarker.bindPopup(`<b>${spot.monitored_call || spot.spot_call}</b> (monitored)<br>${spot.dx_lat.toFixed(4)}, ${spot.dx_lon.toFixed(4)}`);
            layers.push(monitoredMarker);
        }
        if (hasDe) {
            const signal = spot.signal ? `Signal: ${spot.signal}` :
                spot.snr !== null && spot.snr !== undefined ? `SNR: ${spot.snr} dB` : '';
            spotterMarker = L.marker([spot.lat, spot.lon], {
                icon: dotIcon('#e74c3c', markerSize('spotter'))
            }).addTo(cell.map);
            spotterMarker.bindPopup(`<b>${spot.de}</b> (spotter)<br>Freq: ${spot.freq} kHz ${spot.band ? `(${spot.band})` : ''}<br>${signal}<br>Mode: ${spot.mode || '—'}<br>Distance: ${spot.distance_km} km (${spot.distance_miles} mi)<br>Time: ${formatTime(spot.timestamp, ctx.settings)}<br><i>${spot.comment || ''}</i>`);
            layers.push(spotterMarker);
        }
        if (hasDe && hasDx && gcEnabled()) {
            const paths = greatCirclePaths(spot.dx_lat, spot.dx_lon, spot.lat, spot.lon, gcSamples());
            tracks = addTrackPaths(cell.map, paths, {
                L, color: color(spot.band), weight: 2, opacity: 0.85
            });
            layers.push(...tracks);
        }
        const now = Date.now();
        const group = {
            layers, tracks, monitoredMarker, spotterMarker,
            _spot: spot, _addedAt: now, _dieAt: now + ttlMs
        };
        group._bornAt = group._dieAt - fullTtl;
        group._ttl = setTimeout(() => removeMarker(cell, group), ttlMs);
        applyMarkerFade(group, now);
        cell.markers.push(group);
        syncCellCount(cell);
        cell.bandInfo[spot.band || '?'] = {spot, addedAt: now - (fullTtl - ttlMs)};
        refreshActiveBand(cell);
        renderCellInfo(cell);
        scheduleFit(cell);
        if (cell.markers.length > markerLimit()) {
            const old = cell.markers.shift();
            clearTimeout(old._ttl);
            old.layers.forEach(layer => {
                if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            });
            syncCellCount(cell);
            refreshActiveBand(cell);
            renderCellInfo(cell);
        }
    }

    async function replayCellHistory(cell) {
        const call = cell.call;
        if (!call) return;
        try {
            const rows = await fetchSpots({call, limit: historyLimit()});
            store.replay(rows);
            if (cell.call !== call) return;
            const now = Date.now();
            for (const spot of store.byCall(call)) {
                const timestamp = new Date(spot.timestamp).getTime();
                if (!Number.isFinite(timestamp)) continue;
                const survival = ttl(spot);
                if (timestamp < now - survival) continue;
                addMarkerToCell(cell, spot, survival - (now - timestamp));
            }
        } catch {
            // A rotated cell simply retries on its next history/manual refresh.
        }
    }

    async function replayHistory() {
        for (const cell of layoutCells()) {
            if (cell.call) await replayCellHistory(cell);
        }
    }

    function setCellCall(cell, call) {
        if (cell.call === call) return;
        if (cell.call) clearCell(cell);
        cell.call = call;
        cell.callLabel.textContent = call || '—';
        cell.hint.style.display = call ? 'none' : '';
        fitWorld(cell.map);
        if (call) void replayCellHistory(cell);
    }

    function assignCalls() {
        const calls = state.callsigns.filter(Boolean);
        layoutCells().forEach((cell, index) => {
            setCellCall(cell, index < calls.length ? calls[(index + state.rotation.offset) % calls.length] : '');
        });
        state.cells.forEach(cell => {
            if (cell.el.style.display === 'none') setCellCall(cell, '');
        });
    }

    function updateRotateUI() {
        const button = $('#btnRotate');
        if (!button) return;
        const pages = rotationPages(), needed = pages > 1;
        button.disabled = !needed;
        $('#btnRotateNext').disabled = !needed;
        button.classList.toggle('running', state.rotation.running);
        button.textContent = state.rotation.running ? ctx.t('stopRot') : ctx.t('startRot');
        $('#rotPage').textContent = needed ? `${state.rotation.offset % pages + 1}/${pages}` : '';
    }

    function stopRotation() {
        state.rotation.running = false;
        clearInterval(state.rotation.timer);
        state.rotation.timer = null;
    }

    function rotateStep() {
        if (!rotationNeeded()) return;
        state.rotation.offset++;
        assignCalls();
        updateRotateUI();
    }

    function startRotation() {
        if (!rotationNeeded() || state.rotation.running) return;
        state.rotation.running = true;
        state.rotation.timer = setInterval(rotateStep, Math.max(3, state.rotation.intervalSec) * 1000);
        updateRotateUI();
    }

    function restartRotationTimer() {
        if (!state.rotation.running) return;
        clearInterval(state.rotation.timer);
        state.rotation.timer = setInterval(rotateStep, Math.max(3, state.rotation.intervalSec) * 1000);
    }

    function setLayout(layout, persist = true) {
        state.layout = layout;
        if (persist && ctx.settings.layout !== layout) {
            ctx.settings.layout = layout;
            ctx.saveSettings();
        }
        $('#grid').className = `grid layout-${layout}`;
        const count = Number(layout[0]) * Number(layout[2]);
        state.cells.forEach((cell, index) => { cell.el.style.display = index < count ? '' : 'none'; });
        setTimeout(() => visibleCells().forEach(cell => {
            cell.map.invalidateSize();
            fitCellView(cell);
        }), 50);
        $$('.layout-btn').forEach(button => button.classList.toggle('active', button.dataset.layout === layout));
        if (!rotationNeeded()) {
            state.rotation.offset = 0;
            stopRotation();
        }
        assignCalls();
        updateRotateUI();
    }

    function createCell(index) {
        const element = document.createElement('div');
        element.className = 'cell';
        element.dataset.index = index;
        element.innerHTML = `<div class="cell-header"><span class="call-label">—</span><span class="spot-count">0</span><button class="clear-cell-btn" title="${ctx.t('map.clear')}">×</button></div><div class="cell-info"></div><div class="map"></div><div class="cell-empty-hint"><span class="hint-icon">📡</span>${ctx.t('cellHint')}</div>`;
        const cell = {
            index, call: '', map: null, base: null, terminator: null, markers: [], count: 0,
            bandInfo: {}, heat: {}, activeBand: null, bandPinned: false, seen: new Set(),
            el: element, callLabel: element.querySelector('.call-label'),
            countEl: element.querySelector('.spot-count'), hint: element.querySelector('.cell-empty-hint'),
            info: element.querySelector('.cell-info')
        };
        element.querySelector('.clear-cell-btn').addEventListener('click', () => clearCell(cell));
        cell.info.addEventListener('click', event => {
            const chip = event.target.closest('.ci-chip');
            if (chip) selectBand(cell, chip.dataset.band);
        });
        return cell;
    }

    /* Create the Leaflet map only after the cell is attached to the document,
     * so its first size measurement is the real one instead of 0x0. */
    function mountCell(cell) {
        const base = createBaseMap(cell.el.querySelector('.map'), {L, provider: ctx.settings.tiles});
        cell.base = base;
        cell.map = base.map;
        cell.terminator = createTerminator(base.map, terminatorOptions());
    }

    function applyCallsigns(calls) {
        const next = (calls || []).map(call => String(call || '').toUpperCase());
        const changed = next.length !== state.callsigns.length || next.some((call, i) => call !== state.callsigns[i]);
        state.callsigns = next;
        if (changed) {
            state.rotation.offset = 0;
            if (!rotationNeeded()) stopRotation();
            assignCalls();
        }
        updateRotateUI();
        ctx.records?.populateCallSelect();
    }

    function handleSpot(spot) {
        if (!spot || (!spot.monitored_call && !spot.call)) return;
        if (!store.ingest(spot)) return;
        const call = String(spot.monitored_call || spot.call || '').toUpperCase();
        const isMySpot = ctx.settings.myCall && call === ctx.settings.myCall;
        if (isMySpot) ctx.qso?.addMySpot(spot);
        state.totalSpots++;
        $('#spotCount').textContent = ctx.t('spotsN')(state.totalSpots);
        const cell = state.cells.find(item => item.call && item.call.toUpperCase() === call);
        if (cell) {
            addMarkerToCell(cell, spot);
            const selected = $('#recordCallSelect').value;
            if (selected === call || selected === '') ctx.records?.refreshSoon();
        }
        ctx.qso?.showSpotAlert(spot, call, isMySpot);
    }

    function setTileProvider(key) {
        state.cells.forEach(cell => cell.base.setTileProvider(key));
    }

    function applyBandColors() {
        for (const cell of state.cells) {
            for (const group of cell.markers) {
                for (const layer of group.layers) {
                    if (layer instanceof L.Polyline) layer.setStyle({color: color(group._spot.band)});
                }
            }
            if (Object.keys(cell.bandInfo).length) renderCellInfo(cell);
        }
    }

    function syncTrackLayers(cell, group) {
        const spot = group._spot;
        const hasDe = spot.lat !== null && spot.lat !== undefined && spot.lon !== null && spot.lon !== undefined;
        const hasDx = spot.dx_lat !== null && spot.dx_lat !== undefined &&
            spot.dx_lon !== null && spot.dx_lon !== undefined;
        const tracks = group.tracks || [];
        if (!gcEnabled() || !hasDe || !hasDx) {
            tracks.forEach(layer => {
                if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            });
            group.layers = (group.layers || []).filter(layer => !tracks.includes(layer));
            group.tracks = [];
            return;
        }
        if (tracks.length) return;
        const paths = greatCirclePaths(spot.dx_lat, spot.dx_lon, spot.lat, spot.lon, gcSamples());
        group.tracks = addTrackPaths(cell.map, paths, {
            L, color: color(spot.band), weight: 2, opacity: 0.85
        });
        group.layers.push(...group.tracks);
        applyMarkerFade(group, Date.now());
    }

    function applyMapSettings() {
        state.cells.forEach(cell => {
            cell.terminator.setVisible(readBool(ctx.settings, 'terminatorShow', true));
            cell.terminator.setIntervalMs(readNumber(ctx.settings, 'terminatorSec', 60, 30, 600) * 1000);
            Object.values(cell.heat).forEach(layer => {
                if (cell.map.hasLayer(layer)) cell.map.removeLayer(layer);
            });
            cell.heat = {};
            cell.markers.forEach(group => {
                if (group.monitoredMarker) group.monitoredMarker.setIcon(dotIcon('#2ecc71', markerSize('monitored')));
                if (group.spotterMarker) group.spotterMarker.setIcon(dotIcon('#e74c3c', markerSize('spotter')));
                syncTrackLayers(cell, group);
            });
            refreshActiveBand(cell);
            if (cell.el.style.display !== 'none') fitCellView(cell);
        });
    }

    function refreshMaps() {
        visibleCells().forEach(cell => {
            cell.map.invalidateSize();
            fitCellView(cell);
        });
    }

    /* Called when the spot grid becomes visible again: heat/fade updates were
     * skipped while hidden, so recompute them once for the painted cells. */
    function resync() {
        const now = Date.now();
        visibleCells().forEach(cell => {
            cell.markers.forEach(group => applyMarkerFade(group, now));
            refreshActiveBand(cell);
        });
    }

    function applyLang() {
        state.cells.forEach(cell => {
            cell.hint.innerHTML = `<span class="hint-icon">📡</span>${ctx.t('cellHint')}`;
            const clear = cell.el.querySelector('.clear-cell-btn');
            if (clear) clear.title = ctx.t('map.clear');
            if (Object.keys(cell.bandInfo).length) renderCellInfo(cell);
        });
        setConnState(state.connState);
        updateRotateUI();
    }

    function tick(now = Date.now()) {
        state.cells.forEach(cell => {
            if (!cellRenderable(cell)) return;
            cell.markers.forEach(group => applyMarkerFade(group, now));
            Object.keys(cell.heat).forEach(band => updateHeat(cell, band, now));
        });
    }

    function prune(now = Date.now()) {
        state.cells.forEach(cell => {
            let changed = false;
            Object.keys(cell.bandInfo).forEach(band => {
                if (now - cell.bandInfo[band].addedAt > ttl(cell.bandInfo[band].spot)) {
                    delete cell.bandInfo[band];
                    changed = true;
                }
            });
            if (Object.keys(cell.bandInfo).length) renderCellInfo(cell);
            else if (changed) cell.info.innerHTML = '';
            if (changed) refreshActiveBand(cell);
        });
    }

    function init() {
        const grid = $('#grid');
        for (let index = 0; index < MAX_CELLS; index++) {
            const cell = createCell(index);
            state.cells.push(cell);
            grid.appendChild(cell.el);
        }
        state.cells.forEach(mountCell);
        setLayout(ctx.settings.layout, false);
        $('#rotSec').value = state.rotation.intervalSec;
    }

    return {
        state, store, init, applyCallsigns, applyLang, applyBandColors, applyMapSettings, setConnState,
        setLayout, handleSpot, replayHistory,
        setTileProvider, refreshMaps, resync, fitCellView, visibleCells, clearCell,
        startRotation, stopRotation, rotateStep, restartRotationTimer, updateRotateUI,
        tick, prune, dotIcon, applyMarkerFade,
        setRotationInterval(value) {
            state.rotation.intervalSec = Math.min(600, Math.max(3, value || 3));
            $('#rotSec').value = state.rotation.intervalSec;
            localStorage.setItem('dxcompass-rot-sec', String(state.rotation.intervalSec));
            restartRotationTimer();
        }
    };
}
