import {getJson, postJson} from '../../shared/core/transport.mjs';
import {
    getSettings as getSharedSettings, saveSettingsPatch, resetSettingsDomain, settingsFromMessage
} from '../../shared/data/settings.mjs';
import {TILE_PROVIDERS} from '../../shared/map/base-map.mjs';
import {isValidMaidenhead} from '../../shared/geo/maidenhead.mjs';
import {
    DEFAULT_BAND_COLORS, SETTINGS_FIELDS, SETTINGS_SCHEMA, SETTINGS_VERSION,
    THEMES, WALL_CHECKS, WALL_LAYERS, mergeSettings, readLocalExtras, sanitizeSettings,
    validateSettingsPatch, writeLocalExtras
} from '../settings-model.mjs?v=2.4.1';
import {$, $$, showConfirm, showToast} from '../ui.mjs';
import {createSyncPanel} from './settings-sync.mjs';
import {
    channelErrorKey, checkForUpdate, getUpdateProgress, getUpdateStatus,
    startUpdateInstall, startUpdateRollback, updatePhaseKey
} from '../../shared/data/update.mjs';

/* Settings are grouped by FUNCTION, not by view. SCHEMA_GROUPS points each
 * functional group at the .set-grid container rendered into it; FIELD_FUNC
 * assigns every non-legacy, non-external schema key to exactly one group. The
 * storage `domain` is left untouched, so reset/defaults/migration still work —
 * only the presentation grouping changes. */
const SCHEMA_GROUPS = {
    appearance: '#fnAppearance',
    map: '#fnMap',
    source: '#fnSource',
    callbook: '#callbookFields',
    alerts: '#fnAlerts', voice: '#fnVoice', notify: '#fnNotify',
    contest: '#contestFields',
    wall: '#fnWall',
    prop: '#fnProp',
    retention: '#fnRetention', diag: '#fnDiag'
};

const FIELD_FUNC = {
    // 界面外观：时钟与发射（语言/主题/底图/呼号/网格为手写控件）
    timeZone: 'appearance', showSeconds: 'appearance', clockSec: 'appearance',
    // 地图渲染：标记、密度、叠加图层
    autoFitMaxZoom: 'map', terminatorShow: 'map', terminatorSec: 'map',
    heatShow: 'map', heatRadius: 'map', heatBlur: 'map', heatOpacity: 'map',
    gcShow: 'map', gcSamples: 'map', spotterSize: 'map', monitoredSize: 'map',
    historyLimit: 'map', markerMax: 'map', fadeSec: 'map', pruneSec: 'map',
    // 数据源与采集
    sourceDxwatch: 'source', sourceRbn: 'source', sourcePskr: 'source',
    freshSec: 'source', propPollSec: 'source', maxCallsigns: 'source', pskWindowMin: 'source',
    // 告警判定
    alertPopupMs: 'alerts', alertSnrMin: 'alerts', alertDistanceKmMin: 'alerts', freqDeltaKhz: 'alerts',
    alertSound: 'alerts', alertSoundVolume: 'alerts',
    opSuspiciousCheck: 'alerts', opScpCheck: 'alerts', opRunIdleMin: 'alerts',
    // 呼号查询：QRZ 复核与免费 Callbook 都只吃这一区的账号 / 开关
    opSuspiciousQrz: 'callbook', callbookS4Enabled: 'callbook',
    voiceRate: 'voice', voiceVolume: 'voice', quietFrom: 'voice', quietTo: 'voice',
    alertsEnabled: 'notify', alertMinIntervalSec: 'notify', alertDedupeMin: 'notify',
    alertPopup: 'notify', diskAlert: 'notify',
    // 比赛规则（组别/功率组别/允许模式/允许波段/多人台角色由报文派生，只读展示）
    contestStart: 'contest', contestEnd: 'contest',
    contestRulesUrl: 'contest', contestType: 'contest', contestSingleBand: 'contest',
    multMode: 'contest', bandChangeRule: 'contest', bandChangeLimit: 'contest',
    adviceEnabled: 'contest', adviceRefreshSec: 'contest', adviceMinConfidence: 'contest',
    // 大屏墙（标题/模式/图层/倒计时为手写控件）
    cycleSec: 'wall', syncSec: 'wall', wallSpotSec: 'wall', wallQsoSec: 'wall',
    wallStationSec: 'wall', topLat: 'wall', bottomLat: 'wall', opponentWindowMin: 'wall',
    opponentCompactMin: 'wall', opponentBandsMax: 'wall', concentrationMin: 'wall',
    // 传播预测
    condClosed: 'prop', condGood: 'prop', condFair: 'prop',
    mufOpacity: 'prop', nightOpacity: 'prop',
    // 系统与备份
    retentionSpotsDays: 'retention', retentionRecordingMonths: 'retention', retentionQsoDays: 'retention',
    retentionActivityDays: 'retention', retentionHistoryDays: 'retention', autoPurge: 'retention', recordsRefreshSec: 'retention',
    recordingRepeat: 'retention',
    logLevel: 'diag', diskWarnPct: 'diag', diskCheckSec: 'diag',
    rateBucketMin: 'diag', minBuckets: 'diag', qsoHistoryLimit: 'diag'
};

/* Keys with a hand-written control in index.html; generated schema fields
 * skip them to avoid duplicate inputs. */
const LEGACY_FIELD_KEYS = new Set([
    'lang', 'theme', 'tiles', 'myCall', 'grid', 'layout', 'rotationSec',
    'qsoMax', 'qsoTtl', 'qsoLines', 'qsoAutoFit', 'qsoVoiceAlert',
    'mySpotTtl', 'mySpotMax', 'mySpotPopup', 'mySpotVoice',
    'wallTitle', 'wallLayers', 'wallMode', 'wallTimerOn', 'wallTimerStart', 'wallTimerEnd',
    'multPerBand',
    'ttl', 'bandColors'
]);

/* Keys whose only control lives outside this page: the propagation toolbar
 * owns projection/layer and a click on the propagation map owns the DX
 * target. Rendering them here as well duplicated a live entry point.
 * opConfirmedCalls is the OP view's 「无误」 list: maintained by the suspect
 * card, wiped by the full reset, so it has no business in the form. */
const EXTERNAL_CONTROL_KEYS = new Set(
    ['propProj', 'propLayer', 'propDxLat', 'propDxLon', 'opConfirmedCalls']);

/* Short descriptions come from the dictionary (settings.field.<key>.desc,
 * see docs/i18n-glossary-and-gap-audit.md); the schema keeps English as a
 * fallback for callers that do not go through i18n. */
/* Hand-written controls mapped to their schema key, so the same description
 * and unit logic applies to legacy markup and generated rows. */
const LEGACY_ROW_KEYS = {
    setLang: 'lang', setTheme: 'theme', setTiles: 'tiles', setMyCall: 'myCall', setGrid: 'grid',
    setQsoMax: 'qsoMax', setQsoTtl: 'qsoTtl', setQsoAutoFit: 'qsoAutoFit',
    setQsoLines: 'qsoLines', setQsoVoice: 'qsoVoiceAlert',
    setMySpotTtl: 'mySpotTtl', setMySpotMax: 'mySpotMax', setMySpotPopup: 'mySpotPopup',
    setMySpotVoice: 'mySpotVoice', setWallTitle: 'wallTitle', setWallMode: 'wallMode',
    setWallTimerOn: 'wallTimerOn', setWallTimerStart: 'wallTimerStart', setWallTimerEnd: 'wallTimerEnd',
    ttlCw: 'ttl', ttlSsb: 'ttl', ttlDigi: 'ttl',
    setWallWeather: 'wallLayers',
    setWallQso: 'wallLayers', setWallMySpot: 'wallLayers', setWallDxSpot: 'wallLayers'
};
/* Controls whose tooltip lives outside the schema (settings.desc.<name>). */
const CUSTOM_DESC_KEYS = {
    setQrzUser: 'qrzUser', setQrzPass: 'qrzPass',
    setHamqthUser: 'hamqthUser', setHamqthPass: 'hamqthPass',
    setWallWeather: 'wallWeather',
    setWallQso: 'wallQso', setWallMySpot: 'wallMySpot', setWallDxSpot: 'wallDxSpot'
};
/* Rows whose control carries no id of its own (multi-input groups). */
const LEGACY_LABEL_KEYS = {bandTitle: 'bandColors', ttlTitle: 'ttl'};
/* Units that are not written in the label parenthetical. */
const UNIT_BY_KEY = {propDxLat: '°', propDxLon: '°'};

/* 服务端随设置一起下发的派生画像（见 lib/qsos/derive）：这些键已从 schema 中移除，
 * sanitizeSettings 会把它们连同未知键一起丢弃，所以净化后要单独回填，
 * 否则 QSO 面板与 OP 页读不到报文判定的组别/模式/波段。 */
const DERIVED_PROFILE_KEYS = ['contestProfile', 'category', 'powerClass',
    'contestModes', 'msRole'];

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
}

export function createSettingsPage(ctx) {
    let pushTimer = null, pendingPush = null, pendingPatch = null, applyingRemote = false;
    let syncedSettings = null;

    const cloneSettings = value => SETTINGS_SCHEMA.clone(value);

    /* 日志平台同步面板：不进 uiSettings（11 语 schema 铁律），自己的
     * /api/sync/* + var/sync.json，卡片由 catalog 驱动。 */
    const sync = createSyncPanel(ctx);
    /* 呼号查询区的登录状态渲染挂在 applyLang 上：语言切换后状态文字要跟着换。 */
    let renderCallbookState = () => {};

    function applyTheme(name) {
        ctx.settings.theme = THEMES.includes(name) ? name : 'dark';
        document.body.dataset.theme = ctx.settings.theme;
    }

    function renderThemeOptions() {
        const select = $('#setTheme');
        if (!select) return;
        select.innerHTML = THEMES.map(theme => {
            const key = `theme${theme.charAt(0).toUpperCase()}${theme.slice(1)}`;
            return `<option value="${theme}">${ctx.t(key)}</option>`;
        }).join('');
        select.value = ctx.settings.theme;
    }

    /** Keys whose current value differs from the last server-acknowledged snapshot. */
    function diffAgainstSynced() {
        const patch = {};
        for (const field of SETTINGS_FIELDS) {
            if (field.storage !== 'shared') continue;
            const value = ctx.settings[field.key];
            if (value === undefined) continue;
            const before = syncedSettings ? syncedSettings[field.key] : undefined;
            if (JSON.stringify(before) !== JSON.stringify(value)) patch[field.key] = value;
        }
        return patch;
    }

    async function pushNow() {
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = null;
        if (applyingRemote) return null;
        /* 未登录时只写 localStorage；登录后由 auth.onLogin 的 flush 补推。 */
        if (ctx.auth && !ctx.auth.isAuthenticated()) return null;
        if (pendingPush) return pendingPush;
        const patch = pendingPatch;
        pendingPatch = null;
        if (!patch || !Object.keys(patch).length) return null;
        pendingPush = saveSettingsPatch(patch)
            .then(response => {
                syncedSettings = mergeSettings(syncedSettings || {}, patch);
                return response;
            })
            .catch(async () => {
                pendingPatch = mergeSettings(patch, pendingPatch || {});
                // Older backends have no /api/settings/patch: fall back to the
                // legacy full write, which their service accepts unchanged.
                try {
                    const response = await saveSharedSettings(ctx.settings);
                    syncedSettings = cloneSettings(ctx.settings);
                    pendingPatch = null;
                    return response;
                } catch {
                    return null;
                }
            })
            .finally(() => { pendingPush = null; });
        return pendingPush;
    }

    /** Explicit full diff push; pages that mutate ctx.settings directly call this. */
    async function flushAll() {
        pendingPatch = mergeSettings(pendingPatch || {}, diffAgainstSynced());
        return pushNow();
    }

    const CLOCK_SETTING_KEYS = new Set(['timeZone', 'hour12', 'showSeconds', 'clockSec']);
    const MAP_SETTING_KEYS = new Set([
        'autoFitMaxZoom', 'terminatorShow', 'terminatorSec',
        'heatShow', 'heatRadius', 'heatBlur', 'heatOpacity', 'gcShow', 'gcSamples',
        'spotterSize', 'monitoredSize', 'historyLimit', 'markerMax'
    ]);
    const QSO_SETTING_KEYS = new Set([
        'autoFitMaxZoom', 'terminatorShow', 'terminatorSec', 'gcSamples'
    ]);
    const PROP_SETTING_KEYS = new Set([
        'propProj', 'propLayer', 'propDxLat', 'propDxLon',
        'mufOpacity', 'nightOpacity', 'propPollSec'
    ]);
    const LIVE_SETTING_KEYS = new Set([
        ...CLOCK_SETTING_KEYS, ...MAP_SETTING_KEYS, ...QSO_SETTING_KEYS, ...PROP_SETTING_KEYS
    ]);

    const t = (key, params) => ctx.t(key, params);

    /** Push only the affected display groups into the live pages. */
    function applyLiveSettings(keys = LIVE_SETTING_KEYS) {
        const changed = [...keys];
        if (changed.some(key => CLOCK_SETTING_KEYS.has(key))) ctx.refreshClock?.();
        if (changed.some(key => MAP_SETTING_KEYS.has(key))) ctx.spot?.applyMapSettings?.();
        if (changed.some(key => QSO_SETTING_KEYS.has(key))) ctx.qso?.applyDisplaySettings?.();
        if (changed.some(key => PROP_SETTING_KEYS.has(key))) ctx.prop?.applySettings?.();
    }

    function save(patch) {
        localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
        if (applyingRemote) return;
        const changed = patch && typeof patch === 'object' ? Object.keys(patch) : [...LIVE_SETTING_KEYS];
        applyLiveSettings(changed);
        const delta = patch && typeof patch === 'object' ? patch : diffAgainstSynced();
        if (!Object.keys(delta).length) return;
        pendingPatch = mergeSettings(pendingPatch || {}, delta);
        if (ctx.auth && !ctx.auth.isAuthenticated()) return;
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(() => { void pushNow(); }, 600);
    }

    async function pull() {
        try {
            const shared = await getSharedSettings();
            if (shared && Object.keys(shared).length) {
                const layout = ctx.settings.layout;
                Object.assign(ctx.settings, sanitizeSettings(shared, {languages: ctx.i18n.languages}));
                ctx.settings.layout = layout;
                applyDerived(shared);
                localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
                syncedSettings = cloneSettings(ctx.settings);
            } else if (!ctx.auth || ctx.auth.isAuthenticated()) await flushAll();
        } catch {
            // The local cache is the offline fallback.
        }
        ctx.i18n.setLanguage(ctx.settings.lang);
    }

    function setTileProvider(key) {
        if (!TILE_PROVIDERS[key] || ctx.settings.tiles === key) return;
        ctx.settings.tiles = key;
        save({tiles: key});
        ctx.spot.setTileProvider(key);
        ctx.qso.setTileProvider(key);
    }

    function buildBandColorInputs() {
        const wrap = $('#bandColors');
        wrap.innerHTML = '';
        Object.keys(DEFAULT_BAND_COLORS).forEach(band => {
            const item = document.createElement('div');
            item.className = 'bc-item';
            const input = document.createElement('input');
            input.type = 'color';
            input.value = ctx.settings.bandColors[band];
            input.title = band;
            input.addEventListener('input', () => {
                ctx.settings.bandColors[band] = input.value;
                save({bandColors: {...ctx.settings.bandColors}});
                ctx.spot.applyBandColors();
            });
            const label = document.createElement('span');
            label.textContent = band;
            item.append(input, label);
            wrap.appendChild(item);
        });
    }

    // ------------------------------------------------- schema-driven fields
    function fieldControl(field) {
        const id = `gen_${field.key}`;
        const disabled = field.readonly ? ' disabled' : '';
        const common = `id="${id}" data-key="${escapeHtml(field.key)}"${disabled}`;
        switch (field.type) {
            case 'bool':
                return `<input type="checkbox" class="set-check" ${common}>`;
            case 'enum':
                return `<select class="set-input" ${common}>` +
                    (field.values || []).map(value =>
                        `<option value="${escapeHtml(value)}">${escapeHtml(ctx.t(`settings.field.${field.key}.option.${value}`))}</option>`).join('') +
                    '</select>';
            case 'int':
            case 'number':
                return `<input type="number" class="set-input" ${common} ` +
                    `min="${field.min ?? ''}" max="${field.max ?? ''}" step="${field.type === 'int' ? 1 : 0.01}">`;
            case 'color':
                return `<input type="color" ${common}>`;
            case 'datetime':
                return `<input type="datetime-local" class="set-input" ${common}>`;
            case 'time':
                return `<input type="time" class="set-input" ${common}>`;
            case 'string':
                return `<input type="text" class="set-input" ${common} maxlength="${field.maxLen || ''}">`;
            default:
                return '';
        }
    }

    function fieldHtml(field) {
        const control = fieldControl(field);
        if (!control) return '';
        const flags = [];
        if (!field.wired) flags.push(`<span class="set-flag preview">${ctx.t('settings.flag.preview')}</span>`);
        if (field.readonly) flags.push(`<span class="set-flag readonly">${ctx.t('settings.flag.readonly')}</span>`);
        if (field.restart) flags.push(`<span class="set-flag restart">${ctx.t('settings.flag.restart')}</span>`);
        const label = ctx.t(`settings.field.${field.key}.label`);
        const desc = descFor(field.key);
        const search = `${field.key} ${field.label} ${field.zh} ${label} ${desc}`.toLowerCase();
        return `<div class="set-row" data-search="${escapeHtml(search)}">` +
            `<div class="set-text"><label class="set-label" for="gen_${escapeHtml(field.key)}">` +
            `<span class="set-label-text">${escapeHtml(label)}</span>` +
            (flags.length ? `<span class="set-flags">${flags.join('')}</span>` : '') +
            `</label><p class="set-desc">${escapeHtml(desc || '')}</p></div>` +
            `<div class="set-ctl">${control}</div></div>`;
    }

    /** Split a trailing unit parenthetical from a localized label. */
    function splitUnit(text) {
        const match = String(text || '').match(/^(.*?)\s*[（(]([^）)]+)[）)]\s*$/);
        if (!match) return null;
        const unit = match[2].split(/[,，]/)[0].trim();
        if (!/^[A-Za-z%°秒分钟天月小时毫秒千赫公里]+$/.test(unit)) return null;
        return {label: match[1].trim(), unit};
    }

    function rowKey(row) {
        const keyed = row.querySelector('[data-key]');
        if (keyed) return keyed.dataset.key;
        const label = row.querySelector('label[id]');
        if (label && LEGACY_LABEL_KEYS[label.id]) return LEGACY_LABEL_KEYS[label.id];
        for (const control of row.querySelectorAll('input[id], select[id]')) {
            if (LEGACY_ROW_KEYS[control.id]) return LEGACY_ROW_KEYS[control.id];
            if (control.id.startsWith('set')) {
                return control.id.charAt(3).toLowerCase() + control.id.slice(4);
            }
        }
        return null;
    }

    function descFor(key) {
        if (!key) return '';
        if (SETTINGS_SCHEMA.FIELD_MAP[key]) return ctx.t(`settings.field.${key}.desc`);
        return '';
    }

    /* Rows that share one schema key across several controls keep their own
     * labels (mode names, wall layer names) instead of the field label. */
    const MULTI_LABEL_KEYS = new Set(['ttl', 'wallLayers']);

    /** Give every hand-written row the same text/description/unit anatomy as
     * the generated rows without touching the controls themselves. */
    function decorateRows() {
        $$('.set-row, .form-row').forEach(row => {
            let text = row.querySelector(':scope > .set-text');
            let label = text
                ? text.querySelector(':scope > label')
                : row.querySelector(':scope > label');
            if (!text && label) {
                text = document.createElement('div');
                text.className = 'set-text';
                row.insertBefore(text, label);
                text.appendChild(label);
            }
            if (!text) return;
            const key = rowKey(row);
            const controlId = row.querySelector('input[id], select[id]')?.id;
            if (key && label && !MULTI_LABEL_KEYS.has(key) && SETTINGS_SCHEMA.FIELD_MAP[key]) {
                const target = label.querySelector('.set-label-text') || label;
                target.textContent = ctx.t(`settings.field.${key}.label`);
            }
            const customDescKey = controlId && CUSTOM_DESC_KEYS[controlId];
            const rawLabel = label
                ? (label.querySelector('.set-label-text')?.textContent || label.textContent || '')
                : '';
            const desc = customDescKey
                ? ctx.t(`settings.desc.${customDescKey}`)
                : descFor(key);
            let descEl = text.querySelector('.set-desc');
            if (desc) {
                if (!descEl) {
                    descEl = document.createElement('p');
                    descEl.className = 'set-desc';
                    text.appendChild(descEl);
                }
                descEl.textContent = desc;
            } else if (descEl) {
                descEl.remove();
            }
            row.dataset.search = `${key || ''} ${rawLabel} ${desc}`.toLowerCase();

            const numbers = row.querySelectorAll('input[type="number"]');
            let unitEl = row.querySelector('.set-unit');
            if (numbers.length === 1 && label) {
                const target = label.querySelector('.set-label-text') || label;
                const parsed = splitUnit(target.textContent) ||
                    (UNIT_BY_KEY[key] ? {label: target.textContent.trim(), unit: UNIT_BY_KEY[key]} : null);
                if (parsed) {
                    target.textContent = parsed.label;
                    if (!unitEl) {
                        unitEl = document.createElement('span');
                        unitEl.className = 'set-unit';
                        numbers[0].after(unitEl);
                    }
                    unitEl.textContent = parsed.unit;
                } else if (unitEl) {
                    unitEl.remove();
                }
            }
        });
    }

    function renderSchemaFields() {
        for (const [group, selector] of Object.entries(SCHEMA_GROUPS)) {
            const wrap = $(selector);
            if (!wrap) continue;
            wrap.innerHTML = SETTINGS_FIELDS
                .filter(field => FIELD_FUNC[field.key] === group &&
                    !LEGACY_FIELD_KEYS.has(field.key) && !EXTERNAL_CONTROL_KEYS.has(field.key))
                .map(fieldHtml).join('');
        }
        bindGeneratedFields();
        syncGeneratedFields();
        decorateRows();
        renderDerivedContest();
    }

    /** 把服务端回包里的派生画像搬回 ctx.settings（净化步骤会丢掉它们）。 */
    function applyDerived(raw) {
        for (const key of DERIVED_PROFILE_KEYS) {
            if (raw && raw[key] !== undefined) ctx.settings[key] = raw[key];
            else delete ctx.settings[key];
        }
    }

    /* 竞赛组别 / 功率组别 / 允许模式 / 允许波段 / 多人台角色不再是设置项：
     * 后端 lib/qsos/derive 依据 N1MM 报文（含 <class> 声明）判定后随设置一起下发，
     * 这里只读展示结论。发射功率不在其列：可通研判的 50W 是邻台与远方台的标称假设。 */
    function renderDerivedContest() {
        const box = $('#derivedContestHint');
        if (!box) return;
        const profile = ctx.settings.contestProfile || {};
        const role = profile.msRole && profile.msRole !== 'none' ? profile.msRole : '--';
        const items = [
            [ctx.t('settings.field.category.label'), profile.category],
            [ctx.t('settings.field.powerClass.label'), profile.powerClass],
            [ctx.t('settings.field.contestModes.label'), profile.contestModes],
            [ctx.t('settings.field.contestBands.label'), profile.contestBands],
            [ctx.t('settings.field.msRole.label'), role]
        ];
        const summary = items
            .map(([label, value]) => `${label}: ${value || '--'}`)
            .join('  ·  ');
        box.innerHTML = `${escapeHtml(ctx.t('settings.contest.derived'))}<br>${escapeHtml(summary)}`;
    }

    function syncField(input, field) {
        const value = ctx.settings[field.key];
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else input.value = value === undefined || value === null ? '' : value;
    }

    function syncGeneratedFields() {
        $$('[data-key]').forEach(input => {
            const field = SETTINGS_SCHEMA.FIELD_MAP[input.dataset.key];
            if (field) syncField(input, field);
        });
    }

    function bindGeneratedFields() {
        $$('[data-key]').forEach(input => {
            const field = SETTINGS_SCHEMA.FIELD_MAP[input.dataset.key];
            if (!field) return;
            input.addEventListener('change', () => {
                const raw = field.type === 'bool' ? input.checked
                    : field.type === 'int' ? parseInt(input.value, 10)
                        : field.type === 'number' ? parseFloat(input.value)
                            : input.value;
                const result = SETTINGS_SCHEMA.validateValue(field, raw);
                if (!result.ok) {
                    syncField(input, field);
                    showToast(ctx.t('saveFail'));
                    return;
                }
                ctx.settings[field.key] = result.value;
                syncField(input, field);
                save({[field.key]: result.value});
            });
        });
    }

    // ------------------------------------------------- search / profiles
    function filterSettings(term) {
        const query = String(term || '').trim().toLowerCase();
        const panes = $$('.cfg-pane');
        let total = 0;
        panes.forEach(pane => {
            let visible = 0;
            pane.querySelectorAll('.set-row, .form-row').forEach(node => {
                if (!query) {
                    node.classList.remove('search-hidden');
                    return;
                }
                const haystack = node.dataset.search || node.textContent || '';
                const match = haystack.toLowerCase().includes(query);
                node.classList.toggle('search-hidden', !match);
                if (match) visible++;
            });
            // Keep matching sections open and hide sections whose rows all miss.
            pane.querySelectorAll('.form-section').forEach(section => {
                const rows = section.querySelectorAll('.set-row, .form-row');
                if (!query) {
                    section.classList.remove('search-hidden');
                    return;
                }
                if (!rows.length) return;
                if ([...rows].some(row => !row.classList.contains('search-hidden'))) {
                    section.classList.remove('search-hidden', 'collapsed');
                    const title = section.querySelector('.section-title');
                    if (title) title.setAttribute('aria-expanded', 'true');
                } else {
                    section.classList.add('search-hidden');
                }
            });
            pane.dataset.matches = String(visible);
            total += visible;
        });
        const hint = $('#cfgSearchHint');
        if (hint) hint.textContent = query ? String(total) : '';
        if (!query) {
            const active = $('.cfg-pane.active');
            if (active) active.dataset.matches = '';
            return;
        }
        const active = $('.cfg-pane.active');
        if (active && active.dataset.matches === '0') {
            const target = panes.find(pane => Number(pane.dataset.matches) > 0);
            const name = target && target.id.replace(/^pane/, '').toLowerCase();
            const tab = name && $(`.cfg-tab[data-pane="${name}"]`);
            if (tab) tab.click();
        }
    }

    const PROFILE_KEY = 'dxcompass-profiles';
    const PROFILE_SKIP = new Set(['lang', 'theme']);

    function readProfiles() {
        try {
            const parsed = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }

    function writeProfiles(profiles) {
        localStorage.setItem(PROFILE_KEY, JSON.stringify(profiles));
    }

    function renderProfiles(selected) {
        const select = $('#profileSelect');
        if (!select) return;
        const names = Object.keys(readProfiles()).sort();
        select.innerHTML = names.length
            ? names.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')
            : '<option value="">—</option>';
        if (selected && names.includes(selected)) select.value = selected;
    }

    function saveProfile() {
        const existing = $('#profileSelect').value;
        const answer = window.prompt(ctx.t('settings.profile.name'), existing || '');
        const name = String(answer || '').trim().slice(0, 24);
        if (!name) return;
        const shared = {};
        for (const field of SETTINGS_FIELDS) {
            if (field.storage !== 'shared' || !field.exportable) continue;
            if (PROFILE_SKIP.has(field.key)) continue;
            if (ctx.settings[field.key] === undefined) continue;
            shared[field.key] = cloneSettings(ctx.settings[field.key]);
        }
        const profiles = readProfiles();
        profiles[name] = {settings: shared, savedAt: new Date().toISOString()};
        writeProfiles(profiles);
        renderProfiles(name);
        showToast(ctx.t('settings.profile.saved'));
    }

    async function loadProfile() {
        const name = $('#profileSelect').value;
        const profile = name && readProfiles()[name];
        if (!profile) return;
        const result = validateSettingsPatch(profile.settings, {languages: ctx.i18n.languages});
        if (!Object.keys(result.values).length) {
            showToast(ctx.t('settings.profile.empty'));
            return;
        }
        const before = cloneSettings(ctx.settings);
        applySettingsObject(mergeSettings(ctx.settings, result.values), {authoritative: false});
        localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
        syncedSettings = before;
        const response = await flushAll();
        if (!response) {
            applySettingsObject(before, {authoritative: true});
            localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
            showToast(ctx.t('saveFail'));
            return;
        }
        showToast(ctx.t('settings.profile.applied', {name}));
    }

    async function deleteProfile() {
        const name = $('#profileSelect').value;
        if (!name) return;
        const confirmed = await showConfirm(ctx,
            ctx.t('settings.profile.deleteConfirm', {name}), {
                title: ctx.t('settings.profile.deleteTitle'), okText: ctx.t('danger'), danger: true
            });
        if (!confirmed) return;
        const profiles = readProfiles();
        delete profiles[name];
        writeProfiles(profiles);
        renderProfiles();
        showToast(ctx.t('settings.profile.deleted'));
    }

    // ----------------------------------------------------------- backup I/O
    function exportSettings() {
        const extras = readLocalExtras();
        const shared = {};
        for (const field of SETTINGS_FIELDS) {
            if (field.storage !== 'shared' || !field.exportable) continue;
            if (ctx.settings[field.key] === undefined) continue;
            shared[field.key] = cloneSettings(ctx.settings[field.key]);
        }
        const payload = {
            app: 'dx-compass',
            schemaVersion: SETTINGS_VERSION,
            exportedAt: new Date().toISOString(),
            settings: shared,
            local: {rotationSec: extras.rotationSec}
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], {type: 'application/json'});
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `dxcompass-settings-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function importSettings(file) {
        let parsed;
        try {
            parsed = JSON.parse(await file.text());
        } catch {
            showToast(ctx.t('settings.import.invalidJson'));
            return {ok: false, error: 'parse'};
        }
        const source = parsed && typeof parsed === 'object'
            ? (parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : parsed)
            : null;
        if (!source) {
            showToast(ctx.t('settings.import.missingSettings'));
            return {ok: false, error: 'shape'};
        }
        const incoming = cloneSettings(source);
        delete incoming._rev;
        delete incoming.cfgV;
        const result = validateSettingsPatch(incoming, {languages: ctx.i18n.languages});
        const appliedKeys = Object.keys(result.values);
        if (!appliedKeys.length) {
            showToast(ctx.t('settings.import.nothing'));
            return {ok: false, error: 'empty', rejected: result.rejected};
        }

        const before = cloneSettings(ctx.settings);
        const beforeExtras = readLocalExtras();
        applySettingsObject(mergeSettings(ctx.settings, result.values), {authoritative: false});

        const nextExtras = {...beforeExtras};
        const rotation = parsed && parsed.local ? parsed.local.rotationSec : undefined;
        if (rotation !== undefined) {
            const checked = SETTINGS_SCHEMA.validateValue(SETTINGS_SCHEMA.FIELD_MAP.rotationSec, rotation);
            if (checked.ok) nextExtras.rotationSec = checked.value;
        }
        writeLocalExtras(nextExtras);
        if (nextExtras.rotationSec !== beforeExtras.rotationSec) {
            ctx.spot.setRotationInterval(nextExtras.rotationSec);
        }
        localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));

        syncedSettings = before;
        const response = await flushAll();
        if (!response) {
            applySettingsObject(before, {authoritative: true});
            writeLocalExtras(beforeExtras);
            if (beforeExtras.rotationSec !== readLocalExtras().rotationSec) {
                ctx.spot.setRotationInterval(beforeExtras.rotationSec);
            }
            localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
            showToast(ctx.t('saveFail'));
            return {ok: false, error: 'save', rejected: result.rejected};
        }

        showToast(result.rejected.length
            ? ctx.t('settings.import.partial', {
                applied: appliedKeys.length - result.rejected.length,
                skipped: result.rejected.length
            })
            : ctx.t('settings.import.ok'));
        return {ok: true, applied: appliedKeys.length, rejected: result.rejected};
    }

    // --------------------------------------------------------- ADIF import
    /* 日志软件（N1MM 等）连不上时用导出文件补 QSO。上限与服务端 lib/adif 一致：
     * 先在这里按字节比一次，超限直接提示，不必把大文件读进内存再被服务端拒绝。 */
    const ADIF_MAX_BYTES = 5 * 1024 * 1024;

    /* N1MM 在中文 Windows 上按 GBK 写 ADIF（APP_N1MM_NETBIOSNAME 会带中文）。
     * File.text() 只按 UTF-8 解，会解出替换字符并让 :len 与实际字符数错位，
     * 所以先严格试 UTF-8，失败再退到 GB18030。 */
    async function readAdifText(file) {
        const buffer = await file.arrayBuffer();
        try {
            return new TextDecoder('utf-8', {fatal: true}).decode(buffer);
        } catch {
            try {
                return new TextDecoder('gb18030').decode(buffer);
            } catch {
                return new TextDecoder('utf-8').decode(buffer);
            }
        }
    }

    function adifSummaryText(summary) {
        const invalid = Number(summary.invalid) || 0;
        let text = ctx.t('settings.adif.result', {
            imported: Number(summary.imported) || 0,
            duplicates: Number(summary.duplicates) || 0,
            invalid
        });
        const reasons = summary.reasons || {};
        const parts = Object.keys(reasons)
            .filter(key => Number(reasons[key]) > 0)
            .map(key => `${ctx.t(`settings.adif.reason.${key}`)} ×${Number(reasons[key])}`);
        if (invalid > 0 && parts.length) {
            text += ' ' + ctx.t('settings.adif.reasons', {reasons: parts.join(' · ')});
        }
        return text;
    }

    function adifErrorText(payload, error) {
        const data = payload || {};
        if (data.error === 'file-too-large') {
            return ctx.t('settings.adif.tooLarge', {
                limit: Math.round((Number(data.limit) || ADIF_MAX_BYTES) / (1024 * 1024))
            });
        }
        if (data.error === 'empty-file' || data.error === 'no-records') {
            return ctx.t('settings.adif.empty');
        }
        const reason = data.error || (error && (error.status ? `HTTP ${error.status}` : error.message)) || 'unknown';
        return ctx.t('settings.adif.failed', {reason});
    }

    async function importAdif(file) {
        const line = $('#adifResult');
        if (!line) return;
        if (file.size > ADIF_MAX_BYTES) {
            line.textContent = adifErrorText({error: 'file-too-large', limit: ADIF_MAX_BYTES});
            return;
        }
        line.textContent = ctx.t('settings.adif.busy');
        let text;
        try {
            text = await readAdifText(file);
        } catch {
            line.textContent = adifErrorText({error: 'read-failed'});
            return;
        }
        try {
            const summary = await postJson('/api/adif/import',
                {filename: file.name, text}, {timeoutMs: 120000});
            if (!summary || summary.ok === false) {
                line.textContent = adifErrorText(summary);
                return;
            }
            if (!Number(summary.total)) {
                line.textContent = ctx.t('settings.adif.empty');
                return;
            }
            line.textContent = adifSummaryText(summary);
            showToast(line.textContent);
            ctx.qso?.renderLastQso?.();
            ctx.qso?.renderQsoPanel?.();
        } catch (error) {
            line.textContent = adifErrorText(error && error.body, error);
        }
    }

    function applyLocalDomainDefaults(domain) {
        if (domain === 'ui') {
            ctx.settings.layout = SETTINGS_SCHEMA.FIELD_MAP.layout.default;
            ctx.spot.setLayout(ctx.settings.layout, true);
        }
        if (domain === 'map') {
            ctx.spot.setRotationInterval(SETTINGS_SCHEMA.FIELD_MAP.rotationSec.default);
        }
    }

    async function resetDomainSettings(domain) {
        const label = ctx.t(`settings.domain.${domain}.title`);
        const confirmed = await showConfirm(ctx,
            ctx.t('settings.reset.groupConfirm', {group: label}), {
                title: ctx.t('settings.reset.groupTitle'), okText: ctx.t('danger'), danger: true
            });
        if (!confirmed) return false;
        try {
            const response = await resetSettingsDomain(domain);
            const settings = response && response.settings;
            if (!settings) throw new Error('empty settings');
            applySettingsObject(settings, {authoritative: true});
            applyLocalDomainDefaults(domain);
            localStorage.setItem('dxcompass-settings', JSON.stringify(ctx.settings));
            showToast(ctx.t('saved'));
            return true;
        } catch {
            showToast(ctx.t('resetFail'));
            return false;
        }
    }

    // ------------------------------------------------------- update installing
    /* 检查与安装都在这里完成。检查只是比对已发布版本；安装由后端用 systemd-run 起一个
     * transient unit 去跑仓库自带的 scripts/apply-update.sh —— 那个脚本最后会重启本服务，
     * 所以 updater 不能是本服务的子进程，页面也就必然要经历一次「断线—重连」。
     * 前端能传给后端的只有 confirm：分支、回滚 commit、shell 文本一概不接受输入。 */
    const UPDATE_CHANNEL_NAMES = {npm: 'npm', gitee: 'Gitee', github: 'GitHub'};
    const UPDATE_POLL_MS = 3000;
    /* 观察上限要比后端 systemd-run 的 TimeoutStartSec 松一点，否则页面先放弃。 */
    const UPDATE_WATCH_MS = 50 * 60 * 1000;
    /* 成功之后弹窗与绿框自己收场前给的停留时间：太短看不见「完成」，太长就成了
     * 一直挂着的绿框——用户会以为还有事没做完，甚至以为装坏了。 */
    const UPDATE_DONE_DWELL_MS = 6 * 1000;
    /* 阶段顺序必须和 scripts/apply-update.sh 写的 phase 文件一致；restart 是页面侧补的
     * 一步——服务重启后旧进程读不到新 phase，只能靠版本号收敛。 */
    const UPDATE_STEPS = ['prepare', 'backup', 'fetch', 'reset', 'install', 'verify', 'restart'];
    let updateState = {busy: false, busyInstall: false, current: null, result: null, install: null};
    let updateDetail = null;      // POST /api/update/progress 的细节（有会话时才拿得到）
    let updateSettle = null;      // 成功后自动收起绿框的定时器
    let updatePoll = null;        // 轮询句柄
    let updateWatchKind = null;   // 'update' | 'rollback'
    let updateTarget = null;      // 本次目标版本号，重启后靠它判定成败
    /* 进度弹窗：override 用于「真阶段还没出现」的三种过渡态，
     * lastPhase 记住最后跑到的阶段，失败时才能指出卡在哪一步。 */
    let updateModalOpen = false;
    let updateModalKind = 'update';
    let updateModalOverride = null;   // queued | blocked | failed
    let updateModalMessage = null;
    let updateModalLastPhase = null;
    let updateModalPct = 0;
    let updateOffline = false;    // 公开状态都拿不到 => 服务正在重启
    let updateDeadline = 0;
    let updateDetailDenied = false;

    function updateBadgeSpec(relation) {
        if (relation === 'update') return ['new', 'settings.update.badge.update'];
        if (relation === 'current') return ['ok', 'settings.update.badge.current'];
        if (relation === 'ahead') return ['warn', 'settings.update.badge.ahead'];
        return ['bad', 'settings.update.badge.unavailable'];
    }

    function updateAgeText(ms) {
        const minutes = Math.max(0, Math.round((Number(ms) || 0) / 60000));
        if (minutes < 1) return ctx.t('settings.update.age.now');
        if (minutes < 120) return ctx.t('settings.update.age.min', {n: minutes});
        return ctx.t('settings.update.age.hour', {n: Math.round(minutes / 60)});
    }

    function updateChannelsHtml(channels) {
        if (!Array.isArray(channels)) return '';
        return channels.map(item => {
            const label = UPDATE_CHANNEL_NAMES[item.source] || String(item.source || '?');
            const detail = item.ok
                ? String(item.version || '')
                : ctx.t('settings.update.err.' + channelErrorKey(item.error), {code: item.error});
            const cls = item.ok ? 'ok' : (item.skipped ? 'skip' : 'bad');
            return `<span class="update-channel ${cls}">${escapeHtml(label)} · ${escapeHtml(detail)}</span>`;
        }).join('');
    }

    function updateJobRunning() {
        return Boolean((updateState.install && updateState.install.running)
            || (updateDetail && updateDetail.status === 'running'));
    }

    function updateElapsedText() {
        const install = updateState.install || {};
        const started = Number((updateDetail && updateDetail.job && updateDetail.job.startedAt)
            || install.startedAt) || 0;
        if (!started) return '';
        const secs = Math.max(0, Math.round((Date.now() - started) / 1000));
        const label = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
        return ctx.t('settings.update.elapsed', {time: label});
    }

    /** 当前该显示哪个阶段；null 表示没有进行中的任务，进度区整块隐藏。 */
    function updateCurrentPhase() {
        const install = updateState.install || {};
        if (updateWatchKind && updateOffline) return 'restart';
        if (updateDetail) {
            if (updateDetail.status === 'success') return 'done';
            if (updateDetail.status === 'failed') return 'failed';
            // 半截任务：phase 文件不再更新了。知道跑到哪儿就报哪儿，否则按失败展示。
            if (updateDetail.status === 'stale') return updateDetail.phase ? updatePhaseKey(updateDetail.phase) : 'failed';
            if (updateDetail.status === 'running') return updatePhaseKey(updateDetail.phase);
        }
        if (install.running) return updatePhaseKey(install.phase);
        return null;
    }

    function updateProgressHintText(phase) {
        if (updateWatchKind && updateOffline) return ctx.t('settings.update.hint.restart');
        if (updateDetail && updateDetail.status === 'stale') {
            return ctx.t('settings.update.err.' + (updateDetail.message || 'no-progress'));
        }
        if (updateDetail && updateDetail.status === 'failed') {
            return ctx.t('settings.update.hint.failed-install', {
                message: String(updateDetail.message || '—')
            });
        }
        if (phase === 'done') {
            return ctx.t('settings.update.hint.done', {
                version: (updateState.current && updateState.current.version) || updateTarget || '—'
            });
        }
        // 拿不到细节（无会话或进度接口出错）时只报公开状态里的阶段，别许诺日志。
        return ctx.t(updateDetail ? 'settings.update.hint.running' : 'settings.update.hint.running-blind',
            {phase: ctx.t('settings.update.phase.' + phase)});
    }

    /* ---- 进度弹窗：升级会把服务重启掉，面板里的进度区又常在滚动区外，
     * 所以点击之后立刻弹窗，进度条 + 步骤 + 日志都在视野中心。 ---- */

    /** 阶段 → 百分比。分母多留一格，最后一段刻意不到 100%，避免进度条先到顶干等。 */
    function updatePhasePercent(phase) {
        if (phase === 'done') return 100;
        const index = UPDATE_STEPS.indexOf(phase);
        return index < 0 ? 0 : Math.round(((index + 1) / (UPDATE_STEPS.length + 1)) * 100);
    }

    function updateStepsHtml(activeIndex, failed) {
        return UPDATE_STEPS.map((step, index) => {
            let state = 'pending';
            if (index < activeIndex) state = 'done';
            else if (index === activeIndex) state = failed ? 'failed' : 'active';
            return '<li class="' + state + '">'
                + escapeHtml(ctx.t('settings.update.phase.' + step)) + '</li>';
        }).join('');
    }

    function showUpdateModal(kind, override, message) {
        updateModalKind = kind === 'rollback' ? 'rollback' : 'update';
        updateModalOverride = override || 'queued';
        updateModalMessage = message || null;
        updateModalLastPhase = null;
        updateModalPct = 0;
        updateModalOpen = true;
        const overlay = $('#updateModal');
        if (overlay) overlay.classList.remove('hidden');
        renderUpdate();
    }

    function closeUpdateModal() {
        const wasOpen = updateModalOpen;
        updateModalOpen = false;
        updateModalOverride = null;
        updateModalMessage = null;
        /* 弹窗一收就得把终态一起清掉：updateDetail 留着 status:'success'，面板上那圈绿框
         * 和「完成」日志会永远挂着，看着像还有事没做完。任务真在跑时不清，回来接着显示进度。 */
        let cleared = false;
        if (!updateJobRunning()) {
            updateDetail = null;
            clearUpdateSettle();
            cleared = true;
        }
        const overlay = $('#updateModal');
        if (overlay) overlay.classList.add('hidden');
        // 弹窗本来就没开（用户中途手动收起来过）时也要重画，否则绿框留在面板上。
        if (wasOpen || cleared) renderUpdate();
    }

    function clearUpdateSettle() {
        if (updateSettle !== null) { clearTimeout(updateSettle); updateSettle = null; }
    }

    /* updaterAvailable 只是最终结论，必须把「到底是哪一项没过」说出来。以前一律喊
     * 「缺 scripts/apply-update.sh」，可现场最常见的原因其实是服务进程里探测不到
     * systemd（degraded 主机、单元 PATH 不含 /usr/bin），脚本其实好端端在那。 */
    function updateUnavailableText() {
        const reasons = (updateState.install || {}).updaterReasons;
        if (!Array.isArray(reasons) || !reasons.length) {
            return ctx.t('settings.update.install.unavailable');
        }
        return reasons.map(reason => ctx.t('settings.update.unavailable.' + reason))
            .filter(Boolean).join(' · ');
    }

    /** 任务没能跑起来：把原因落到弹窗里，免得只剩一条转瞬即逝的 toast。 */
    function failUpdateModal(message) {
        updateModalOpen = true;
        const overlay = $('#updateModal');
        if (overlay) overlay.classList.remove('hidden');
        updateModalOverride = 'failed';
        updateModalMessage = message;
        renderUpdate();
    }

    function renderUpdateModal(phase) {
        if (!updateModalOpen) return;
        const overlay = $('#updateModal');
        if (!overlay) return;
        const box = overlay.querySelector('.update-modal');
        const failed = phase === 'failed' || updateModalOverride === 'failed';
        const done = phase === 'done';
        if (box) {
            box.classList.toggle('bad', failed);
            box.classList.toggle('ok', done);
        }
        setText('#updateModalTitle', ctx.t(updateModalKind === 'rollback'
            ? 'settings.update.modal.title.rollback' : 'settings.update.modal.title'));
        // 跑着的时候这个按钮只是「收起来」，后台仍在轮询；跑完或没在跑才是「关闭」。
        setText('#updateModalClose', ctx.t(updateJobRunning()
            ? 'settings.update.modal.hide' : 'settings.update.modal.close'));
        const percent = failed ? Math.max(updateModalPct, 12) : updatePhasePercent(phase);
        if (!failed) updateModalPct = Math.max(updateModalPct, percent);
        const bar = $('#updateModalBar');
        const fill = $('#updateModalFill');
        if (fill) fill.style.width = updateModalPct + '%';
        if (bar) bar.setAttribute('aria-valuenow', String(updateModalPct));
        const located = (phase === 'failed' || updateModalOverride === 'failed')
            ? (updateModalLastPhase || UPDATE_STEPS[0]) : (phase || updateModalOverride);
        const stepIndex = done ? UPDATE_STEPS.length : UPDATE_STEPS.indexOf(located);
        const steps = $('#updateModalSteps');
        if (steps) steps.innerHTML = updateStepsHtml(stepIndex, failed);
        const shown = phase || updateModalOverride || 'queued';
        setText('#updateModalPhase', ctx.t(
            ['done', 'failed'].includes(shown) || UPDATE_STEPS.includes(shown)
                ? 'settings.update.phase.' + shown
                : 'settings.update.modal.phase.' + shown));
        setText('#updateModalElapsed', updateElapsedText());
        const lines = updateDetail && Array.isArray(updateDetail.log) ? updateDetail.log : [];
        const command = String((updateState.result && updateState.result.update
            && updateState.result.update.command) || '');
        const showCommand = updateModalOverride === 'blocked' && Boolean(command);
        if (failed && updateModalMessage) {
            setText('#updateModalHint', ctx.t('settings.update.modal.hint.failed',
                {message: updateModalMessage}));
        } else if (updateModalOverride === 'blocked') {
            setText('#updateModalHint', updateUnavailableText());
        } else if (updateModalOverride && !phase) {
            setText('#updateModalHint', ctx.t('settings.update.modal.hint.' + updateModalOverride));
        } else if (phase) {
            setText('#updateModalHint', updateProgressHintText(phase));
        } else {
            setText('#updateModalHint', '');
        }
        const log = $('#updateModalLog');
        const logTitle = $('#updateModalLogTitle');
        if (logTitle) {
            logTitle.textContent = ctx.t(showCommand
                ? 'settings.update.modal.command' : 'settings.update.modal.details');
            logTitle.classList.toggle('hidden', !(lines.length || showCommand));
        }
        if (log) {
            log.classList.toggle('hidden', !(lines.length || showCommand));
            log.textContent = lines.length ? lines.join('\n') : (showCommand ? command : '');
            log.scrollTop = log.scrollHeight;
        }
    }

    function renderUpdateProgress() {
        const wrap = $('#updateProgress');
        const phase = updateCurrentPhase();
        if (phase && UPDATE_STEPS.includes(phase)) updateModalLastPhase = phase;
        if (phase) updateModalOverride = null;
        // 后端还在跑而弹窗没开（重开面板接上任务、或加载完就有任务）：自动补上。
        if (updateJobRunning() && !updateModalOpen
            && (updateWatchKind || (updateState.install && updateState.install.running))) {
            updateModalKind = updateWatchKind
                || (updateState.install && updateState.install.kind) || 'update';
            updateModalOverride = null;
            updateModalMessage = null;
            updateModalOpen = true;
            const overlay = $('#updateModal');
            if (overlay) overlay.classList.remove('hidden');
        }
        if (wrap) wrap.classList.toggle('hidden', !phase);
        if (!phase) {
            renderUpdateModal(null);
            return;
        }
        const bad = phase === 'failed' || Boolean(updateDetail
            && (updateDetail.status === 'stale' || updateDetail.status === 'failed'));
        if (wrap) {
            wrap.classList.toggle('bad', bad);
            wrap.classList.toggle('ok', phase === 'done');
        }
        setText('#updatePhase', ctx.t('settings.update.phase.' + phase));
        setText('#updateElapsed', updateElapsedText());
        const hint = $('#updateProgressHint');
        if (hint) hint.textContent = updateProgressHintText(phase);
        const log = $('#updateLog');
        const lines = updateDetail && Array.isArray(updateDetail.log) ? updateDetail.log : [];
        if (log) {
            log.textContent = lines.join('\n');
            log.classList.toggle('hidden', !lines.length);
            log.scrollTop = log.scrollHeight;
        }
        renderUpdateModal(phase);
    }

    function renderUpdate() {
        const current = updateState.current || (updateState.result && updateState.result.current) || {};
        const result = updateState.result;
        const latest = (result && result.latest) || {};
        const install = updateState.install || {};
        const [badgeClass, badgeKey] = updateBadgeSpec(result ? result.relation : null);
        const running = updateJobRunning();

        const button = $('#btnCheckUpdate');
        if (button) button.disabled = updateState.busy || running;
        setText('#btnCheckUpdate', ctx.t(updateState.busy ? 'settings.update.checking' : 'settings.update.check'));
        setText('#updateCurrent', current.version ? 'v' + current.version : ctx.t('settings.update.unknown'));

        const badge = $('#updateBadge');
        if (badge) {
            badge.textContent = result ? ctx.t(badgeKey) : '';
            badge.className = 'update-badge ' + badgeClass + (result && !updateState.busy ? '' : ' hidden');
        }

        const hint = $('#updateHint');
        if (hint) {
            if (updateState.busy) hint.textContent = ctx.t('settings.update.hint.busy');
            else if (running) hint.textContent = ctx.t('settings.update.hint.busy-job');
            else if (!result) hint.textContent = '';
            else if (result.error === 'request-failed') hint.textContent = ctx.t('settings.update.hint.failed');
            else {
                hint.textContent = ctx.t('settings.update.hint.' + result.relation, {
                    installed: current.version || '—',
                    latest: latest.version || '—',
                    source: UPDATE_CHANNEL_NAMES[latest.source] || String(latest.source || '—')
                }) + (result.cached ? ' ' + ctx.t('settings.update.hint.last', {ago: updateAgeText(result.cacheAgeMs)}) : '');
            }
        }

        const channels = $('#updateChannels');
        const channelsHtml = result ? updateChannelsHtml(result.channels) : '';
        if (channels) {
            channels.innerHTML = channelsHtml;
            channels.classList.toggle('hidden', !channelsHtml);
        }

        const command = result && result.hasUpdate && result.update ? String(result.update.command || '') : '';
        const cmdRow = $('#updateCmdRow');
        if (cmdRow) cmdRow.classList.toggle('hidden', !command);
        setText('#updateCmd', command);
        const copy = $('#btnCopyUpdateCmd');
        if (copy) copy.classList.toggle('hidden', !command);
        const notes = $('#lnkRelease');
        if (notes) {
            const url = result && latest.url ? String(latest.url) : '';
            notes.href = /^https?:\/\//.test(url) ? url : '#';
            notes.classList.toggle('hidden', !url);
        }

        // 安装按钮只在「确实有新版本」时出现。老现场缺 updater 脚本时按钮保持可点，
        // 但点下去是弹窗说明「缺什么、该跑哪条命令」——禁用+悬停提示在现场等于没反应。
        const installBtn = $('#btnInstallUpdate');
        const hasUpdate = Boolean(result && result.hasUpdate);
        const noUpdater = hasUpdate && install.updaterAvailable === false;
        if (installBtn) {
            installBtn.classList.toggle('hidden', !hasUpdate || running);
            installBtn.classList.toggle('unavailable', noUpdater);
            installBtn.disabled = updateState.busyInstall || updateState.busy;
            installBtn.title = noUpdater ? ctx.t('settings.update.install.unavailable') : '';
            setText('#btnInstallUpdate', ctx.t(updateState.busyInstall
                ? 'settings.update.installing' : 'settings.update.install'));
        }
        const rollbackBtn = $('#btnRollbackUpdate');
        if (rollbackBtn) {
            rollbackBtn.classList.toggle('hidden', !install.canRollback || running);
            rollbackBtn.disabled = updateState.busyInstall;
            setText('#btnRollbackUpdate', ctx.t('settings.update.rollback'));
            const target = install.rollbackTo && install.rollbackTo.version;
            rollbackBtn.title = target
                ? ctx.t('settings.update.rollback.to', {version: target, commit: String(install.rollbackTo.commit).slice(0, 8)})
                : '';
        }
        if (hint && noUpdater) {
            hint.textContent = (hint.textContent ? hint.textContent + ' ' : '')
                + updateUnavailableText();
        }
        // 弹窗被收起（或跑完后回到面板）时的重开入口：有阶段可看、且弹窗没开着才显示。
        const progressBtn = $('#btnUpdateProgress');
        if (progressBtn) {
            progressBtn.classList.toggle('hidden',
                updateModalOpen || !(updateCurrentPhase() || updateJobRunning()));
            setText('#btnUpdateProgress', ctx.t('settings.update.modal.reopen'));
        }
        renderUpdateProgress();
    }

    async function loadUpdateStatus() {
        if (updateState.busy) return;
        try {
            const data = await getUpdateStatus();
            const last = data && data.lastCheck;
            updateState = {
                ...updateState,
                busy: false,
                current: data && data.current,
                install: data && data.install || null,
                result: last && !last.expired ? last : null
            };
        } catch {
            updateState = {...updateState, busy: false, current: null, install: null, result: null};
        }
        // 面板重新打开时如果后端还在装，直接接上轮询，别让人以为页面卡住了。
        // 已经有观察在跑就不要重开：那会清掉本轮的目标版本号，成败判定就失真了。
        if (updatePoll === null) {
            if (updateState.install && updateState.install.running) {
                startUpdateWatch(updateState.install.kind || 'update', null);
            }
        }
        renderUpdate();
    }

    async function checkUpdateNow() {
        if (updateState.busy || updateJobRunning()) return;
        updateState = {...updateState, busy: true};
        renderUpdate();
        try {
            const result = await checkForUpdate({force: true});
            updateState = {...updateState, busy: false, current: result.current, result};
            if (!result.ok) showToast(ctx.t('settings.update.toast.fail'));
        } catch (error) {
            updateState = {
                ...updateState,
                busy: false,
                current: updateState.current,
                result: {relation: 'unknown', hasUpdate: false, channels: [], error: 'request-failed'}
            };
            // 401 时 transport 已经弹登录层了，别再叠一条「检查失败」。
            if (!error || error.status !== 401) showToast(ctx.t('settings.update.toast.fail'));
        }
        renderUpdate();
    }

    function stopUpdatePoll() {
        if (updatePoll !== null) {
            clearInterval(updatePoll);
            updatePoll = null;
        }
    }

    function startUpdateWatch(kind, target) {
        // 同一任务只允许一个观察器：重复启动会把目标版本号清空，成败判定就不可信了。
        if (updatePoll !== null && updateWatchKind === (kind === 'rollback' ? 'rollback' : 'update')) return;
        updateWatchKind = kind === 'rollback' ? 'rollback' : 'update';
        updateTarget = target || null;
        updateDetail = null;
        updateDetailDenied = false;
        updateOffline = false;
        // 上一轮成功后的自动收尾还排着的话必须掐掉，否则它会把这一轮刚出现的进度面板关掉。
        clearUpdateSettle();
        updateDeadline = Date.now() + UPDATE_WATCH_MS;
        if (updatePoll === null) {
            void pollUpdateProgress();
            updatePoll = setInterval(() => { void pollUpdateProgress(); }, UPDATE_POLL_MS);
        }
        renderUpdate();
    }

    /** 有会话才去取阶段日志；取不到就退回公开状态，不影响成败判定。 */
    async function refreshUpdateDetail() {
        if (updateDetailDenied || (ctx.auth && !ctx.auth.isAuthenticated())) return;
        try {
            const data = await getUpdateProgress();
            updateDetail = data && data.ok ? data : null;
        } catch (error) {
            // 服务重启后 sessions 是内存态，全部会话失效；401 只弹一次登录，别反复叠加。
            if (error && error.status === 401) updateDetailDenied = true;
            updateDetail = null;
        }
    }

    async function pollUpdateProgress() {
        if (Date.now() > updateDeadline) {
            updateDetail = {status: 'stale', message: 'no-progress', phase: null, log: []};
            updateWatchKind = null;
            stopUpdatePoll();
            renderUpdate();
            showToast(ctx.t('settings.update.toast.stale'));
            return;
        }
        let data = null;
        try {
            data = await getUpdateStatus({timeoutMs: 6000});
        } catch {
            data = null;
        }
        if (!data) {
            // 公开只读接口都连不上 => 服务被 install.sh 重启了，这是预期内的中断。
            updateOffline = true;
            renderUpdate();
            return;
        }
        updateOffline = false;
        updateState = {...updateState, current: data.current, install: data.install || null};
        if (updateState.install && updateState.install.running) {
            await refreshUpdateDetail();
            renderUpdate();
            return;
        }
        finishUpdateWatch();
    }

    /** 收尾：任务不再运行，用公开状态里的版本号判定这次更新是否落地。 */
    function finishUpdateWatch() {
        const kind = updateWatchKind;
        const target = updateTarget;
        updateWatchKind = null;
        stopUpdatePoll();
        const installed = (updateState.current && updateState.current.version) || '';
        const ok = !target || installed === target;
        updateDetail = {status: ok ? 'success' : 'failed', phase: ok ? 'done' : 'failed',
            message: ok ? null : String(installed || '—'), log: (updateDetail && updateDetail.log) || []};
        if (ok) {
            // 上一轮的「有新版本」结论已经过期，清掉免得 badge 继续催你去装同一个版本。
            updateState = {...updateState, current: {version: installed}, result: null};
            showToast(ctx.t('settings.update.toast.done',
                {version: installed || '—', kind: ctx.t('settings.update.kind.' + kind)}));
            /* 成功的终态是「一次性」的：停留几秒让人看清「完成」，然后自己收场。
             * 不清的话 updateDetail 一直是 status:'success'，updateCurrentPhase() 就永远
             * 返回 'done'，绿框和完成日志会一直挂着。失败态不收，留着给人看卡在哪一步。 */
            clearUpdateSettle();
            updateSettle = setTimeout(() => {
                updateSettle = null;
                closeUpdateModal();
            }, UPDATE_DONE_DWELL_MS);
        } else {
            updateState = {...updateState, current: {version: installed}};
            showToast(ctx.t('settings.update.toast.fail-install',
                {installed: installed || '—', target: target || '—'}));
        }
        renderUpdate();
    }

    async function installUpdate() {
        if (updateState.busyInstall || updateJobRunning()) return;
        const current = (updateState.current && updateState.current.version) || '—';
        const result = updateState.result || {};
        const latest = result.latest || {};
        const install = updateState.install || {};
        // 老现场缺 updater 脚本：按钮照样能点，点下去弹窗说清缺什么、该跑哪条命令。
        if (result.hasUpdate && install.updaterAvailable === false) {
            showUpdateModal('update', 'blocked', null);
            return;
        }
        const confirmed = await showConfirm(ctx, ctx.t('settings.update.install.confirm', {
            from: current, to: latest.version || '—'
        }), {
            title: ctx.t('settings.update.install.title'),
            okText: ctx.t('settings.update.install.ok'), danger: true
        });
        if (!confirmed) return;
        const gate = ctx.auth ? ctx.auth.requireAuth() : Promise.resolve(true);
        const authorised = await gate;
        if (!authorised) return;
        updateState = {...updateState, busyInstall: true};
        // 确认完就弹窗：请求在途、服务稍后重启，这段没有可见反馈就等于「点了没反应」。
        showUpdateModal('update', 'queued', null);
        try {
            const response = await startUpdateInstall({confirm: true});
            if (response && response.ok && response.started) {
                startUpdateWatch('update', latest.version || null);
                showToast(ctx.t('settings.update.toast.started'));
                return;
            }
            const code = (response && response.error) || 'launch-failed';
            const message = ctx.t('settings.update.err.' + code);
            showToast(message);
            failUpdateModal(message);
        } catch (error) {
            const message = error && error.status === 401
                ? ctx.t('settings.update.err.unauthorised') : ctx.t('settings.update.toast.start-fail');
            showToast(message);
            failUpdateModal(message);
        } finally {
            // 启动成功就交给轮询刷新；失败才回到检查结论的渲染。
            updateState = {...updateState, busyInstall: false};
            if (updatePoll === null) void loadUpdateStatus();
            else renderUpdate();
        }
    }

    async function rollbackUpdate() {
        if (updateState.busyInstall || updateJobRunning()) return;
        const rollbackTo = (updateState.install && updateState.install.rollbackTo) || {};
        const confirmed = await showConfirm(ctx, ctx.t('settings.update.rollback.confirm', {
            from: (updateState.current && updateState.current.version) || '—',
            to: rollbackTo.version || '—',
            commit: String(rollbackTo.commit || '—').slice(0, 8)
        }), {
            title: ctx.t('settings.update.rollback.title'),
            okText: ctx.t('settings.update.rollback.ok'), danger: true
        });
        if (!confirmed) return;
        const gate = ctx.auth ? ctx.auth.requireAuth() : Promise.resolve(true);
        if (!await gate) return;
        updateState = {...updateState, busyInstall: true};
        showUpdateModal('rollback', 'queued', null);
        try {
            const response = await startUpdateRollback({confirm: true});
            if (response && response.ok && response.started) {
                startUpdateWatch('rollback', rollbackTo.version || null);
                showToast(ctx.t('settings.update.toast.started'));
                return;
            }
            const code = (response && response.error) || 'launch-failed';
            const message = ctx.t('settings.update.err.' + code);
            showToast(message);
            failUpdateModal(message);
        } catch (error) {
            const message = error && error.status === 401
                ? ctx.t('settings.update.err.unauthorised') : ctx.t('settings.update.toast.start-fail');
            showToast(message);
            failUpdateModal(message);
        } finally {
            updateState = {...updateState, busyInstall: false};
            if (updatePoll === null) void loadUpdateStatus();
            else renderUpdate();
        }
    }

    async function copyUpdateCommand() {
        const command = ($('#updateCmd').textContent || '').trim();
        if (!command) return;
        let copied = false;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(command);
                copied = true;
            }
        } catch {
            copied = false;
        }
        if (!copied) {
            // 局域网多数是 http 访问，没有 clipboard API，退回临时 textarea。
            const area = document.createElement('textarea');
            area.value = command;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.top = '-1000px';
            document.body.appendChild(area);
            area.select();
            try {
                copied = document.execCommand('copy');
            } catch {
                copied = false;
            }
            area.remove();
        }
        showToast(ctx.t(copied ? 'settings.update.copied' : 'settings.update.copyFail'));
    }

    // -------------------------------------------------------------- language
    function setText(selector, text) {
        const element = $(selector);
        if (element) element.textContent = text;
    }

    function applyLang() {
        const t = ctx.t;
        ctx.i18n.setLanguage(ctx.settings.lang);
        document.documentElement.lang = ctx.settings.lang;
        /* Keep the map dashboard LTR (Leaflet is not mirrored) but render the
         * settings pane right-to-left for Arabic. */
        document.documentElement.dir = 'ltr';
        const configPanel = $('#configPanel');
        if (configPanel) configPanel.dir = ctx.settings.lang === 'ar' ? 'rtl' : 'ltr';
        document.body.classList.toggle('lang-ar', ctx.settings.lang === 'ar');
        document.title = `DX-Compass · ${t('subtitle')}`;
        document.querySelectorAll('[data-i18n]').forEach(element => {
            element.textContent = t(element.dataset.i18n);
        });
        const texts = {
            '#btnConfig': 'settings', '#recordsPanel .panel-title': 'records',
            '#btnRefreshRecords': 'refresh', '#btnExportCsv': 'exportCsv', '#btnClearDb': 'clearDb',
            '#btnRecSched': 'schedule', '#btnRecSchedSet': 'set', '#btnRecSchedClear': 'clear',
            '.rec-tz': 'recTz', '.rec-tab[data-view="all"]': 'tabAll', '.rec-tab[data-view="rec"]': 'tabRec',
            '.rec-tab[data-view="hist"]': 'tabHist', '#bbLoad': 'records.hist.load',
            '#configPanel .panel-title': 'settings', '#cfgSectionTitle': 'cfgSection',
            '#langLabel': 'langLabel', '#themeLabel': 'theme', '#tilesLabel': 'mapTiles',
            '#myCallLabel': 'myCall', '#mySpotSectionTitle': 'mySpotSection',
            '#mySpotTtlLabel': 'mySpotTtl', '#mySpotMaxLabel': 'mySpotMax',
            '#mySpotPopupLabel': 'mySpotPopup', '#mySpotVoiceLabel': 'mySpotVoice',
            '#ttlTitle': 'ttlTitle', '#bandTitle': 'bandTitle', '#gridLabel': 'myGrid',
            '#qrzUserLabel': 'qrzUser', '#qrzPassLabel': 'qrzPass',
            '#hamqthUserLabel': 'hamqthUser', '#hamqthPassLabel': 'hamqthPass',
            '#spotSectionTitle': 'setSpot',
            '#qsoSectionTitle': 'setQso', '#qsoAutoFitLabel': 'qsoAutoFit',
            '#qsoLinesLabel': 'qsoLines', '#qsoDoubleLabel': 'qsoMaxMarkers',
            '#qsoTtlLabel': 'settings.field.qsoTtl.label', '#tabWall': 'setWall',
            '#wallSectionTitle': 'setWall', '#wallTitleLabel': 'wallTitle', '#wallLayer1Label': 'wallLayer1',
            '#wallLayer2Label': 'wallLayer2', '#wallWeatherLabel': 'wallWeather',
            '#wallWeatherLabel': 'wallWeather', '#wallQsoLabel': 'wallQso', '#wallMySpotLabel': 'wallMySpot',
            '#wallDxSpotLabel': 'wallDxSpot', '#wallModeLabel': 'wallMode', '#wallModeAll': 'wallModeAll',
            '#wallModeCycle': 'wallModeCycle', '#wallTimerLabel': 'wallTimer',
            '#qsoVoiceLabel': 'qsoVoice',
            '#resetAllLabel': 'resetAll', '#btnResetAll': 'resetAll', '#qtLFreq': 'lblFreq',
            '#qtLCall': 'lblCall', '#qtLRst': 'lblRst', '#qtLExch': 'lblExch', '#qtLBand': 'lblBand',
            '#qtLMode': 'lblMode', '#qtLAge': 'lblAge', '#btnSpotView': 'spotView',
            '#btnQsoView': 'qsoView', '#btnPropView': 'propView', '#btnOpView': 'op.title',
            '#btnDevView': 'dev.title',
            '#btnOpComp': 'opcomp.title', '#btnBandStats': 'bandstats.title', '#btnRadioInfo': 'radiostats.title',
            '#propProjLabel': 'propProjection',
            '#propLayerLabel': 'propLayer', '#qsoPanelTitle': 'stPanel', '#qLastTitle': 'stLastQso',
            '#qRateTitle': 'qsoRate', '#qMinTitle': 'qsoPerMin',
            '#qBandTitle': 'qsoByBand', '#qLQsos': 'stQsos', '#qLMults': 'stMults',
            '#qLPoints': 'stPoints', '#qLScore': 'stScore', '#btnSaveCfg': 'saveSettings'
        };
        Object.entries(texts).forEach(([selector, key]) => {
            const element = $(selector);
            if (element) element.textContent = t(key);
        });
        $('#btnConfig').title = t('nav.settings');
        $('#btnMenu').title = t('menu');
        const tooltips = {
            '#btnSpotView': 'nav.spotGrid', '#btnQsoView': 'nav.qsoMap',
            '#btnPropView': 'nav.propMap',
            '#btnOpView': 'op.title',
            '#btnDevView': 'dev.title',
            '#btnOpComp': 'opcomp.title', '#btnBandStats': 'bandstats.title', '#btnRadioInfo': 'radiostats.title',
            '#connDot': 'nav.conn',
            '#rotateGroup': 'nav.rotateHint', '#btnClearDb': 'nav.clearDbHint',
            '#saClose': 'nav.close'
        };
        Object.entries(tooltips).forEach(([selector, key]) => {
            const element = $(selector);
            if (element) element.title = t(key);
        });
        setText('#qRateFrom', t('nav.rateFrom'));
        setText('#qRateNow', t('now'));
        $('#wallTimerStartLabel').textContent = `${t('wallTimerStart')} (UTC)`;
        $('#wallTimerEndLabel').textContent = `${t('wallTimerEnd')} (UTC)`;
        $('#cfgHint').innerHTML = t('cfgHint');
        $('#btnRotateNext').title = t('nextPage');
        $('#rotSec').title = t('rotSecTitle');
        const search = document.querySelector('#cfgSearch');
        if (search) search.placeholder = t('settings.action.search');

        setText('#tabAppearance', t('settings.tab.appearance'));
        setText('#tabMap', t('settings.tab.map'));
        setText('#tabSource', t('settings.tab.source'));
        setText('#tabAlerts', t('settings.tab.alerts'));
        setText('#tabSystem', t('settings.tab.system'));
        setText('#tabProp', t('settings.tab.prop'));
        setText('#tabContest', t('settings.tab.contest'));
        setText('#basicSectionTitle', t('settings.section.basic'));
        setText('#identityTitle', t('settings.section.identity'));
        setText('#clockTitle', t('settings.section.clock'));
        setText('#sourcesTitle', t('settings.section.sources'));
        setText('#qrzSectionTitle', t('settings.section.credentials'));
        setText('#callbookHint', t('settings.credentials.hint'));
        setText('#btnQrzSave', t('settings.credentials.save'));
        setText('#btnHamqthSave', t('settings.credentials.save'));
        setText('#btnQrzClear', t('settings.credentials.clear'));
        setText('#btnHamqthClear', t('settings.credentials.clear'));
        renderCallbookState();
        setText('#alertsTitle', t('settings.section.alerts'));
        setText('#voiceTitle', t('settings.section.voice'));
        setText('#notifyTitle', t('settings.section.notify'));
        setText('#spotAdvancedTitle', t('settings.section.display'));
        setText('#wallAdvancedTitle', t('settings.section.advanced'));
        setText('#retentionTitle', t('settings.section.retention'));
        setText('#diagTitle', t('settings.section.diagnostics'));
        setText('#propTitle', t('settings.section.prop'));
        setText('#contestWindowTitle', t('settings.section.contestWindow'));
        setText('#contestResetLabel', t('settings.reset.contest'));
        setText('#backupTitle', t('settings.section.backup'));
        setText('#updateTitle', t('settings.section.update'));
        setText('#updateInstalledLabel', t('settings.update.installed'));
        setText('#lnkRelease', t('settings.update.notes'));
        setText('#btnCopyUpdateCmd', t('settings.update.copy'));
        setText('#updatePhaseLabel', t('settings.update.stage'));
        setText('#updateModalLogTitle', t('settings.update.modal.details'));
        renderUpdate();
        setText('#backupHint', t('settings.hint.backup'));
        setText('#btnExportSettings', t('settings.action.export'));
        setText('#btnImportSettings', t('settings.action.import'));
        setText('#dataHint', t('settings.hint.data'));
        setText('#adifSectionTitle', t('settings.adif.title'));
        setText('#adifHint', t('settings.adif.desc'));
        setText('#btnImportAdif', t('settings.adif.choose'));
        setText('#propSettingsHint', t('settings.hint.prop'));
        setText('#spotResetLabel', t('settings.reset.spot'));
        setText('#qsoResetLabel', t('settings.reset.qso'));
        setText('#wallResetLabel', t('settings.reset.wall'));
        setText('#dataResetLabel', t('settings.reset.data'));
        setText('#propResetLabel', t('settings.reset.prop'));
        setText('#globalResetLabel', t('settings.reset.global'));
        $$('[data-reset-domain]').forEach(button => {
            button.textContent = t('settings.action.resetGroup');
        });
        $$('.cfg-call').forEach((input, index) => {
            input.placeholder = t('nav.slot', {n: index + 1});
        });

        renderThemeOptions();
        renderSchemaFields();
        ctx.spot.applyLang();
        ctx.qso.renderLastQso();
        ctx.qso.renderQsoPanel();
        ctx.records.applyLang();
        ctx.prop.applyLang();
        ctx.op?.applyLang();
        ctx.opComp?.applyLang();
        ctx.bandStats?.applyLang();
        ctx.radioInfo?.applyLang();
        sync.applyLang();
    }

    function setValue(selector, value) {
        const element = $(selector);
        if (element) element.value = value;
    }

    function setChecked(selector, value) {
        const element = $(selector);
        if (element) element.checked = value;
    }

    /**
     * Apply a full settings object to the live context and refresh dependent
     * views. authoritative=false is used by import so the diff still knows
     * which keys have not reached the server yet.
     */
    function applySettingsObject(raw, {authoritative = true} = {}) {
        const previous = {
            lang: ctx.settings.lang, theme: ctx.settings.theme, tiles: ctx.settings.tiles,
            grid: ctx.settings.grid, category: ctx.settings.category, qsoLines: ctx.settings.qsoLines,
            qsoAutoFit: ctx.settings.qsoAutoFit, myCall: ctx.settings.myCall,
            mySpotTtl: ctx.settings.mySpotTtl, mySpotMax: ctx.settings.mySpotMax,
            propDxLat: ctx.settings.propDxLat, propDxLon: ctx.settings.propDxLon,
            colors: JSON.stringify(ctx.settings.bandColors)
        };
        const displayBefore = {};
        LIVE_SETTING_KEYS.forEach(key => { displayBefore[key] = JSON.stringify(ctx.settings[key]); });
        applyingRemote = true;
        try {
            const merged = sanitizeSettings(raw, {languages: ctx.i18n.languages});
            delete merged.layout;
            Object.assign(ctx.settings, merged);
            applyDerived(raw);
            setValue('#setLang', ctx.settings.lang);
            setValue('#setTiles', ctx.settings.tiles);
            setValue('#setGrid', ctx.settings.grid);
            setValue('#setMyCall', ctx.settings.myCall);
            setValue('#setQsoMax', ctx.settings.qsoMax);
            setValue('#setQsoTtl', ctx.settings.qsoTtl);
            for (const [selector, key] of [
                ['#setQsoLines', 'qsoLines'], ['#setQsoAutoFit', 'qsoAutoFit'],
                ['#setQsoVoice', 'qsoVoiceAlert'],
                ['#setMySpotPopup', 'mySpotPopup'], ['#setMySpotVoice', 'mySpotVoice'],
                ['#setWallTimerOn', 'wallTimerOn']
            ]) setChecked(selector, ctx.settings[key]);
            for (const [selector, key] of [
                ['#setMySpotTtl', 'mySpotTtl'], ['#setMySpotMax', 'mySpotMax'],
                ['#setWallTitle', 'wallTitle'], ['#setWallMode', 'wallMode'],
                ['#setWallTimerStart', 'wallTimerStart'], ['#setWallTimerEnd', 'wallTimerEnd']
            ]) setValue(selector, ctx.settings[key]);
            WALL_LAYERS.forEach(key => setChecked(WALL_CHECKS[key], ctx.settings.wallLayers.includes(key)));
            setValue('#ttlCw', ctx.settings.ttl.CW);
            setValue('#ttlSsb', ctx.settings.ttl.SSB);
            setValue('#ttlDigi', ctx.settings.ttl.DIGI);
            syncGeneratedFields();
            renderDerivedContest();
            if (ctx.settings.lang !== previous.lang || ctx.settings.theme !== previous.theme) {
                applyTheme(ctx.settings.theme);
                applyLang();
            }
            if (ctx.settings.tiles !== previous.tiles) {
                ctx.spot.setTileProvider(ctx.settings.tiles);
                ctx.qso.setTileProvider(ctx.settings.tiles);
            }
            if (JSON.stringify(ctx.settings.bandColors) !== previous.colors) {
                buildBandColorInputs();
                ctx.spot.applyBandColors();
            }
            if (ctx.settings.grid !== previous.grid || ctx.settings.qsoLines !== previous.qsoLines) {
                ctx.qso.rebuildQsoMap();
                ctx.prop.syncHome();
            }
            if (ctx.settings.myCall !== previous.myCall) ctx.qso.clearMySpots();
            if (ctx.settings.category !== previous.category) ctx.qso.renderQsoPanel();
            if (ctx.settings.qsoAutoFit !== previous.qsoAutoFit) ctx.qso.fitQsoMap();
            if (ctx.settings.mySpotTtl !== previous.mySpotTtl || ctx.settings.mySpotMax !== previous.mySpotMax) {
                ctx.qso.applyMySpotLimits();
            }
            if (ctx.settings.qsoTtl !== previous.qsoTtl) ctx.qso.applyQsoTtl();
            ctx.prop.applySettings();
            const changedDisplay = [...LIVE_SETTING_KEYS]
                .filter(key => displayBefore[key] !== JSON.stringify(ctx.settings[key]));
            applyLiveSettings(changedDisplay);
            if (ctx.settings.grid !== previous.grid ||
                ctx.settings.propDxLat !== previous.propDxLat || ctx.settings.propDxLon !== previous.propDxLon) {
                void ctx.prop.refresh();
            }
        } finally {
            applyingRemote = false;
        }
        if (authoritative) syncedSettings = cloneSettings(ctx.settings);
    }

    function applyRemote(message) {
        const raw = settingsFromMessage(message);
        if (!raw) return;
        applySettingsObject(raw, {authoritative: true});
    }

    function closeAppMenu() {
        toggleAppMenu(false);
    }

    function toggleAppMenu(force) {
        const menu = $('#appMenu'), button = $('#btnMenu');
        const show = typeof force === 'boolean' ? force : menu.classList.contains('hidden');
        menu.classList.toggle('hidden', !show);
        button.setAttribute('aria-expanded', show ? 'true' : 'false');
    }

    function openConfig() {
        closeAppMenu();
        $('#configPanel').classList.remove('hidden');
        void loadConfig();
    }

    function closeConfig() {
        if ($('#configPanel').classList.contains('hidden')) return;
        $('#configPanel').classList.add('hidden');
        // 关掉面板就停掉进度轮询；再打开时由公开状态判断是否接上任务。
        // 例外：升级还在后台跑时，进度弹窗是唯一可见反馈，收掉面板不该把它一起弄没。
        if (!(updateJobRunning() && updateModalOpen)) {
            stopUpdatePoll();
            closeUpdateModal();
        }
        if (ctx.qso.state.view === 'qso') ctx.qso.refreshMap();
        else if (ctx.qso.state.view === 'prop') ctx.prop.resize();
        else ctx.spot.refreshMaps();
    }

    async function loadConfig() {
        try {
            const calls = await getJson('/api/callsigns');
            if (!Array.isArray(calls)) return;
            ctx.spot.applyCallsigns(calls);
            $$('.cfg-call').forEach((input, index) => { input.value = calls[index] || ''; });
            void ctx.spot.replayHistory();
        } catch {
            // Keep the currently configured calls when the backend is offline.
        }
    }

    async function saveConfig(event) {
        event.preventDefault();
        const calls = [...$$('.cfg-call')].map(input => input.value.trim().toUpperCase());
        try {
            await postJson('/api/callsigns', calls);
            // 保存不关面板（改设置常常要连着调几轮）。这里仍要把防抖中的补丁
            // 先冲下去，免得停在页面上继续改时，后面的刷新把最后那笔丢掉。
            await flushAll();
            ctx.spot.applyCallsigns(calls);
            void ctx.spot.replayHistory();
            showToast(ctx.t('saved'));
        } catch {
            showToast(ctx.t('saveFail'));
        }
    }

    function bindTextSetting(selector, key, transform = value => value, after = () => {}) {
        const input = $(selector);
        input.value = ctx.settings[key];
        input.addEventListener('change', () => {
            const value = transform(input.value.trim());
            if (value === null) {
                input.value = ctx.settings[key];
                return;
            }
            input.value = value;
            if (value !== ctx.settings[key]) {
                ctx.settings[key] = value;
                save({[key]: value});
                after(value);
            }
        });
    }

    function bindCheckedSetting(selector, key, after = () => {}) {
        const input = $(selector);
        input.checked = ctx.settings[key];
        input.addEventListener('change', () => {
            ctx.settings[key] = input.checked;
            save({[key]: input.checked});
            after(input.checked);
        });
    }

    function bindNumberSetting(selector, key, min, max, fallback, after = () => {}) {
        const input = $(selector);
        input.value = ctx.settings[key];
        input.addEventListener('change', () => {
            let value = parseInt(input.value, 10);
            if (!Number.isFinite(value)) value = fallback;
            value = Math.min(max, Math.max(min, value));
            input.value = value;
            ctx.settings[key] = value;
            save({[key]: value});
            after(value);
        });
    }

    function bind() {
        $$('.layout-btn').forEach(button => button.addEventListener('click', () => ctx.spot.setLayout(button.dataset.layout)));
        $$('.panel-close').forEach(button => button.addEventListener('click', () => {
            if (button.dataset.close === 'configPanel') closeConfig();
            else document.getElementById(button.dataset.close).classList.add('hidden');
        }));
        $('#btnMenu').addEventListener('click', event => {
            event.stopPropagation();
            toggleAppMenu();
        });
        $('#appMenu').addEventListener('click', event => event.stopPropagation());
        document.addEventListener('click', closeAppMenu);
        $('#btnConfig').addEventListener('click', () => {
            const gate = ctx.auth ? ctx.auth.requireAuth() : Promise.resolve(true);
            void gate.then(ok => { if (ok) openConfig(); });
        });
        $('#btnRotate').addEventListener('click', () => {
            if (ctx.spot.state.rotation.running) {
                ctx.spot.stopRotation();
                ctx.spot.updateRotateUI();
            } else ctx.spot.startRotation();
        });
        $('#btnRotateNext').addEventListener('click', () => {
            ctx.spot.rotateStep();
            ctx.spot.restartRotationTimer();
        });
        $('#rotSec').addEventListener('change', () => ctx.spot.setRotationInterval(parseInt($('#rotSec').value, 10)));

        const language = $('#setLang'), names = ctx.i18n.languageNames;
        language.innerHTML = ctx.i18n.languages.map(code => `<option value="${code}">${names[code] || code}</option>`).join('');
        language.value = ctx.settings.lang;
        language.addEventListener('change', () => {
            ctx.settings.lang = language.value;
            ctx.i18n.setLanguage(language.value);
            save({lang: language.value});
            applyLang();
            ctx.auth?.applyLanguage?.();
        });
        renderThemeOptions();
        $('#setTheme').addEventListener('change', () => {
            applyTheme($('#setTheme').value);
            save({theme: ctx.settings.theme});
        });
        const tiles = $('#setTiles');
        tiles.innerHTML = Object.keys(TILE_PROVIDERS).map(key =>
            `<option value="${key}">${ctx.t(`settings.field.tiles.option.${key}`)}</option>`).join('');
        tiles.value = ctx.settings.tiles;
        tiles.addEventListener('change', () => setTileProvider(tiles.value));

        bindTextSetting('#setGrid', 'grid', value => {
            const grid = value.toUpperCase();
            return !grid || isValidMaidenhead(grid) ? grid : null;
        }, () => {
            ctx.qso.rebuildQsoMap();
            ctx.prop.syncHome();
            void pushNow().then(() => ctx.prop.refresh());
        });
        bindTextSetting('#setMyCall', 'myCall', value => {
            const call = value.toUpperCase();
            return !call || /^[A-Z0-9/]{3,12}$/.test(call) ? call : null;
        }, () => ctx.qso.clearMySpots());
        $$('.cfg-tab').forEach(button => button.addEventListener('click', () => {
            $$('.cfg-tab').forEach(item => {
                const active = item === button;
                item.classList.toggle('active', active);
                item.setAttribute('aria-selected', active ? 'true' : 'false');
            });
            $$('.cfg-pane').forEach(pane => pane.classList.toggle('active',
                pane.id === `pane${button.dataset.pane.charAt(0).toUpperCase()}${button.dataset.pane.slice(1)}`));
            if (button.dataset.pane === 'system') void loadUpdateStatus();
        }));
        // Section headers collapse their card; keyboard and pointer share one path.
        $$('.form-section').forEach(section => {
            const title = section.querySelector('.section-title');
            if (!title) return;
            title.setAttribute('role', 'button');
            title.setAttribute('tabindex', '0');
            title.setAttribute('aria-expanded', 'true');
            const toggle = () => {
                const collapsed = section.classList.toggle('collapsed');
                title.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            };
            title.addEventListener('click', toggle);
            title.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    toggle();
                }
            });
        });
        bindNumberSetting('#setQsoMax', 'qsoMax', 200, 4000, 1500);
        bindNumberSetting('#setQsoTtl', 'qsoTtl', 0, 1440, ctx.settings.qsoTtl, () => ctx.qso.applyQsoTtl());
        bindCheckedSetting('#setQsoLines', 'qsoLines', () => ctx.qso.rebuildQsoMap());
        bindCheckedSetting('#setQsoAutoFit', 'qsoAutoFit', () => ctx.qso.fitQsoMap());
        bindCheckedSetting('#setQsoVoice', 'qsoVoiceAlert', enabled => {
            if (!enabled && 'speechSynthesis' in window) speechSynthesis.cancel();
        });
        bindNumberSetting('#setMySpotTtl', 'mySpotTtl', 1, 180, ctx.settings.mySpotTtl, () => ctx.qso.applyMySpotLimits());
        bindNumberSetting('#setMySpotMax', 'mySpotMax', 10, 2000, ctx.settings.mySpotMax, () => ctx.qso.applyMySpotLimits());
        bindCheckedSetting('#setMySpotPopup', 'mySpotPopup');
        bindCheckedSetting('#setMySpotVoice', 'mySpotVoice', enabled => {
            if (!enabled && 'speechSynthesis' in window) speechSynthesis.cancel();
        });
        bindTextSetting('#setWallTitle', 'wallTitle', value => value.slice(0, 24) || 'DX-COMPASS');
        WALL_LAYERS.forEach(key => {
            const input = $(WALL_CHECKS[key]);
            input.checked = ctx.settings.wallLayers.includes(key);
            input.addEventListener('change', () => {
                ctx.settings.wallLayers = WALL_LAYERS.filter(layer => $(WALL_CHECKS[layer]).checked);
                save({wallLayers: ctx.settings.wallLayers});
            });
        });
        const wallMode = $('#setWallMode');
        wallMode.value = ctx.settings.wallMode;
        wallMode.addEventListener('change', () => {
            ctx.settings.wallMode = wallMode.value;
            save({wallMode: wallMode.value});
        });
        for (const [selector, key] of [
            ['#setWallTimerStart', 'wallTimerStart'], ['#setWallTimerEnd', 'wallTimerEnd']
        ]) bindTextSetting(selector, key);
        bindCheckedSetting('#setWallTimerOn', 'wallTimerOn');

        $('#saClose').addEventListener('click', ctx.qso.hideSpotAlertAndVoice);
        $('#btnSpotView').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('spots'); });
        $('#btnQsoView').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('qso'); });
        $('#btnPropView').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('prop'); });
        $('#btnOpView').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('op'); });
        $('#btnDevView').addEventListener('click', () => {
            closeConfig();
            const gate = ctx.auth ? ctx.auth.requireAuth() : Promise.resolve(true);
            void gate.then(ok => { if (ok) ctx.qso.setViewMode('dev'); });
        });
        $('#btnOpComp').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('opcomp'); });
        $('#btnBandStats').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('bandstats'); });
        $('#btnRadioInfo').addEventListener('click', () => { closeConfig(); ctx.qso.setViewMode('radiostats'); });
        $('#configForm').addEventListener('submit', saveConfig);

        $('#btnExportSettings').addEventListener('click', exportSettings);
        $('#btnCheckUpdate').addEventListener('click', () => {
            // 检查会打上游，走 POST，未登录时先要管理员口令。
            const gate = ctx.auth ? ctx.auth.requireAuth() : Promise.resolve(true);
            void gate.then(ok => { if (ok) checkUpdateNow(); });
        });
        $('#btnCopyUpdateCmd').addEventListener('click', copyUpdateCommand);
        // 安装/回滚会 git reset --hard 并重启服务，所以既走登录门禁也走危险确认。
        $('#btnInstallUpdate').addEventListener('click', () => { void installUpdate(); });
        $('#btnRollbackUpdate').addEventListener('click', () => { void rollbackUpdate(); });
        // 进度弹窗：收起后靠「查看进度」重开；跑完之后点遮罩也能关。
        const reopenProgress = $('#btnUpdateProgress');
        if (reopenProgress) reopenProgress.addEventListener('click', () => {
            updateModalKind = updateWatchKind
                || (updateState.install && updateState.install.kind) || 'update';
            if (!updateCurrentPhase()) updateModalOverride = 'queued';
            updateModalOpen = true;
            const overlay = $('#updateModal');
            if (overlay) overlay.classList.remove('hidden');
            renderUpdate();
        });
        const dismissProgress = $('#updateModalClose');
        if (dismissProgress) dismissProgress.addEventListener('click', () => {
            const finished = !updateJobRunning();
            closeUpdateModal();
            if (finished) void loadUpdateStatus();
        });
        const progressOverlay = $('#updateModal');
        if (progressOverlay) progressOverlay.addEventListener('click', event => {
            if (event.target === progressOverlay && !updateJobRunning()) closeUpdateModal();
        });
        $('#btnImportSettings').addEventListener('click', () => $('#importSettingsFile').click());
        $('#importSettingsFile').addEventListener('change', async event => {
            const input = event.target;
            const file = input.files && input.files[0];
            input.value = '';
            if (file) await importSettings(file);
        });
        $('#btnImportAdif').addEventListener('click', () => $('#adifFile').click());
        $('#adifFile').addEventListener('change', async event => {
            const input = event.target;
            const file = input.files && input.files[0];
            input.value = '';
            if (file) await importAdif(file);
        });
        $$('[data-reset-domain]').forEach(button => button.addEventListener('click', () => {
            void resetDomainSettings(button.dataset.resetDomain);
        }));
        const search = $('#cfgSearch');
        if (search) search.addEventListener('input', () => filterSettings(search.value));
        renderProfiles();
        $('#btnSaveProfile').addEventListener('click', saveProfile);
        $('#btnLoadProfile').addEventListener('click', () => { void loadProfile(); });
        $('#btnDeleteProfile').addEventListener('click', () => { void deleteProfile(); });

        $('#btnResetAll').addEventListener('click', async () => {
            const confirmed = await showConfirm(ctx, ctx.t('resetConfirm'), {
                title: ctx.t('resetAll'), okText: ctx.t('danger'), danger: true
            });
            if (!confirmed) return;
            try {
                await Promise.all([postJson('/api/reset'), postJson('/api/callsigns', [])]);
                // 连同旋转器预设方位角与本机会选席位一并清除，否则重置后 OP 页仍留有旧角度与席位选择。
                ['dxcompass-settings', 'dxcompass-rot-sec', 'dxcompass-op-call-review',
                    'dxcompass-op-rotor-presets', 'dxcompass-op-seat']
                    .forEach(key => localStorage.removeItem(key));
                location.reload();
            } catch {
                showToast(ctx.t('resetFail'));
            }
        });

        /* 「呼号查询」：QRZ.com 与 HamQTH 各一张卡，账号与口令同卡保存。
         * 保存后输入框保留原值；卡片头按 GET /api/qrz/config 的会话状态显示是否已登录。
         * 这两组凭据只服务 QSO 位置链（S1 QRZ / S4 HamQTH）与 OP 视图呼号复核，
         * 在线日志上传用的是各平台自己的 API key，不复用这里的账号。 */
        const qrzUser = $('#setQrzUser'), qrzPass = $('#setQrzPass');
        const hqUser = $('#setHamqthUser'), hqPass = $('#setHamqthPass');
        let callbookState = null;

        function stateLabel(info, provider) {
            /* 未登录时后端不返回状态；直接说清楚，不要伪装成「未配置」。 */
            if (info && info.loginRequired) return ['warn', ctx.t('settings.credentials.loginRequired')];
            if (provider === 'qrz') {
                if (info && info.session) return ['ok', ctx.t('settings.credentials.loggedIn')];
                if (info && info.configured) {
                    if (info.loginBlocked) return ['bad', ctx.t('settings.credentials.loginFail')];
                    return ['warn', ctx.t('settings.credentials.pending')];
                }
                return ['dim', ctx.t('settings.credentials.none')];
            }
            if (info && info.hamqthSession) return ['ok', ctx.t('settings.credentials.loggedIn')];
            if (info && info.hamqthConfigured) {
                if (info.hamqthLoginFailed) return ['bad', ctx.t('settings.credentials.loginFail')];
                return ['warn', ctx.t('settings.credentials.pending')];
            }
            return ['dim', ctx.t('settings.credentials.none')];
        }

        function paintCallbookState() {
            for (const [selector, provider] of [
                ['#qrzLoginState', 'qrz'], ['#hamqthLoginState', 'hamqth']
            ]) {
                const node = $(selector);
                if (!node) continue;
                const [tone, text] = stateLabel(callbookState, provider);
                node.className = 'callbook-state ' + tone;
                node.textContent = text;
            }
            /* 口令不回传：已保存时用占位提示「留空保持不变」，输入框本身不清空。 */
            if (qrzPass) qrzPass.placeholder = callbookState && callbookState.configured
                ? ctx.t('settings.credentials.keep') : '';
            if (hqPass) hqPass.placeholder = callbookState && callbookState.hamqthConfigured
                ? ctx.t('settings.credentials.keep') : '';
        }
        renderCallbookState = paintCallbookState;

        function fillCallbook(info) {
            if (!info) return;
            callbookState = info;
            if (info.configured && qrzUser && !qrzUser.value) qrzUser.value = info.username || '';
            if (info.hamqthConfigured && hqUser && !hqUser.value) hqUser.value = info.hamqthUsername || '';
            paintCallbookState();
        }

        async function loadCallbookState() {
            /* 未登录时不发这个请求：既避免启动时被 401 弹登录框，也直接给出「请先登录」。 */
            if (ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && !ctx.auth.isAuthenticated()) {
                callbookState = {loginRequired: true};
                paintCallbookState();
                return;
            }
            try {
                fillCallbook(await getJson('/api/qrz/config'));
            } catch (e) {
                /* 401 说明还没登录（或会话过期），状态位显示「请先登录」。 */
                if (e && e.status === 401) {
                    callbookState = {loginRequired: true};
                    paintCallbookState();
                }
            }
        }

        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

        /* 保存后 QRZ 登录是异步的（flow 里另起一个 HTTP 节点），这里短轮询几次，
         * 把「登录中」尽快换成「已登录 / 登录失败」，而不是永远显示待登录。 */
        async function waitForQrzSession(attempts) {
            for (let i = 0; i < (attempts || 8); i += 1) {
                await sleep(1200);
                try {
                    const info = await getJson('/api/qrz/config');
                    fillCallbook(info);
                    if (info && info.session) return info;
                } catch { /* 继续等下一轮 */ }
            }
            return callbookState;
        }

        async function saveCallbook(provider) {
            const payload = provider === 'qrz'
                ? {username: qrzUser ? qrzUser.value.trim() : '', password: qrzPass ? qrzPass.value.trim() : ''}
                : {hamqthUser: hqUser ? hqUser.value.trim() : '', hamqthPass: hqPass ? hqPass.value.trim() : ''};
            const blank = !Object.values(payload).some(Boolean);
            if (blank) {
                /* HamQTH 允许「账号+口令都清空后保存」= 清除凭据；QRZ 仍要求至少一项。 */
                const configured = callbookState
                    && (provider === 'qrz' ? callbookState.configured : callbookState.hamqthConfigured);
                if (provider !== 'hamqth' || !configured) {
                    showToast(ctx.t('settings.credentials.empty'));
                    return;
                }
            }
            try {
                const result = await postJson('/api/qrz/config', payload);
                if (!result || result.ok === false) {
                    showToast(ctx.t('saveFail'));
                    return;
                }
                if (provider === 'hamqth' && blank) {
                    if (hqUser) hqUser.value = '';
                    if (hqPass) hqPass.value = '';
                    showToast(ctx.t('settings.credentials.cleared'));
                } else {
                    showToast(ctx.t('saved'));
                }
                fillCallbook(Object.assign({}, callbookState || {}, result));
                if (provider === 'qrz') await waitForQrzSession(8);
            } catch (e) {
                if (e && e.status === 401) {
                    callbookState = {loginRequired: true};
                    paintCallbookState();
                    showToast(ctx.t('settings.credentials.loginRequired'));
                    return;
                }
                showToast(ctx.t('saveFail'));
            }
        }

        /** 显式清除凭据：二次确认后把两项都置空，服务端按「空=清除」处理。 */
        async function clearCallbook(provider) {
            const name = provider === 'qrz' ? 'QRZ.com' : 'HamQTH';
            const confirmed = await showConfirm(ctx,
                ctx.t('settings.credentials.confirmClear', {name}));
            if (!confirmed) return;
            const payload = provider === 'qrz'
                ? {username: '', password: ''}
                : {hamqthUser: '', hamqthPass: ''};
            try {
                const result = await postJson('/api/qrz/config', payload);
                if (!result || result.ok === false) {
                    showToast(ctx.t('saveFail'));
                    return;
                }
                if (provider === 'qrz') {
                    if (qrzUser) qrzUser.value = '';
                    if (qrzPass) qrzPass.value = '';
                } else {
                    if (hqUser) hqUser.value = '';
                    if (hqPass) hqPass.value = '';
                }
                showToast(ctx.t('settings.credentials.cleared'));
                fillCallbook(Object.assign({}, callbookState || {}, result));
            } catch (e) {
                if (e && e.status === 401) {
                    callbookState = {loginRequired: true};
                    paintCallbookState();
                    showToast(ctx.t('settings.credentials.loginRequired'));
                    return;
                }
                showToast(ctx.t('saveFail'));
            }
        }

        $('#btnQrzSave')?.addEventListener('click', () => saveCallbook('qrz'));
        $('#btnHamqthSave')?.addEventListener('click', () => saveCallbook('hamqth'));
        $('#btnQrzClear')?.addEventListener('click', () => clearCallbook('qrz'));
        $('#btnHamqthClear')?.addEventListener('click', () => clearCallbook('hamqth'));
        loadCallbookState();
        /* 登录成功后补拉一次状态：启动时未登录的话，两个状态徽章需要从「请先登录」切回来。 */
        if (ctx.auth && typeof ctx.auth.onLogin === 'function') {
            ctx.auth.onLogin(() => { void loadCallbookState(); });
        }
        for (const [id, mode] of [['ttlCw', 'CW'], ['ttlSsb', 'SSB'], ['ttlDigi', 'DIGI']]) {
            const input = $(`#${id}`);
            input.value = ctx.settings.ttl[mode];
            input.addEventListener('change', () => {
                let value = parseInt(input.value, 10);
                if (!Number.isFinite(value) || value < 1) value = 1;
                if (value > 180) value = 180;
                input.value = value;
                ctx.settings.ttl[mode] = value;
                save({ttl: {...ctx.settings.ttl}});
            });
        }
        buildBandColorInputs();
        renderSchemaFields();
        sync.bind();
    }

    return {
        bind, pull, save, flush: flushAll, applyRemote, applyLang, applyTheme,
        openConfig, closeConfig, closeAppMenu, loadConfig, buildBandColorInputs,
        exportSettings, importSettings, resetDomainSettings, filterSettings, sync
    };
}
