/**
 * DX-Compass log-platform sync catalog — the single source of truth for which
 * external logbook services exist, what credentials each one needs and which
 * per-target switches it exposes. Consumed by both the browser (side-effect
 * import -> globalThis.DXSyncCatalog, used by the settings page) and Node
 * (require(), used by lib/sync/*).
 *
 * Design notes (borrowed from Wavelog's export subsystem, without its legacy):
 *   - one record per provider, credentials declared as fields so the UI and the
 *     validator are generated rather than hand-written per platform;
 *   - `secret` fields never travel through the settings API: they are stored in
 *     a 0600 file server-side and only ever reported back as `configured`;
 *   - `realtime:false` providers are still uploadable, just never on the QSO
 *     tick (batch/manual only);
 *   - a provider with `adif:true` receives an ADIF payload, which means the same
 *     serializer feeds every one of them.
 */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && typeof root === 'object') root.DXSyncCatalog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const SYNC_VERSION = 1;

    /* Per-target switches shared by every provider (rendered as one row/card). */
    const MODES = ['realtime', 'batch', 'manual'];

    const COMMON = {
        enabled: {type: 'bool', default: false},
        mode: {type: 'enum', values: MODES, default: 'batch'},
        /* 0 = inherit the global batch size. */
        batchMax: {type: 'int', min: 0, max: 5000, default: 0},
        /* Only push QSOs whose timestamp is at/after this UTC ISO instant. */
        from: {type: 'datetime', allowEmpty: true, default: ''},
        /* Contest stations log duplicates on purpose; do not push them. */
        skipBusted: {type: 'bool', default: true},
        /* Only push run-phase (or only mult-phase) QSOs: '' | 'run' | 'mult'. */
        phase: {type: 'enum', values: ['', 'run', 'mult'], default: ''}
    };

    /**
     * fields[] entry:
     *   key       config/secrets key
     *   label     English label (proper nouns are not translated)
     *   type      text | password | multiline | url
     *   secret    true -> stored in sync-secrets.json, masked in the API
     *   required  the target is unusable without it
     *   width     multiline rows
     *
     * provider flags:
     *   realtime   the platform accepts a per-QSO push on the tick
     *   adif       payload is an ADIF body (otherwise a per-provider form)
     *   exportOnly no machine upload exists: the target only produces an ADIF file
     *   experimental endpoint is not an official documented API, shown as such
     */
    const PROVIDERS = [
        {
            id: 'clublog', name: 'Club Log', realtime: true, adif: false,
            doc: 'https://clublog.org/realtime.html',
            endpoint: 'https://clublog.org/realtime.php',
            fields: [
                {key: 'callsign', label: 'Callsign', labelKey: 'sync.fld.callsign', type: 'text', required: true, upper: true},
                {key: 'apikey', label: 'Uploader API key', labelKey: 'sync.fld.clublogKey', type: 'password', secret: true, required: true}
            ],
            hints: {
                apikey: 'Club Log → Your page → Settings → API key. One QSO per request; the platform has no '
                    + 'batch endpoint, so “batch” just means several requests per run.'
            }
        },
        {
            id: 'qrz', name: 'QRZ Logbook', realtime: true, adif: false,
            doc: 'https://logbook.qrz.com/logbook',
            endpoint: 'https://logbook.qrz.com/api',
            /* 上传只需要 Logbook API Key（ACTION=INSERT + KEY）；本台呼号走
             * ADIF 的 STATION_CALLSIGN，取「同步节拍与台站参数」里的全局值。 */
            fields: [
                {key: 'apikey', label: 'Logbook API key', labelKey: 'sync.fld.qrzKey', type: 'password', secret: true, required: true}
            ],
            hints: {
                apikey: 'logbook.qrz.com → Account → “Logbook API Key” (looks like XXXX-XXXX-XXXX-XXXX). '
                    + 'The key is valid for years, so no re-login is needed. 本台呼号取自上方全局 '
                    + 'station callsign。'
            }
        },
        {
            id: 'eqsl', name: 'eQSL.cc', realtime: false, adif: true, experimental: true,
            doc: 'https://www.e-qsl.com/',
            endpoint: 'https://www.eqsl.cc/qslcard/importADIF.cfm',
            fields: [
                {key: 'url', label: 'Import URL', labelKey: 'sync.fld.importUrl', type: 'url', default: 'https://www.eqsl.cc/qslcard/importADIF.cfm'},
                {key: 'callsign', label: 'Callsign', labelKey: 'sync.fld.callsign', type: 'text', required: true, upper: true},
                {key: 'password', label: 'Password', labelKey: 'sync.fld.password', type: 'password', secret: true, required: true},
                {key: 'qthnick', label: 'QTH nickname', labelKey: 'sync.fld.qthNick', type: 'text', upper: true}
            ],
            hints: {
                password: 'eQSL has no documented API: credentials travel inside the ADIF header of a GET '
                    + 'request to the import queue, one QSO per request, so it can stop working without notice. '
                    + 'Set the URL to “-” to keep the queue for manual upload only.'
            }
        },
        {
            id: 'hrdlog', name: 'HRDLog', realtime: true, adif: false,
            doc: 'https://www.hrdlog.net/',
            endpoint: 'https://robot.hrdlog.net/newentry.aspx',
            fields: [
                {key: 'callsign', label: 'HRDLog account', labelKey: 'sync.fld.hrdAccount', type: 'text', required: true, upper: true},
                {key: 'code', label: 'Robot code', labelKey: 'sync.fld.robotCode', type: 'password', secret: true, required: true}
            ],
            hints: {
                code: 'HRDLog → My Log → Settings → “Robot / API code” (separate from the site login).',
                callsign: 'The HRDLog user name; uploads land in that account’s default log.'
            }
        },
        {
            id: 'lotw', name: 'ARRL LoTW', realtime: false, adif: true, signed: true,
            doc: 'https://lotw.arrl.org/',
            endpoint: 'https://lotw.arrl.org/lotw/upload',
            /* 呼号与 DXCC 从 .p12 证书里读，台站网格继承「台站网格」设置，都不再手填。
             * CQ/ITU 分区在 LoTW 的 tSTATION 里是必有项，系统里没有可继承的数据，保留必填；
             * IOTA、州/省、县/郡、PROP_MODE、SAT_NAME 只影响对应奖项，选填。 */
            fields: [
                {key: 'cert', label: 'Callsign certificate (.p12)', labelKey: 'sync.fld.cert',
                    type: 'certificate', secret: true, required: true},
                {key: 'cqz', label: 'CQ zone', labelKey: 'sync.fld.cqz', type: 'text', required: true},
                {key: 'ituz', label: 'ITU zone', labelKey: 'sync.fld.ituz', type: 'text', required: true},
                {key: 'iota', label: 'IOTA reference', labelKey: 'sync.fld.iota', type: 'text', upper: true},
                {key: 'state', label: 'State / province', labelKey: 'sync.fld.state', type: 'text', upper: true},
                {key: 'county', label: 'US county / JA gun', labelKey: 'sync.fld.county', type: 'text', upper: true},
                {key: 'prop_mode', label: 'PROP_MODE (blank = none)', labelKey: 'sync.fld.propMode', type: 'text', upper: true},
                {key: 'sat_name', label: 'SAT_NAME (blank = none)', labelKey: 'sync.fld.satName', type: 'text', upper: true},
                {key: 'url', label: 'Upload endpoint', labelKey: 'sync.fld.endpoint', type: 'url',
                    default: 'https://lotw.arrl.org/lotw/upload'}
            ]
        },
        {
            id: 'wavelog', name: 'Wavelog / ADIF', realtime: true, adif: true,
            doc: 'https://docs.wavelog.org/developer/api/',
            fields: [
                {key: 'url', label: 'Import endpoint (https)', labelKey: 'sync.fld.importEndpoint',
                    type: 'url', required: true},
                {key: 'token', label: 'API key', labelKey: 'sync.fld.apiKey',
                    type: 'password', secret: true, required: true},
                {key: 'format', label: 'Payload', labelKey: 'sync.fld.payload', type: 'enum',
                    values: ['adif', 'dxcompass', 'form'], default: 'adif',
                    valueKeys: {
                        adif: 'sync.enum.adif',
                        dxcompass: 'sync.enum.dxcompass',
                        form: 'sync.enum.form'
                    }}
            ],
            hints: {
                url: 'Wavelog 的 ADIF 导入地址，或另一台 DX-Compass 的 /dx/api/adif/import。',
                token: 'Wavelog → 账号设置里的 API key，按 Authorization: Bearer <key> 发送。',
                format: 'adif = 原始 ADIF 体（Wavelog）；dxcompass = JSON {filename,text}（另一台 DX-Compass）；'
                    + 'form = multipart 文件上传。'
            }
        }
    ];

    const GLOBAL_DEFAULTS = {
        /* 总开关已取消：是否上传只看每个平台自己的开关。保留该字段是为了让
         * 旧 sync.json 与调度代码继续按同一形状读取，mergeGlobal 永远写成 true。 */
        enabled: true,
        tickSec: 20,
        batchSec: 300,
        batchMax: 200,
        retryMax: 8,
        backoffSec: 120,
        /* ADIF fields that the contest log does not carry by itself. */
        stationCallsign: '',
        operator: '',
        gridsquare: '',
        rstSent: '599',
        rstRcvd: '599',
        /* Append the contest exchange as COMMENT so plain logbooks stay readable. */
        sendExchangeComment: true,
        /* Append CONTEST_ID / points so an ADIF receiver can rebuild the contest. */
        sendContestFields: true
    };

    const GLOBAL_RANGES = {
        tickSec: [5, 900], batchSec: [10, 7200], batchMax: [1, 5000], retryMax: [1, 50],
        backoffSec: [5, 3600]
    };

    const providerIds = () => PROVIDERS.map(p => p.id);
    const byId = id => PROVIDERS.find(p => p.id === id) || null;

    const isSecret = (provider, key) => {
        const p = byId(provider);
        if (!p) return false;
        const f = p.fields.find(x => x.key === key);
        return !!(f && f.secret);
    };
    const secretKeys = id => {
        const p = byId(id);
        return p ? p.fields.filter(f => f.secret).map(f => f.key) : [];
    };
    const publicKeys = id => {
        const p = byId(id);
        return p ? p.fields.filter(f => !f.secret).map(f => f.key) : [];
    };

    const clampInt = (value, min, max, fallback) => {
        const n = typeof value === 'number' ? value : parseInt(value, 10);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.round(n)));
    };

    const cleanText = (value, maxLen) => String(value == null ? '' : value)
        .replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen || 300);

    const cleanMultiline = value => String(value == null ? '' : value).replace(/\r\n/g, '\n').slice(0, 200000);

    /* Blank / invalid datetime -> '' (meaning "no lower bound"). */
    const cleanInstant = value => {
        const raw = cleanText(value, 40);
        if (!raw) return '';
        const t = Date.parse(raw);
        return Number.isFinite(t) ? new Date(t).toISOString() : '';
    };

    function defaultTarget(id) {
        const p = byId(id) || {fields: []};
        const out = {};
        for (const key of Object.keys(COMMON)) out[key] = COMMON[key].default;
        out.endpoint = p.endpoint || '';
        const values = {};
        for (const f of p.fields) {
            if (f.secret) continue;
            values[f.key] = f.default != null ? f.default : (f.type === 'enum' ? (f.values || [])[0] || '' : '');
        }
        out.values = values;
        return out;
    }

    function defaults() {
        const targets = {};
        for (const p of PROVIDERS) targets[p.id] = defaultTarget(p.id);
        return {version: SYNC_VERSION, global: Object.assign({}, GLOBAL_DEFAULTS), targets};
    }

    /* Merge an unknown object onto one target definition. Secrets are handled by
     * mergeSecrets() because they never appear in the settings payload. */
    function mergeTarget(id, input, base) {
        const out = base || defaultTarget(id);
        const src = input && typeof input === 'object' ? input : {};
        const bool = (key, dflt) => {
            if (src[key] === undefined) return dflt;
            return src[key] === true || src[key] === 'true' || src[key] === 1;
        };
        out.enabled = bool('enabled', out.enabled);
        out.mode = COMMON.mode.values.includes(src.mode) ? src.mode : out.mode;
        /* 单次上限 / 起始时间 / 阶段过滤 / 跳过重复已从设置页移除：
         * 不再从旧配置读取，固定按 defaultTarget 的默认值运行（沿用全局批量上限、
         * 不过滤起始时间与阶段、跳过重复保持默认），避免留下看不见的隐藏过滤。 */
        const p = byId(id);
        if (p && p.exportOnly) out.mode = 'manual';
        if (p && p.endpoint) out.endpoint = cleanText(p.endpoint, 300);
        /* 只保留目录里仍声明的字段：删掉的旧字段（如 LoTW 的 callsign/dxcc/gridsquare、
         * Wavelog 的 header/scheme）不再从历史配置里悄悄生效。 */
        const prev = out.values || {};
        const values = {};
        for (const f of (p ? p.fields : [])) {
            if (f.secret) continue;
            if (src.values && src.values[f.key] !== undefined) {
                const raw = src.values[f.key];
                let v = f.type === 'multiline' ? cleanMultiline(raw) : cleanText(raw, 500);
                if (f.upper) v = v.toUpperCase();
                if (f.type === 'enum') v = (f.values || []).includes(v.toLowerCase()) ? v.toLowerCase() : '';
                values[f.key] = v;
            } else if (prev[f.key] !== undefined) {
                values[f.key] = prev[f.key];
            } else {
                values[f.key] = f.default != null ? f.default : '';
            }
        }
        out.values = values;
        return out;
    }

    function mergeGlobal(input) {
        const out = Object.assign({}, GLOBAL_DEFAULTS);
        const src = input && typeof input === 'object' ? input : {};
        /* 同步总开关已取消：无论旧配置写的是什么，一律按开启处理，
         * 单个平台是否上传由 target.enabled 决定。 */
        out.enabled = true;
        for (const key of Object.keys(GLOBAL_RANGES)) {
            const [min, max] = GLOBAL_RANGES[key];
            out[key] = src[key] === undefined ? out[key] : clampInt(src[key], min, max, out[key]);
        }
        for (const key of ['stationCallsign', 'operator', 'gridsquare', 'rstSent', 'rstRcvd']) {
            out[key] = src[key] === undefined ? out[key] : cleanText(src[key], 60).toUpperCase();
        }
        for (const key of ['sendExchangeComment', 'sendContestFields']) {
            out[key] = src[key] === undefined ? out[key] : (src[key] === true || src[key] === 'true');
        }
        return out;
    }

    /* Full config merge used by the server (trusted input is still re-checked). */
    function normalize(input) {
        const base = defaults();
        if (!input || typeof input !== 'object') return base;
        const out = {version: SYNC_VERSION, global: mergeGlobal(input.global), targets: {}};
        const src = input.targets && typeof input.targets === 'object' ? input.targets : {};
        for (const p of PROVIDERS) out.targets[p.id] = mergeTarget(p.id, src[p.id], out.targets[p.id]);
        return out;
    }

    /* The payload handed to the browser: every field a card needs to render. */
    function describe(config, secrets, state) {
        const st = state || {};
        return PROVIDERS.map(p => {
            const target = config.targets[p.id] || defaultTarget(p.id);
            const sec = secrets[p.id] || {};
            const live = st[p.id] || {};
            return {
                id: p.id,
                name: p.name,
                doc: p.doc || '',
                realtime: !!p.realtime && !p.exportOnly,
                adif: !!p.adif,
                exportOnly: !!p.exportOnly,
                experimental: !!p.experimental,
                /* signed = 上传前要先用本地证书签名（LoTW），前端据此显示证书状态徽章。 */
                signed: !!p.signed,
                caps: {
                    realtime: !!p.realtime && !p.exportOnly,
                    batch: !p.exportOnly,
                    manual: !p.exportOnly,
                    export: !!p.exportOnly || !!p.adif
                },
                hints: p.hints || {},
                fields: p.fields.map(f => Object.assign({}, f, {
                    configured: !!(f.secret && String(sec[f.key] || '').length),
                    value: f.secret ? '' : (target.values[f.key] != null ? target.values[f.key] : '')
                })),
                settings: {
                    enabled: target.enabled, mode: target.mode, batchMax: target.batchMax,
                    from: target.from, skipBusted: target.skipBusted, phase: target.phase
                },
                stats: {
                    pending: Number(live.pending || 0), ok: Number(live.ok || 0),
                    failed: Number(live.failed || 0), blocked: Number(live.blocked || 0),
                    skipped: Number(live.skipped || 0),
                    lastOk: live.lastOk || '', lastError: live.lastError || '',
                    lastFlush: live.lastFlush || '',
                    blockedReason: live.blockedReason || ''
                }
            };
        });
    }

    /* A target can only run when enabled and every required field is present.
     * `reason` is a machine code the UI maps to a badge; `detail` names the
     * missing field so the card can point at it. */
    function readiness(config, secrets, id) {
        const p = byId(id);
        const target = config.targets[id];
        if (!p || !target) return {ready: false, reason: 'unknown', detail: ''};
        if (!target.enabled) return {ready: false, reason: 'disabled', detail: ''};
        const sec = secrets[id] || {};
        for (const f of p.fields) {
            if (!f.required) continue;
            const value = f.secret ? sec[f.key] : (target.values || {})[f.key];
            if (!String(value || '').trim()) return {ready: false, reason: 'credentials', detail: f.label};
        }
        return {ready: true, reason: '', detail: ''};
    }

    return {
        SYNC_VERSION, MODES, COMMON, PROVIDERS, GLOBAL_DEFAULTS, GLOBAL_RANGES,
        providerIds, byId, isSecret, secretKeys, publicKeys,
        defaultTarget, defaults, mergeTarget, mergeGlobal, normalize, describe, readiness
    };
});
