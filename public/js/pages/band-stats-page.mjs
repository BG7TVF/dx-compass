/**
 * Band Stats 视图：复刻上游 Band Stats 页面。
 *
 * 逐波段小结表 + 每波段两条趋势迷你线（QSO/分与 SPOT/分）。趋势线复用
 * bigscreen/wall-charts.mjs 的 drawLine，不另造折线模块；波段配色复用
 * settings-model 的 DEFAULT_BAND_COLORS。数据唯一来源是 stats.mjs 的
 * getBandStats，页面不重算聚合、不从别处混入。
 */
import {$, escapeHtml as esc} from '../ui.mjs';
import {getBandStats} from '../../shared/data/stats.mjs';
import {createPoller} from '../../shared/monitoring/poller.mjs';
import {drawLine} from '../../bigscreen/wall-charts.mjs';
import {DEFAULT_BAND_COLORS, normalizeBand} from '../settings-model.mjs';

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const FALLBACK = '#7aa8ff';

/* 波段配色统一走 normalizeBand 归一化后再查表（与 bandColorOf 同一口径），
 * 兼容库里可能出现的「20」「20m」「14」等多种写法，避免未命中回落成蓝色。 */
function bandKey(band) {
    return normalizeBand(band).toLowerCase();
}

// 把 {band,points:[{t,count}]} 的 series 里某波段的 count 数组取出来。
function countsFor(seriesObj, band) {
    const list = seriesObj && Array.isArray(seriesObj.series) ? seriesObj.series : [];
    const hit = list.find(s => s && s.band === band);
    if (!hit || !Array.isArray(hit.points)) return [];
    return hit.points.map(p => num(p && p.count));
}

function safeId(band) {
    return String(band || 'band').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function createBandStatsPage(ctx) {
    const state = {active: false, data: null, error: null};

    async function load() {
        if (!state.active) return;
        try {
            state.data = await getBandStats();
            state.error = null;
        } catch (error) {
            state.error = error && error.message ? error.message : String(error);
        }
        render();
    }

    const poller = createPoller(load, {intervalMs: 5000, immediate: false});

    function render() {
        const wrap = $('#bandStatsBody');
        if (!wrap) return;
        if (state.error) {
            wrap.innerHTML = `<div class="st-error">${ctx.t('stats.error')}: ${esc(state.error)}</div>`;
            syncUpdated();
            return;
        }
        const d = state.data;
        if (!d) {
            wrap.innerHTML = `<div class="st-empty">${esc(ctx.t('stats.loading'))}</div>`;
            syncUpdated();
            return;
        }
        const bands = Array.isArray(d.bands) ? d.bands : [];

        const rows = bands.map(b => {
            const color = DEFAULT_BAND_COLORS[bandKey(b.band)] || FALLBACK;
            const id = safeId(b.band);
            const label = normalizeBand(b.band) || '—';
            return `<tr style="--st-band:${esc(color)}">
                <td class="st-band"><i class="st-dot" style="background:${esc(color)}"></i>${esc(label)}</td>
                <td>${num(b.qsos)}</td>
                <td class="st-busted">${num(b.busted)}</td>
                <td>${num(b.points)}</td>
                <td>${num(b.mults)}</td>
                <td>${num(b.rate1h)}</td>
                <td class="st-score">${num(b.score)}</td>
                <td class="st-spark"><canvas id="bdsq_${id}" class="st-canvas"></canvas></td>
                <td class="st-spark"><canvas id="bdss_${id}" class="st-canvas"></canvas></td>
            </tr>`;
        }).join('');

        wrap.innerHTML = `<table class="st-table">
            <thead><tr>
                <th>${esc(ctx.t('bandstats.band'))}</th>
                <th>${esc(ctx.t('bandstats.qsos'))}</th>
                <th>${esc(ctx.t('bandstats.busted'))}</th>
                <th>${esc(ctx.t('bandstats.points'))}</th>
                <th>${esc(ctx.t('bandstats.mults'))}</th>
                <th>${esc(ctx.t('bandstats.rate1h'))}</th>
                <th>${esc(ctx.t('bandstats.score'))}</th>
                <th>${esc(ctx.t('bandstats.qsoTrend'))}</th>
                <th>${esc(ctx.t('bandstats.spotTrend'))}</th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="9" class="st-empty">${esc(ctx.t('bandstats.none'))}</td></tr>`}</tbody>
        </table>`;

        drawSparks(bands, d);
        syncUpdated();
    }

    function drawSparks(bands, d) {
        for (const b of bands) {
            const id = safeId(b.band);
            const color = DEFAULT_BAND_COLORS[bandKey(b.band)] || FALLBACK;
            drawLine(`#bdsq_${id}`, countsFor(d.qsoSeries, b.band), color);
            drawLine(`#bdss_${id}`, countsFor(d.spotSeries, b.band), color, {lineW: 1, areaAlpha: 0});
        }
    }

    function syncUpdated() {
        const el = $('#bandStatsUpdated');
        if (el) {
            el.textContent = state.data && state.data.generatedAt
                ? new Date(state.data.generatedAt).toISOString().slice(11, 19) + 'Z'
                : '--:--:--';
        }
        const title = $('#bandStatsTitle');
        if (title) title.textContent = ctx.t('bandstats.title');
    }

    function init() {}

    async function show() {
        state.active = true;
        const view = $('#bandStatsView');
        if (view) view.classList.remove('hidden');
        render();
        poller.start();
        if (!poller.pending) void load();
    }

    function hide() {
        state.active = false;
        poller.stop();
        const view = $('#bandStatsView');
        if (view) view.classList.add('hidden');
    }

    function refresh() {
        if (state.active) void load();
    }

    function resize() {
        if (state.active && state.data) render();
    }

    function applyLang() {
        render();
    }

    return {init, show, hide, refresh, resize, applyLang};
}
