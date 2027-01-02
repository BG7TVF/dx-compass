'use strict';

const {gridToLatLon, gridAccuracy, normalizeBand, bandOf} = require('../radio');
const seat = require('./seat.js');

function first(v) {
    return Array.isArray(v) ? v[0] : v;
}

function g(source, k) {
    if (!source || typeof source !== 'object') return '';
    let v = source[k];
    // N1MM 的字段大小写并不统一（call/Call、RadioNr/radionr），按小写回退查找。
    if (v === undefined) {
        const lower = String(k).toLowerCase();
        for (const key of Object.keys(source)) {
            if (key.toLowerCase() === lower) {
                v = source[key];
                break;
            }
        }
    }
    if (v === undefined || v === null) return '';
    return String(Array.isArray(v) ? v[0] : v);
}

/** 根节点同样可能大小写不一致（RadioInfo / radioinfo）。 */
function root(source, name) {
    if (!source || typeof source !== 'object') return null;
    if (source[name] !== undefined) return source[name];
    const lower = String(name).toLowerCase();
    for (const key of Object.keys(source)) {
        if (key.toLowerCase() === lower) return source[key];
    }
    return null;
}

function isTrue(value) {
    return String(value).trim().toLowerCase() === 'true';
}


/* 频率单位：N1MM 不同报文/版本的写法不一致，Hz、10 Hz、kHz、MHz 都见过。
 * kHz 与 10 Hz 的数值在 VHF 以上会重叠（144200 既是 144.2MHz 的 kHz，
 * 按 10 Hz 解释又是 1442kHz），只靠量级必然判错，必须用波段表消歧。 */

/** 旧口径（纯量级）：HF 报文与历史行为都以它为准。 */
function magnitudeKhz(n) {
    if (n >= 10000000) return n / 1000;
    if (n >= 100000) return n / 100;
    if (n >= 1000) return n;
    return n * 1000;
}

function toKhz(s) {
    const n = parseFloat(String(s).trim());
    if (!isFinite(n) || n <= 0) return null;
    const legacy = magnitudeKhz(n);
    // 量级口径落在业余波段内：沿用旧结果，HF 行为一字不变。
    if (bandOf(legacy)) return legacy;
    /* 落在表外说明单位选错了：2m 的 144200、70cm 的 430000 会被旧口径当成
     * 10 Hz 除以 100，得到表外的 1442 / 4300。依次试「这个数本身就是 kHz」
     * （VHF 常见）、「按 10 Hz 写法」（VHF 的 14420000）、「按 Hz 写法」
     * （7.02MHz 的 7020000）。都落在表外才回退旧口径，于是表外频率
     * （例如 30.0MHz 的 3000000）仍按旧口径返回，不凭空造波段。 */
    if (n !== legacy && bandOf(n)) return n;
    if (n / 100 !== legacy && bandOf(n / 100)) return n / 100;
    if (n / 1000 !== legacy && bandOf(n / 1000)) return n / 1000;
    return legacy;
}

function routeContact(payload) {
    if (root(payload, 'contactinfo')) return 'contactinfo';
    if (root(payload, 'contactreplace')) return 'contactreplace';
    if (root(payload, 'contactdelete')) return 'contactdelete';
    return null;
}

/* N1MM+ 会用 <class .../> 声明本台报名的竞赛类别，属性口径与 Cabrillo 一致：
 *   <class power="HIGH" assisted="ASSISTED" transmitter="TWO" ops="MULTI-OP"
 *          bands="ALL" mode="SSB" overlay="N/A" station="FIXED"></class>
 * 其中 ops（单人/多人）与 transmitter（发射机数）这两个组合就是竞赛组别，
 * 比从报文拓扑反推可靠，因此组别优先采用这里的声明值。 */
const CLASS_ATTRS = ['ops', 'transmitter', 'power', 'assisted', 'bands', 'mode', 'overlay', 'station'];
const CLASS_MAX_DEPTH = 6;
const CLASS_MAX_NODES = 400;

/** 报文原文形态（UDP 直收）：直接摘 <class> 标签上的属性。 */
function classAttrsFromText(raw) {
    const tag = /<class\b([^>]*)>/i.exec(String(raw || ''));
    if (!tag) return null;
    const out = {};
    const pair = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let one;
    while ((one = pair.exec(tag[1]))) {
        out[one[1].toLowerCase()] = one[2] !== undefined ? one[2] : one[3];
    }
    return out;
}

/** 已解析对象形态（Node-RED xml 节点）：属性在 `$` 里，层级不固定，做有界广度搜索。 */
function classAttrsFromNode(payload) {
    const queue = [[payload, 0]];
    let seen = 0;
    while (queue.length && seen < CLASS_MAX_NODES) {
        const item = queue.shift();
        const node = item[0];
        seen += 1;
        if (!node || typeof node !== 'object') continue;
        const list = Array.isArray(node) ? node : [node];
        for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue;
            for (const key of Object.keys(entry)) {
                if (key.toLowerCase() !== 'class') continue;
                const child = entry[key];
                const inner = Array.isArray(child) ? child : [child];
                for (const one of inner) {
                    if (!one || typeof one !== 'object') continue;
                    const attrs = (one.$ && typeof one.$ === 'object') ? one.$ : one;
                    if (attrs.ops || attrs.transmitter) return attrs;
                }
            }
        }
        if (item[1] >= CLASS_MAX_DEPTH || Array.isArray(node)) continue;
        for (const key of Object.keys(node)) queue.push([node[key], item[1] + 1]);
    }
    return null;
}

/**
 * 统一提取报文声明的竞赛类别：入参可以是报文原文（string / Buffer）或 xml 节点
 * 解析后的对象。键名统一小写、值统一去空格转大写；只有拿到 ops 或 transmitter
 * 才算数，避免把别处叫 class 的节点误当成组别。
 */
function parseContestClass(input) {
    if (!input) return null;
    const attrs = (typeof input === 'string' || Buffer.isBuffer(input))
        ? classAttrsFromText(input)
        : classAttrsFromNode(input);
    if (!attrs) return null;
    const out = {};
    for (const key of CLASS_ATTRS) {
        let value = attrs[key];
        if (value === undefined) {
            const hit = Object.keys(attrs).find(name => name.toLowerCase() === key);
            if (hit) value = attrs[hit];
        }
        value = Array.isArray(value) ? value[0] : value;
        out[key] = value === undefined || value === null ? '' : String(value).trim().toUpperCase();
    }
    return (out.ops || out.transmitter) ? out : null;
}

function parseContact(payload, now = new Date(), meta = {}) {
    const p = payload || {};
    const ci = root(p, 'contactinfo') || root(p, 'contactreplace');
    if (!ci) return null;
    const grid = g(ci, 'gridsquare');
    const ll = grid ? gridToLatLon(grid) : null;
    const m = (parseInt(g(ci, 'ismultiplier1'), 10) || 0) +
        (parseInt(g(ci, 'ismultiplier2'), 10) || 0) +
        (parseInt(g(ci, 'ismultiplier3'), 10) || 0);
    const rawTs = g(ci, 'timestamp');
    // 官方样本里时间戳偶发多余空格（"16 :43:38"），先收敛冒号前后空白再解析。
    const d = new Date(rawTs.replace(/\s+:/g, ':').replace(/\s+/g, ' ').trim().replace(' ', 'T') + 'Z');
    const ts = isNaN(d.getTime()) ? now.toISOString() : d.toISOString();
    const call = g(ci, 'call').toUpperCase();
    /* 报文里的 band 是兆赫数值（20m=14、15m=21），入库前统一成米波名，
     * 否则同一波段会和 spot 侧的 20m/15m 被当成两个波段。 */
    const rawBand = g(ci, 'band');
    const band = normalizeBand(rawBand) || rawBand;
    const mode = g(ci, 'mode');
    // DXLog 原生格式用 <stationid> 表示操作台呼号（语义同 N1MM 的 StationName）。
    const stationName = g(ci, 'StationName') || g(ci, 'stationid');
    const computerName = g(ci, 'ComputerName');
    const radioName = g(ci, 'RadioName');
    const radioNr = g(ci, 'radionr');
    /* 计算机标识可能是 ComputerName，也可能只有 StationName（N1MM 单机部署
     * 常见）；ContactInfo 不一定带 RadioName/RadioNr，RadioInfo 才带，
     * 识别层按 UDP 源把两类报文关联起来，不要求单条报文信息齐全。 */
    const resolved = typeof meta.resolveSeat === 'function'
        ? meta.resolveSeat({
            station: meta.station,
            computerName,
            radioName,
            radioNr,
            ip: meta.ip,
            port: meta.port,
            stationName
        })
        : null;
    const instance = resolved ? resolved.instance : seat.stationKeyFrom({
        station: meta.station,
        stationName,
        radioName,
        ip: meta.ip
    });
    // N1MM 的 ID 只在单实例内唯一；多台独立 N1MM 会撞主键，必须加实例命名空间。
    // 缺 ID 时仍用可重复计算的原始键，保证重发不会新增一行。
    // DXLog 原生格式没有 ID，用行号 qsoid（其 contactdelete 也按 qsoid 删除），
    // 再退到官方文档承诺"永不重复"的 guid。
    const rawId = g(ci, 'ID') || g(ci, 'qsoid') || g(ci, 'guid') || [call, ts, rawBand, mode].join('|');
    /* 报文来源：N1MM 写 <app>N1MM</app>，TR4W 写 <app>TR4W</app>，
     * DXLog 原生格式用 <logger>DXLog vX</logger> 且没有 app。 */
    const source = g(ci, 'app') || g(ci, 'logger');
    /* DXLog 原生格式把交换分节放在 exch1..exch4（N1MM 格式里这些字段恒空，
     * 完整交换只出现在 CabrilloString），这里拼回一个可读的 exchange。 */
    const exchParts = [g(ci, 'exch1'), g(ci, 'exch2'), g(ci, 'exch3'), g(ci, 'exch4')].filter(Boolean);
    const qso = {
        type: 'qso',
        source,
        n1mmId: seat.namespaceId(instance, rawId),
        instance,
        rawId,
        ts,
        mycall: g(ci, 'mycall'),
        operator: g(ci, 'operator'),
        call,
        band,
        freqKhz: toKhz(g(ci, 'rxfreq')),
        mode,
        rstSnt: g(ci, 'snt'),
        rstRcv: g(ci, 'rcv'),
        exchange: g(ci, 'exchange1') || exchParts.join(' ') || g(ci, 'section') || g(ci, 'zone') || g(ci, 'rcvnr'),
        grid,
        country: g(ci, 'countryprefix'),
        continent: g(ci, 'continent'),
        zone: g(ci, 'zone'),
        points: parseInt(g(ci, 'points'), 10) || 0,
        isMult: m > 0,
        /* N1MM 原生字段 IsRunQSO：1=跑分（Run），0=找分（S&P）。报文里是 "0"/"1"，
         * 个别版本也可能写 "true"/"false"，统一归一成整数 1/0 供 OP Competition 区分调用。
         * DXLog 原生格式对应字段是小写 runqso（布尔字面量）。 */
        isRun: (g(ci, 'IsRunQSO') === '1' || isTrue(g(ci, 'IsRunQSO')) || isTrue(g(ci, 'runqso'))) ? 1 : 0,
        /* N1MM 原生 IsBusted：1=该 QSO 判废（不参与成绩/重复统计）。
         * DXLog 原生用 xqso=True 标记多/重复，TR4W 用 IsClaimedQso=0 标记 skipped/X-QSO；
         * 三者语义一致，统一归并为判废。 */
        isBusted: (g(ci, 'IsBusted') === '1' || isTrue(g(ci, 'IsBusted')) || isTrue(g(ci, 'xqso')) ||
            (g(ci, 'IsClaimedQso') !== '' && g(ci, 'IsClaimedQso') !== '1' && !isTrue(g(ci, 'IsClaimedQso')))) ? 1 : 0,
        contest: g(ci, 'contestname'),
        radioNr: g(ci, 'radionr'),
        stationName,
        computerName,
        radioName,
        seatRule: resolved ? resolved.rule : 'legacy',
        seatIdentity: resolved ? resolved.identity : '',
        lat: ll ? ll.lat : null,
        lon: ll ? ll.lon : null,
        /* 交换网格自带的位置在解析时就标好来源与精度，入库一次到位，
         * 不必等降级链再回写；4 位网格算近似，6 位算精确。 */
        coordSource: ll ? 'grid' : null,
        coordAccuracy: ll ? gridAccuracy(grid) : null
    };
    return qso.call ? qso : null;
}

function parseDelete(payload, meta = {}) {
    const cd = root(payload, 'contactdelete');
    if (!cd) return null;
    // DXLog 原生格式的删除包只带 qsoid（没有 call），必须一起作为定位键。
    const rawId = g(cd, 'ID') || g(cd, 'qsoid');
    const call = g(cd, 'call').toUpperCase();
    if (!rawId && !call) return null;
    const timestamp = g(cd, 'timestamp');
    const stationName = g(cd, 'StationName');
    const computerName = g(cd, 'ComputerName');
    const radioName = g(cd, 'RadioName');
    const radioNr = g(cd, 'radionr');
    const resolved = typeof meta.resolveSeat === 'function'
        ? meta.resolveSeat({
            station: meta.station,
            computerName,
            radioName,
            radioNr,
            ip: meta.ip,
            port: meta.port,
            stationName
        })
        : null;
    const instance = resolved ? resolved.instance : seat.stationKeyFrom({
        station: meta.station,
        stationName,
        radioName,
        ip: meta.ip
    });
    const id = rawId ? seat.namespaceId(instance, rawId) : '';
    return {
        id,
        rawId,
        instance,
        call,
        timestamp,
        qso: {type: 'qsoDelete', n1mmId: id, call: call.replace(/'/g, "''")}
    };
}

function parseRadio(payload, now = new Date(), meta = {}) {
    const ri = root(payload, 'RadioInfo');
    if (!ri) return null;
    /* DXLog 的 RadioInfo 用 <Station> 表示电台号（如 STN1），没有标准 StationName；
     * N1MM/TR4W 两者皆有可能，取值时按标准名优先。 */
    const stationName = g(ri, 'StationName') || g(ri, 'Station');
    const radioNr = g(ri, 'RadioNr');
    const computerName = g(ri, 'ComputerName');
    const radioName = g(ri, 'RadioName');
    const source = g(ri, 'app');
    const resolved = typeof meta.resolveSeat === 'function'
        ? meta.resolveSeat({
            station: meta.station,
            computerName,
            radioName,
            radioNr,
            ip: meta.ip,
            port: meta.port,
            stationName
        })
        : null;
    const instance = resolved ? resolved.instance : seat.stationKeyFrom({
        station: meta.station,
        stationName,
        radioName,
        ip: meta.ip
    });
    const radio = {
        type: 'radio',
        source,
        ts: now.toISOString(),
        seat: resolved ? resolved.seatKey : seat.seatKeyFrom(instance, radioNr),
        seatRule: resolved ? resolved.rule : 'legacy',
        seatIdentity: resolved ? resolved.identity : '',
        instance,
        radioNr,
        freqKhz: toKhz(g(ri, 'Freq')),
        txFreqKhz: toKhz(g(ri, 'TXFreq')),
        mode: g(ri, 'Mode'),
        opCall: g(ri, 'OpCall'),
        isRunning: isTrue(g(ri, 'IsRunning')),
        isTransmitting: isTrue(g(ri, 'IsTransmitting')),
        isSplit: isTrue(g(ri, 'IsSplit')),
        activeRadioNr: g(ri, 'ActiveRadioNr'),
        /* FunctionKeyCaption 是 F 键宏标题（如 "F1 Cq"），N1MM 报文里可能夹带 <font> 标签，
         * 入库前剥掉标签只留可见文本，避免污染 JSON 与前端渲染。 */
        functionKeyCaption: g(ri, 'FunctionKeyCaption').replace(/<[^>]*>/g, '').trim(),
        radioName: resolved ? resolved.evidence.radioName : radioName,
        computerName: resolved ? resolved.evidence.computerName : computerName,
        stationName,
        /* DXLog 特有：Technique=SO1R/SO2R/SO2V、StationType=HQ/FIELD，
         * 可作为无 <class> 报文来源的运行模式旁证，标准 N1MM 无此字段。 */
        technique: g(ri, 'Technique'),
        stationType: g(ri, 'StationType')
    };
    return radio;
}

function parseScore(payload, now = new Date()) {
    const dr = root(payload, 'dynamicresults');
    if (!dr) return null;
    const arr = v => Array.isArray(v) ? v : (v ? [v] : []);
    const breakdowns = arr(root(dr, 'breakdown'));
    /* 只取 band=total / mode=ALL 的汇总项。字段名按 N1MM 实际报文：
     * 点数标签是单数 <point>，不是 <points>；乘数总量由 zone 与 country
     * 两个 type 相加（CQWW 的 26 分区 + 28 国家 = 54），取第一条会少一半。 */
    const totalEntries = key => {
        const out = [];
        for (const bd of breakdowns) {
            if (!bd || typeof bd !== 'object') continue;
            for (const e of arr(root(bd, key))) {
                if (e && e.$ && String(e.$.band).toLowerCase() === 'total' &&
                    String(e.$.mode).toUpperCase() === 'ALL') {
                    out.push(e);
                }
            }
        }
        return out;
    };
    const sumOf = list => list.reduce((sum, e) => sum + (parseInt(e._, 10) || 0), 0);
    const totalOf = key => {
        const entries = totalEntries(key);
        const plain = entries.filter(e => !e.$.type);
        return sumOf(plain.length ? plain : entries);
    };
    const pointEntries = () => {
        const singular = totalEntries('point');
        return singular.length ? singular : totalEntries('points');
    };
    return {
        type: 'score',
        // N1MM/TR4W 用 <app>，TR4W 的分数包实测为 <soft>，一并标源。
        source: g(dr, 'app') || g(dr, 'soft'),
        ts: now.toISOString(),
        contest: String(first(root(dr, 'contest')) || ''),
        qsos: totalOf('qso'),
        mults: totalOf('mult'),
        points: sumOf(pointEntries()),
        score: parseFloat(first(root(dr, 'score'))) || 0
    };
}

/**
 * 统一入口：把任意一包 N1MM 数据归一化成同一套事件结构。
 * UDP 与 HTTP 两条输入都走这里，避免两份解析器。
 */
function normalize(payload, now = new Date(), meta = {}) {
    // 组别声明可能单独一包，也可能夹在别的报文里，两种都要能拿到。
    const declared = parseContestClass(payload);
    const result = normalizeKnown(payload, now, meta);
    if (declared) {
        result.contestClass = declared;
        if (result.kind === 'unknown') {
            result.kind = 'class';
            result.event = Object.assign({type: 'class', ts: now.toISOString()}, declared);
            delete result.error;
        }
    }
    return result;
}

function normalizeKnown(payload, now, meta) {
    const route = routeContact(payload);
    if (route === 'contactdelete') {
        const removed = parseDelete(payload, meta);
        return removed ? {kind: 'delete', event: removed} : {kind: 'unknown', error: 'empty-delete'};
    }
    if (route) {
        const qso = parseContact(payload, now, meta);
        return qso ? {kind: 'qso', event: qso} : {kind: 'unknown', error: 'empty-contact'};
    }
    const radio = parseRadio(payload, now, meta);
    if (radio) return {kind: 'radio', event: radio};
    const score = parseScore(payload, now);
    if (score) return {kind: 'score', event: score};
    return {kind: 'unknown', error: 'unrecognized-packet'};
}

module.exports = {
    first, g, root, toKhz, routeContact, parseContact, parseDelete, parseRadio, parseScore,
    parseContestClass, normalize
};
