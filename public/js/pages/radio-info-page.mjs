/**
 * Radio Info 视图：复刻上游 Radio Info 页面。
 *
 * 逐席位电台卡片：运行态徽标（idle/tx/split/run）、收发频率、模式、
 * 功能键标题（FunctionKeyCaption）、近一小时速率与波段计数。
 * 数据唯一来源是 stats.mjs 的 getRadioStats；徽标、模式、时间显示复用
 * ui.mjs（modeBadge/timeAgo），不另造组件。
 */
import {$, escapeHtml as esc, modeBadge, timeAgo} from '../ui.mjs';
import {getRadioStats} from '../../shared/data/stats.mjs';
import {createPoller} from '../../shared/monitoring/poller.mjs';
import {drawLine} from '../../bigscreen/wall-charts.mjs';

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const STATUS = ['idle', 'tx', 'split', 'run'];
const TREND_COLOR = '#35d6a4';

function safeId(value) {
    return String(value || 'radio').replace(/[^a-zA-Z0-9_-]/g, '');
}

function khz(mhz) {
    const value = Number(mhz);
    if (!Number.isFinite(value)) return '—';
    return (value / 1000).toFixed(value >= 100000 ? 3 : 4).replace(/\.?0+$/, '') || '0';
}

export function createRadioInfoPage(ctx) {
    const state = {active: false, data: null, error: null};

    async function load() {
        if (!state.active) return;
        try {
            state.data = await getRadioStats();
            state.error = null;
        } catch (error) {
            state.error = error && error.message ? error.message : String(error);
        }
        render();
    }

    const poller = createPoller(load, {intervalMs: 3000, immediate: false});

    function statusBadge(key) {
        const k = STATUS.includes(key) ? key : 'idle';
        return `<span class="st-status st-status-${k}">${esc(ctx.t('radiostats.status.' + k))}</span>`;
    }

    function bandChips(bands) {
        const entries = Object.entries(bands || {})
            .map(([band, count]) => [band, num(count)])
            .filter(([, count]) => count > 0)
            .sort((a, b) => b[1] - a[1]);
        if (!entries.length) return '';
        return `<div class="st-bands">${entries.map(([band, count]) =>
            `<span class="st-band-chip">${esc(band)}<b>${count}</b></span>`).join('')}</div>`;
    }

    function card(r) {
        const split = r.isSplit && r.txFreqKhz
            ? `<span class="st-tx">${esc(ctx.t('radiostats.tx'))} ${khz(r.txFreqKhz)}</span>` : '';
        const trendId = 'radtr_' + safeId(r.seat || r.radioNr);
        return `<div class="st-radio-card st-${esc(r.statusKey || 'idle')}">
            <div class="st-radio-head">
                <span class="st-seat">${esc(r.seat || ('#' + r.radioNr))}</span>
                ${statusBadge(r.statusKey)}
            </div>
            <div class="st-radio-name">${esc(r.radioName || r.stationName || '—')}</div>
            <div class="st-radio-op">${esc(r.opCall || '—')}</div>
            <div class="st-radio-freq">
                <b class="st-freq">${khz(r.freqKhz)}</b>
                ${split}
                ${modeBadge(r.mode)}
            </div>
            ${r.functionKeyCaption ? `<div class="st-fkey" title="${esc(r.functionKeyCaption)}">${esc(r.functionKeyCaption)}</div>` : ''}
            <div class="st-card-trend">
                <span class="st-card-trend-label">${esc(ctx.t('radiostats.trend'))}</span>
                <canvas id="${trendId}" class="st-canvas st-card-canvas"></canvas>
            </div>
            <div class="st-radio-foot">
                <span class="st-rate">${esc(ctx.t('radiostats.rate1h'))} <b>${num(r.rate1h)}</b></span>
                <span class="st-age">${esc(timeAgo(ctx, r.ts))}</span>
            </div>
            ${bandChips(r.bands)}
        </div>`;
    }

    function render() {
        const wrap = $('#radioInfoBody');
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
        const radios = Array.isArray(d.radios) ? d.radios : [];
        wrap.innerHTML = radios.length
            ? `<div class="st-radio-grid">${radios.map(card).join('')}</div>`
            : `<div class="st-empty">${esc(ctx.t('radiostats.none'))}</div>`;
        for (const r of radios) {
            const trend = Array.isArray(r.trend) ? r.trend.map(num) : [];
            drawLine('#radtr_' + safeId(r.seat || r.radioNr), trend, TREND_COLOR, {lineW: 1.2});
        }
        syncUpdated();
    }

    function syncUpdated() {
        const el = $('#radioInfoUpdated');
        if (el) {
            el.textContent = state.data && state.data.generatedAt
                ? new Date(state.data.generatedAt).toISOString().slice(11, 19) + 'Z'
                : '--:--:--';
        }
        const title = $('#radioInfoTitle');
        if (title) title.textContent = ctx.t('radiostats.title');
    }

    function init() {}

    async function show() {
        state.active = true;
        const view = $('#radioInfoView');
        if (view) view.classList.remove('hidden');
        render();
        poller.start();
        if (!poller.pending) void load();
    }

    function hide() {
        state.active = false;
        poller.stop();
        const view = $('#radioInfoView');
        if (view) view.classList.add('hidden');
    }

    function refresh() {
        if (state.active) void load();
    }

    function applyLang() {
        render();
    }

    return {init, show, hide, refresh, resize: () => {}, applyLang};
}
