/**
 * OP Competition 视图：复刻上游 OP Competition 页面。
 *
 * 全屏视图，生命周期与 op/devices 页一致：create*Page(ctx) 返回
 * {init, show, hide, refresh, resize?, applyLang?}。show() 启动轮询器，
 * hide() 停止。数据唯一来源是 shared/data/stats.mjs 的 getOpCompetition，
 * 页面不重算任何聚合。排序按钮切换 ?sort= 并立即重拉。
 * rate 上色阈值从 ctx.settings 读（缺失则退回内置默认），仅在此处渲染时上色。
 */
import {$, escapeHtml as esc} from '../ui.mjs';
import {getOpCompetition} from '../../shared/data/stats.mjs';
import {createPoller} from '../../shared/monitoring/poller.mjs';
import {drawMultiLine} from '../../bigscreen/wall-charts.mjs';

const SORTS = ['qsos', 'mults', 'score'];
const DEFAULTS = {rateLow1h: 30, rateHigh1h: 120, rateLow2h: 60, rateHigh2h: 240};
// 趋势线配色：只给领跑的前若干名操作员上色，循环取用，避免多序列撞色难辨。
const TREND_COLORS = ['#35d6a4', '#4cc9f0', '#ffb347', '#c792ea', '#f07178', '#7aa8ff'];
const TREND_MAX = 6;

export function createOpCompetitionPage(ctx) {
    const state = {active: false, data: null, sort: 'qsos', error: null};

    const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

    // 速率档位：< low → 低（灰/蓝），low..high → 正常，>= high → 高（亮）
    function rateClass(value, low, high) {
        if (!Number.isFinite(value) || value <= 0) return 'st-rate-off';
        if (value >= high) return 'st-rate-high';
        if (value >= low) return 'st-rate-mid';
        return 'st-rate-low';
    }

    function thresholds() {
        const s = ctx.settings || {};
        return {
            low1: num(s.rateLow1h) || DEFAULTS.rateLow1h,
            high1: num(s.rateHigh1h) || DEFAULTS.rateHigh1h,
            low2: num(s.rateLow2h) || DEFAULTS.rateLow2h,
            high2: num(s.rateHigh2h) || DEFAULTS.rateHigh2h
        };
    }

    async function load() {
        if (!state.active) return;
        try {
            const data = await getOpCompetition({sort: state.sort});
            state.data = data;
            state.error = null;
        } catch (error) {
            state.error = error && error.message ? error.message : String(error);
        }
        render();
    }

    const poller = createPoller(load, {intervalMs: 5000, immediate: false});

    function renderToolbar() {
        const bar = $('#opCompToolbar');
        if (!bar) return;
        bar.querySelectorAll('.st-sort-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.sort === state.sort);
        });
        const updated = $('#opCompUpdated');
        if (updated) {
            updated.textContent = state.data && state.data.generatedAt
                ? new Date(state.data.generatedAt).toISOString().slice(11, 19) + 'Z'
                : '--:--:--';
        }
        const title = $('#opCompTitle');
        if (title) title.textContent = ctx.t('opcomp.title');
    }

    function render() {
        const wrap = $('#opCompBody');
        if (!wrap) return;
        if (state.error) {
            wrap.innerHTML = `<div class="st-error">${ctx.t('stats.error')}: ${esc(state.error)}</div>`;
            renderToolbar();
            return;
        }
        const d = state.data;
        if (!d) {
            wrap.innerHTML = `<div class="st-empty">${esc(ctx.t('stats.loading'))}</div>`;
            renderToolbar();
            return;
        }
        const th = thresholds();
        const ops = Array.isArray(d.operators) ? d.operators : [];
        const totals = d.totals || {};

        const rows = ops.map(o => {
            const c1 = rateClass(num(o.rate1h), th.low1, th.high1);
            const c2 = rateClass(num(o.rate2h), th.low2, th.high2);
            return `<tr>
                <td class="st-rank">${num(o.rank)}</td>
                <td class="st-op">${esc(o.operator || '—')}</td>
                <td>${num(o.qsos)}</td>
                <td>${num(o.points)}</td>
                <td>${num(o.mults)}</td>
                <td class="st-busted">${num(o.busted)}</td>
                <td>${num(o.runs)}</td>
                <td>${num(o.sandp)}</td>
                <td class="${c1}">${num(o.rate1h)}</td>
                <td class="${c2}">${num(o.rate2h)}</td>
                <td class="st-score">${num(o.score)}</td>
            </tr>`;
        }).join('');

        const t1 = rateClass(num(totals.rate1h), th.low1, th.high1);
        const head = `<table class="st-table">
            <thead><tr>
                <th>#</th>
                <th>${esc(ctx.t('opcomp.operator'))}</th>
                <th>${esc(ctx.t('opcomp.qsos'))}</th>
                <th>${esc(ctx.t('opcomp.points'))}</th>
                <th>${esc(ctx.t('opcomp.mults'))}</th>
                <th>${esc(ctx.t('opcomp.busted'))}</th>
                <th>${esc(ctx.t('opcomp.runs'))}</th>
                <th>${esc(ctx.t('opcomp.sandp'))}</th>
                <th>${esc(ctx.t('opcomp.rate1h'))}</th>
                <th>${esc(ctx.t('opcomp.rate2h'))}</th>
                <th>${esc(ctx.t('opcomp.score'))}</th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="11" class="st-empty">${esc(ctx.t('opcomp.none'))}</td></tr>`}</tbody>
            <tfoot><tr class="st-totals">
                <td></td>
                <td>${esc(ctx.t('opcomp.totals'))}</td>
                <td>${num(totals.qsos)}</td>
                <td>${num(totals.points)}</td>
                <td>${num(totals.mults)}</td>
                <td class="st-busted">${num(totals.busted)}</td>
                <td>${num(totals.runs)}</td>
                <td>${num(totals.sandp)}</td>
                <td class="${t1}">${num(totals.rate1h)}</td>
                <td></td>
                <td class="st-score"></td>
            </tr></tfoot>
        </table>`;
        wrap.innerHTML = `<section class="st-charts st-charts-single">
            <div class="st-chart-card">
                <div class="st-chart-head">
                    <span>${esc(ctx.t('opcomp.trend'))}</span>
                    <span class="st-chart-window">${esc(ctx.t('bandstats.window6h'))}</span>
                </div>
                <canvas id="opTrend" class="st-chart-canvas"></canvas>
                <div class="st-legend" id="opTrendLegend"></div>
            </div>
        </section>` + head;
        drawTrend(d);
        renderToolbar();
    }

    // 速率趋势多线图：画领跑的前若干名操作员（服务端已按总 QSO 降序排好）。
    function drawTrend(d) {
        const trend = d.trend && Array.isArray(d.trend.series) ? d.trend.series : [];
        const top = trend.slice(0, TREND_MAX);
        const multi = top.map((s, i) => ({
            values: (Array.isArray(s.points) ? s.points : []).map(p => num(p && p.count)),
            color: TREND_COLORS[i % TREND_COLORS.length],
            label: s.operator || '—'
        }));
        drawMultiLine('#opTrend', multi, {lineW: 1.5});
        const legend = $('#opTrendLegend');
        if (legend) {
            legend.innerHTML = top.map((s, i) =>
                `<span class="st-legend-item"><i style="background:${TREND_COLORS[i % TREND_COLORS.length]}"></i>${esc(s.operator || '—')}</span>`
            ).join('');
        }
    }

    function bindSort() {
        const bar = $('#opCompToolbar');
        if (!bar) return;
        bar.querySelectorAll('.st-sort-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const sort = btn.dataset.sort;
                if (!SORTS.includes(sort) || sort === state.sort) return;
                state.sort = sort;
                void load();
            });
        });
    }

    function init() {
        bindSort();
    }

    async function show() {
        state.active = true;
        const view = $('#opCompView');
        if (view) view.classList.remove('hidden');
        render();
        poller.start();
        if (!poller.pending) void load();
    }

    function hide() {
        state.active = false;
        poller.stop();
        const view = $('#opCompView');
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
