/**
 * 日志平台同步面板（嵌在设置页「数据源」页签内，不单独开页面）。
 *
 * 目录（有哪些平台、每个平台要什么凭据、支持哪些上传方式）来自
 * public/shared/sync/catalog.js —— 后端 lib/sync 用的是同一个文件，所以这里不为
 * 任何平台手写表单：卡片由 GET /api/sync/status 的 view.providers 渲染。
 * 口令不回填（后端只回 configured=true），留空即「保持原值」。
 */

import '../../shared/sync/catalog.js';
import {getJson, postJson} from '../../shared/core/transport.mjs';
import {$, showConfirm, showToast} from '../ui.mjs';

const catalog = globalThis.DXSyncCatalog;

const GLOBAL_NUMBERS = [
    {key: 'tickSec', label: 'sync.tickSec', min: 10, max: 900},
    {key: 'batchSec', label: 'sync.batchSec', min: 10, max: 7200},
    {key: 'batchMax', label: 'sync.batchMax', min: 1, max: 5000},
    {key: 'retryMax', label: 'sync.retryMax', min: 1, max: 50},
    {key: 'backoffSec', label: 'sync.backoff', min: 5, max: 3600}
];
const GLOBAL_TEXTS = [
    {key: 'stationCallsign', label: 'sync.stationCall', ph: 'MY_CALL'},
    {key: 'operator', label: 'sync.operator', ph: 'OPERATOR'},
    {key: 'gridsquare', label: 'sync.grid', ph: 'GRIDSQUARE'},
    {key: 'rstSent', label: 'sync.rstSent', ph: '599'},
    {key: 'rstRcvd', label: 'sync.rstRcvd', ph: '599'}
];
const GLOBAL_SWITCHES = [
    {key: 'sendExchangeComment', label: 'sync.exchange'},
    {key: 'sendContestFields', label: 'sync.contestFields'}
];
const MODES = [
    {value: 'realtime', label: 'sync.modeRealtime'},
    {value: 'batch', label: 'sync.modeBatch'},
    {value: 'manual', label: 'sync.modeManual'}
];

const all = (selector, root) => Array.from((root || document).querySelectorAll(selector));

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
}

/** 一行的结构与其它设置项一致：.set-row > .set-text + .set-ctl。 */
function row(label, control, hint) {
    const wrap = el('div', 'set-row');
    const text = el('div', 'set-text');
    const lab = el('label', 'set-label');
    lab.appendChild(el('span', 'set-label-text', label));
    text.appendChild(lab);
    if (hint) text.appendChild(el('p', 'set-desc', hint));
    wrap.appendChild(text);
    const ctl = el('div', 'set-ctl');
    ctl.appendChild(control);
    wrap.appendChild(ctl);
    return wrap;
}

function numberInput(attrs) {
    const input = el('input', 'set-input');
    input.type = 'number';
    input.min = String(attrs.min);
    input.max = String(attrs.max);
    input.step = '1';
    return input;
}

function selectControl(values) {
    const select = el('select', 'set-input');
    for (const [value, label] of values) {
        const opt = el('option', null, label);
        opt.value = value;
        select.appendChild(opt);
    }
    return select;
}

function checkControl(checked) {
    const input = el('input', 'set-check');
    input.type = 'checkbox';
    input.checked = !!checked;
    return input;
}

export function createSyncPanel(ctx) {
    const t = (key, params) => ctx.t(key, params);
    let view = null;
    let busy = false;

    /* #syncHint 两种用途：平时是 sync.hint 的说明文字，操作反馈时临时换成状态消息。
       statusNote 记住当前显示的是不是反馈，语言切换与刷新据此决定要不要写回说明文字。 */
    let statusNote = false;

    function note(text, tone) {
        const hint = $('#syncHint');
        if (!hint) return;
        statusNote = !!text;
        hint.textContent = text || '';
        hint.classList.toggle('sync-bad', tone === 'bad');
    }

    function showHint() {
        const hint = $('#syncHint');
        if (!hint) return;
        statusNote = false;
        hint.textContent = t('sync.hint');
        hint.classList.remove('sync-bad');
    }

    function setText(selector, key) {
        const node = $(selector);
        if (node) node.textContent = t(key);
    }

    function badge(text, tone) {
        return el('span', 'sync-badge' + (tone ? ' ' + tone : ''), text);
    }

    /* ---------------- 全局参数 ---------------- */
    function renderGlobal() {
        const host = $('#syncGlobal');
        if (!host || !view) return;
        const g = view.global || {};
        host.innerHTML = '';
        for (const f of GLOBAL_NUMBERS) {
            const input = numberInput(f);
            input.value = String(g[f.key] == null ? '' : g[f.key]);
            input.dataset.syncGlobal = f.key;
            host.appendChild(row(t(f.label), input));
        }
        for (const f of GLOBAL_TEXTS) {
            const input = el('input', 'set-input');
            input.type = 'text';
            input.placeholder = f.ph;
            input.value = String(g[f.key] || '');
            input.dataset.syncGlobal = f.key;
            host.appendChild(row(t(f.label), input));
        }
        for (const f of GLOBAL_SWITCHES) {
            const input = checkControl(g[f.key] !== false);
            input.dataset.syncGlobal = f.key;
            host.appendChild(row(t(f.label), input));
        }
    }

    function collectGlobal() {
        const out = {};
        for (const input of all('#syncGlobal [data-sync-global]')) {
            const key = input.dataset.syncGlobal;
            if (input.type === 'checkbox') out[key] = input.checked;
            else if (input.type === 'number') out[key] = input.value === '' ? undefined : Number(input.value);
            else out[key] = input.value.trim();
        }
        return out;
    }

    /* ---------------- 平台卡片 ---------------- */
    function fieldRow(field, provider) {
        let input;
        if (field.type === 'enum') {
            input = selectControl((field.values || []).map(value => [value, value || '—']));
            input.value = String(field.value || '');
        } else {
            input = el('input', 'set-input');
            input.type = field.secret ? 'password' : (field.type === 'url' ? 'url' : 'text');
            input.autocomplete = 'off';
            if (field.secret) input.placeholder = field.configured ? t('sync.configured') : t('sync.notSet');
            else input.value = String(field.value || '');
        }
        input.dataset.field = field.key;
        input.dataset.secret = field.secret ? '1' : '';
        input.dataset.upper = field.upper ? '1' : '';
        const hint = (provider.hints || {})[field.key];
        return row(field.label, input, hint);
    }

    function commonRow(key, label, control, hint) {
        const wrap = row(label, control, hint);
        wrap.dataset.common = key;
        return wrap;
    }

    function providerCard(p) {
        const card = el('div', 'sync-card' + (p.settings.enabled ? ' on' : ''));
        card.dataset.provider = p.id;

        const head = el('div', 'sync-card-head');
        head.appendChild(el('strong', 'sync-name', p.name));
        const badges = el('span', 'sync-badges');
        const ready = (view.readiness || {})[p.id] || {};
        const blocked = !!((view.blocked || {})[p.id] || p.stats.blockedReason);
        if (blocked) badges.appendChild(badge(t('sync.blocked'), 'bad'));
        else if (ready.ready) badges.appendChild(badge(t('sync.ready'), 'ok'));
        else if (ready.reason === 'credentials') badges.appendChild(badge(t('sync.needCreds'), 'warn'));
        else badges.appendChild(badge(t('sync.disabled'), 'dim'));
        if (p.exportOnly) badges.appendChild(badge(t('sync.exportOnly'), 'warn'));
        if (p.experimental) badges.appendChild(badge(t('sync.experimental'), 'warn'));
        head.appendChild(badges);
        const enable = el('input', 'sync-enabled set-check');
        enable.type = 'checkbox';
        enable.checked = !!p.settings.enabled;
        const toggle = el('label', 'sync-switch');
        toggle.appendChild(enable);
        toggle.appendChild(el('span', null, t('sync.onLabel')));
        head.appendChild(toggle);
        if (p.doc) {
            const link = el('a', 'sync-doc', t('sync.doc'));
            link.href = p.doc;
            link.target = '_blank';
            link.rel = 'noreferrer';
            head.appendChild(link);
        }
        card.appendChild(head);

        const body = el('div', 'sync-card-body');
        const modeValues = MODES
            .filter(m => (m.value === 'realtime' ? p.caps.realtime : true))
            .filter(m => (p.exportOnly ? m.value === 'manual' : true))
            .map(m => [m.value, t(m.label)]);
        const mode = selectControl(modeValues);
        mode.value = p.settings.mode;
        if (!mode.value) mode.value = p.exportOnly ? 'manual' : 'batch';
        body.appendChild(commonRow('mode', t('sync.mode'), mode));

        const batchMax = numberInput({min: 0, max: 5000});
        batchMax.value = String(p.settings.batchMax || 0);
        body.appendChild(commonRow('batchMax', t('sync.batchMaxPer'), batchMax));

        const from = el('input', 'set-input');
        from.type = 'datetime-local';
        from.value = String(p.settings.from || '').slice(0, 16);
        body.appendChild(commonRow('from', t('sync.from'), from));

        const phase = selectControl([['', '—'], ['run', 'run'], ['mult', 'mult']]);
        phase.value = String(p.settings.phase || '');
        body.appendChild(commonRow('phase', t('sync.phase'), phase));

        const bustedRow = commonRow('skipBusted', t('sync.skipBusted'),
            checkControl(p.settings.skipBusted !== false));
        body.appendChild(bustedRow);

        const fields = el('div', 'sync-fields');
        for (const f of p.fields || []) fields.appendChild(fieldRow(f, p));
        if (p.fields && p.fields.length) body.appendChild(fields);
        card.appendChild(body);

        const s = p.stats || {};
        const stats = el('div', 'sync-stats');
        stats.appendChild(badge(t('sync.pending') + ' ' + (s.pending || 0), s.pending ? 'warn' : 'dim'));
        stats.appendChild(badge(t('sync.ok') + ' ' + (s.ok || 0), 'ok'));
        if (s.failed) stats.appendChild(badge(t('sync.failed') + ' ' + s.failed, 'bad'));
        if (s.blocked) stats.appendChild(badge(t('sync.blocked') + ' ' + s.blocked, 'bad'));
        if (s.skipped) stats.appendChild(badge(t('sync.skipped') + ' ' + s.skipped, 'dim'));
        if (s.lastFlush) stats.appendChild(badge(t('sync.lastFlush') + ' ' + s.lastFlush.slice(11, 16), 'dim'));
        card.appendChild(stats);
        if (s.blockedReason) card.appendChild(el('p', 'sync-error', s.blockedReason));
        else if (s.lastError) card.appendChild(el('p', 'sync-error', t('sync.lastError') + ': ' + s.lastError));

        const actions = el('div', 'btn-row sync-actions');
        const button = (action, label) => {
            const b = el('button', 'mini-btn');
            b.type = 'button';
            b.dataset.action = action;
            b.textContent = label;
            actions.appendChild(b);
        };
        button('save', t('sync.save'));
        if (!p.exportOnly) button('run', t('sync.run'));
        if (!p.exportOnly) button('retry', t('sync.retry'));
        button('export', t('sync.export'));
        if (p.exportOnly && s.pending) button('mark', t('sync.mark'));
        if (s.blocked) button('unblock', t('sync.unblock'));
        button('clear', t('sync.clear'));
        card.appendChild(actions);
        return card;
    }

    function renderProviders() {
        const host = $('#syncProviders');
        if (!host || !view) return;
        host.innerHTML = '';
        const wrap = el('div', 'sync-providers');
        for (const p of view.providers || []) wrap.appendChild(providerCard(p));
        host.appendChild(wrap);
    }

    /* ---------------- 交互 ---------------- */
    async function refresh() {
        if (busy) return;
        busy = true;
        try {
            const data = await getJson('/api/sync/status');
            if (!data || !data.providers) throw new Error('sync-status-failed');
            view = data;
            const box = $('#setSyncEnabled');
            if (box) box.checked = !!view.enabled;
            renderGlobal();
            renderProviders();
            if (!view.enabled) note(t('sync.offNote'), null);
            else if (!statusNote) showHint();
        } catch (e) {
            note(t('sync.loadFail'), 'bad');
        } finally {
            busy = false;
        }
    }

    function failText(error, fallback) {
        const body = error && error.body;
        if (body && body.error) return String(body.error);
        return fallback;
    }

    async function post(url, body, okText) {
        let data = null;
        let error = null;
        try {
            data = await postJson(url, body);
        } catch (e) {
            error = e;
        }
        if (error || !data || data.ok === false) {
            const message = failText(error, (data && data.error) || t('sync.saveFail'));
            note(message, 'bad');
            showToast(message);
            return null;
        }
        if (okText) showToast(okText);
        await refresh();
        return data;
    }

    function readCard(card) {
        const values = {};
        const secrets = {};
        for (const input of all('[data-field]', card)) {
            let text = String(input.value || '').trim();
            if (input.dataset.upper === '1') text = text.toUpperCase();
            if (input.dataset.secret === '1') {
                if (text) secrets[input.dataset.field] = text;
            } else {
                values[input.dataset.field] = text;
            }
        }
        const target = {enabled: !!card.querySelector('.sync-enabled').checked, values};
        for (const line of all('[data-common]', card)) {
            const node = line.querySelector('input, select');
            if (!node) continue;
            let value = node.type === 'checkbox' ? node.checked : String(node.value || '').trim();
            if (line.dataset.common === 'from' && value) {
                const stamp = Date.parse(value);
                value = Number.isFinite(stamp) ? new Date(stamp).toISOString() : '';
            }
            if (line.dataset.common === 'batchMax') value = Math.max(0, Math.min(5000, Number(value) || 0));
            target[line.dataset.common] = value;
        }
        return {target, secrets};
    }

    async function saveCard(card) {
        const id = card.dataset.provider;
        const {target, secrets} = readCard(card);
        const saved = await post('/api/sync/config', {targets: {[id]: target}}, t('sync.saved'));
        if (saved && Object.keys(secrets).length) {
            await post('/api/sync/credentials', {provider: id, values: secrets}, t('sync.credsSaved'));
        }
    }

    async function exportAdif(provider) {
        const body = {provider, scope: 'pending', limit: 20000};
        let data = null;
        let error = null;
        try {
            data = await postJson('/api/sync/export', body, {timeoutMs: 60000});
        } catch (e) {
            error = e;
        }
        if (error || !data || !data.ok || !data.text) {
            note(failText(error, (data && data.error) || t('sync.exportFail')), 'bad');
            return;
        }
        const blob = new Blob([data.text], {type: 'text/plain;charset=utf-8'});
        const a = el('a');
        a.href = URL.createObjectURL(blob);
        a.download = data.filename || 'dxcompass.adi';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        note(t('sync.exported', {n: data.count}), null);
    }

    async function markUploaded(provider) {
        const ok = await showConfirm(ctx, t('sync.confirmMark'), {danger: true});
        if (!ok) return;
        await post('/api/sync/action', {action: 'mark', provider}, t('sync.marked'));
    }

    function bindEvents() {
        const enable = $('#setSyncEnabled');
        if (enable) {
            enable.addEventListener('change', () => {
                post('/api/sync/config', {global: Object.assign({}, collectGlobal(), {enabled: enable.checked})},
                    t('sync.saved'));
            });
        }
        const saveGlobal = $('#btnSyncSaveGlobal');
        if (saveGlobal) {
            saveGlobal.addEventListener('click', () => {
                const box = $('#setSyncEnabled');
                post('/api/sync/config', {global: Object.assign({}, collectGlobal(),
                    {enabled: !!(box && box.checked)})}, t('sync.saved'));
            });
        }
        const refreshBtn = $('#btnSyncRefresh');
        if (refreshBtn) refreshBtn.addEventListener('click', () => refresh());
        const runAll = $('#btnSyncRunAll');
        if (runAll) runAll.addEventListener('click', () => post('/api/sync/action', {action: 'run', provider: 'all'},
            t('sync.ranNow')));

        const host = $('#syncProviders');
        if (!host) return;
        host.addEventListener('change', event => {
            const box = event.target.closest('.sync-enabled');
            if (!box) return;
            const card = box.closest('.sync-card');
            if (card) card.classList.toggle('on', box.checked);
        });
        host.addEventListener('click', async event => {
            const btn = event.target.closest('[data-action]');
            if (!btn) return;
            const card = btn.closest('.sync-card');
            if (!card) return;
            const id = card.dataset.provider;
            const action = btn.dataset.action;
            if (action === 'clear') {
                const name = (catalog && catalog.byId(id) ? catalog.byId(id).name : id);
                if (!await showConfirm(ctx, t('sync.confirmClear', {name}), {danger: true})) return;
            }
            btn.disabled = true;
            try {
                if (action === 'save') await saveCard(card);
                else if (action === 'export') await exportAdif(id);
                else if (action === 'mark') await markUploaded(id);
                else await post('/api/sync/action', {action, provider: id},
                    action === 'run' ? t('sync.ranNow') : t('sync.saved'));
            } finally {
                btn.disabled = false;
            }
        });
    }

    function applyLang() {
        setText('#syncTitle', 'sync.title');
        setText('#syncEnableLabel', 'sync.enable');
        setText('#btnSyncSaveGlobal', 'sync.saveGlobal');
        setText('#btnSyncRunAll', 'sync.runAll');
        setText('#btnSyncRefresh', 'sync.refresh');
        if (!statusNote) showHint();
        if (view) {
            renderGlobal();
            renderProviders();
        }
    }

    return {bind() { bindEvents(); refresh(); }, refresh, applyLang};
}
