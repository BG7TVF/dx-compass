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
    /* 记住用户手动展开过哪些平台卡片：刷新/切语言重渲染后不要把它们收回去。 */
    const openCards = new Set();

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
        let text = t('sync.hint');
        /* 需要证书的平台要单独说一句：没有 .p12 就永远传不上去。 */
        const signed = (catalog && catalog.list ? catalog.list : []).filter(p => p.signed).map(p => p.name);
        if (signed.length) text += ' ' + t('sync.hintCert', {name: signed.join(' / ')});
        hint.textContent = text;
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
    const DAY_MS = 86400000;

    /**
     * 证书摘要行。后端只回传「谁的证书、到什么时候」，私钥与原始 .p12 都不出服务器，
     * 所以这里能显示的全部内容也就是这些。
     */
    function certInfo(p) {
        const cert = p.cert || {};
        const box = el('div', 'sync-cert-info');
        if (!cert.imported) {
            box.appendChild(badge(t('sync.certNone'), 'warn'));
            return box;
        }
        box.appendChild(badge(cert.callsign || t('sync.certShort'), cert.usable ? 'ok' : 'bad'));
        if (cert.bits) box.appendChild(badge(cert.bits + ' bit', 'dim'));
        if (cert.serial) box.appendChild(badge('#' + String(cert.serial).slice(-8), 'dim'));
        const until = String(cert.notAfter || '').slice(0, 10);
        if (until) {
            const days = Math.ceil((Date.parse(cert.notAfter) - Date.now()) / DAY_MS);
            const span = Number.isFinite(days) ? ' · ' + t('sync.certDays', {n: Math.max(days, 0)}) : '';
            box.appendChild(badge(t('sync.certUntil') + ' ' + until + span,
                !Number.isFinite(days) || days > 60 ? 'dim' : 'warn'));
        }
        if (!cert.usable && cert.reason) box.appendChild(el('p', 'sync-cert-note', cert.reason));
        return box;
    }

    /**
     * 证书字段：不是文本框，而是「选文件 + 口令 + 导入」三个控件一次提交。
     * 口令只在这一次请求里出现，服务端解出 PEM 束后就丢，不回显也不常驻。
     */
    function certRow(field, provider) {
        const ctl = el('div', 'sync-cert');
        const line = el('div', 'sync-cert-ctl');
        const file = el('input', 'set-input sync-cert-file');
        file.type = 'file';
        file.accept = '.p12,.pfx,application/x-pkcs12';
        file.dataset.certFile = field.key;
        const pass = el('input', 'set-input sync-cert-pass');
        pass.type = 'password';
        pass.autocomplete = 'new-password';
        pass.placeholder = t('sync.certPassPh');
        pass.dataset.certPass = field.key;
        const btn = el('button', 'mini-btn');
        btn.type = 'button';
        btn.dataset.action = 'cert';
        btn.textContent = t('sync.certImport');
        line.appendChild(file);
        line.appendChild(pass);
        line.appendChild(btn);
        ctl.appendChild(line);
        ctl.appendChild(certInfo(provider));
        return row(field.label, ctl, (provider.hints || {})[field.key]);
    }

    function fieldRow(field, provider) {
        if (field.type === 'certificate') return certRow(field, provider);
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
        if (p.signed) {
            const c = p.cert || {};
            if (!c.imported) badges.appendChild(badge(t('sync.certNeed'), 'warn'));
            else if (c.usable) badges.appendChild(badge(t('sync.certOk'), 'ok'));
            else badges.appendChild(badge(t('sync.certBad'), 'bad'));
        }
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

        /* 卡片默认收起：六个平台一屏可见，点开才展开该平台的开关与凭据。
           已启用或被熔断的平台保持展开，免得问题被藏起来。 */
        const openInit = openCards.size ? openCards.has(p.id) : (!!p.settings.enabled || blocked);
        if (openInit) openCards.add(p.id);
        else openCards.delete(p.id);
        card.classList.toggle('folded', !openInit);
        head.setAttribute('role', 'button');
        head.tabIndex = 0;
        head.setAttribute('aria-expanded', openInit ? 'true' : 'false');
        const caret = el('span', 'sync-caret', openInit ? '\u25be' : '\u25b8');
        head.insertBefore(caret, head.firstChild);
        const toggleCard = () => {
            const folded = card.classList.toggle('folded');
            head.setAttribute('aria-expanded', folded ? 'false' : 'true');
            caret.textContent = folded ? '\u25b8' : '\u25be';
            if (folded) openCards.delete(p.id);
            else openCards.add(p.id);
        };
        head.addEventListener('click', (ev) => {
            if (ev.target.closest('a, button, input, label')) return;
            toggleCard();
        });
        head.addEventListener('keydown', (ev) => {
            if (ev.target !== head) return;
            if (ev.key !== 'Enter' && ev.key !== ' ') return;
            ev.preventDefault();
            toggleCard();
        });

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
        if (p.signed) button('tq8', t('sync.exportTq8'));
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

    async function exportAdif(provider, format) {
        const body = {provider, scope: 'pending', limit: 20000};
        if (format) body.format = format;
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
        if (data.skipped) showToast(t('sync.exportSkipped', {n: data.skipped}));
    }

    function readAsDataURL(file) {
        return new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result || ''));
            fr.onerror = () => reject(fr.error || new Error('read-failed'));
            fr.readAsDataURL(file);
        });
    }

    /**
     * 导入 LoTW 呼号证书：浏览器把 .p12 转 base64 交给后端解析，口令随请求一次性提交。
     * 后端解出 PEM 束存进 0600 的配置文件，同时按证书里的呼号回填平台设置并解除熔断。
     */
    async function importCert(card, btn) {
        const id = card.dataset.provider;
        const fileBox = card.querySelector('[data-cert-file]');
        const picked = fileBox && fileBox.files && fileBox.files[0];
        if (!picked) {
            note(t('sync.certPick'), 'bad');
            return;
        }
        if (picked.size > 256 * 1024) {
            note(t('sync.certTooBig'), 'bad');
            return;
        }
        const passBox = card.querySelector('[data-cert-pass]');
        const passphrase = passBox ? passBox.value : '';
        /* 口令只用来解这一次，绝不留在 DOM 里等下一次刷新顺手带上。 */
        if (passBox) passBox.value = '';
        let payload = null;
        try {
            payload = await readAsDataURL(picked);
        } catch (e) {
            note(t('sync.certReadFail'), 'bad');
            return;
        }
        btn.disabled = true;
        try {
            const data = await post('/api/sync/certificate',
                {provider: id, p12: payload, passphrase}, t('sync.certDone'));
            if (data && data.usable === false && data.reason) note(data.reason, 'bad');
        } finally {
            btn.disabled = false;
        }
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
                else if (action === 'tq8') await exportAdif(id, 'tq8');
                else if (action === 'cert') await importCert(card, btn);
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
        setText('#syncAdvancedTitle', 'sync.advancedTitle');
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
