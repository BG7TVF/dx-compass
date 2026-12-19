'use strict';

/**
 * ARRL LoTW 的机器上传（TQ8 签名 + 提交），照 Wavelog 的生产实现来做，
 * 但不依赖外部 TQSL 程序。
 *
 * 协议要点（逐条核对过 tqsllib/openssl_cert.cpp、Wavelog application/views/
 * interface/adif_export.php、Lotw.php::signlog 与 ARRL developer 页面）：
 *
 *   1. 签名是**裸 RSA PKCS#1 v1.5 over SHA-1**，不是 PKCS#7/CMS。
 *      tqsllib: EVP_SignInit(ctx, EVP_sha1())；Wavelog: openssl_sign(..., OPENSSL_ALGO_SHA1)；
 *      ARRL 文档给的自检命令是 `openssl dgst -sha1 -verify`。
 *      Node 侧等价写法就是 crypto.createSign('RSA-SHA1')。
 *   2. 被签名的原文 = 台站字段值 + QSO 字段值按**固定顺序**直接拼接（无分隔符），
 *      空值跳过，最后整体大写。顺序是 tqsllib 的字段表（字母序），不是文件里字段的书写顺序。
 *      LoTW 服务端是从文件里的 tSTATION/tCONTACT 重建这段原文再验签的，
 *      所以「我们写出什么就签什么」即可自洽，未使用的字段（US_PARK 等）直接不写。
 *   3. 签名 base64 每 64 字符折一行且**末行也带换行**，
 *      <SIGN_LOTW_V2.0:n:6> 里的 n = len + floor(len/64) + 1（1024 位密钥 = 175）。
 *   4. 上传 = POST https://lotw.arrl.org/lotw/upload，multipart 只有一个字段 `upfile`
 *      （*.tq8，application/octet-stream），内容是整个 TQ8 文本的 gzip。
 *      载荷自带签名 = 自鉴权，不需要 LoTW 账号口令。
 *   5. 结果只看响应体里的 HTML 注释 `<!-- .UPL. accepted|rejected -->`
 *      与 `<!-- .UPLMESSAGE. ... -->`；HTTP 200 本身不代表成功，
 *      而且**没有逐条回执**——一次上传整批要么收要么拒。
 *      （Wavelog 把 UPLMESSAGE 丢了还照样把全部 QSO 标成已上传，这里不跟它错。）
 *
 * 证书：ARRL 网页导出的正式格式是 PKCS#12（.p12）。老导出用 RC2-40 加密，
 * OpenSSL 3 已经拒绝解析，node-forge 还能解，所以这里用 forge 读 p12，
 * 之后的签名交给 Node 自带 crypto（更快也更接近参考实现）。
 */

const crypto = require('crypto');
const zlib = require('zlib');
const forge = require('node-forge');

const http = require('./http.js');

const UPLOAD_URL = 'https://lotw.arrl.org/lotw/upload';
/* 与 tqsllib / Wavelog 完全一致的标识串（54 字节，服务端会看这个串）。 */
const TQSL_IDENT = 'TQSL V2.8.2 Lib: V2.6 Config: V11.34 AllowDupes: false';

/* X509Certificate.validFrom/validTo 是英文月份格式（"Dec 19 05:44:00 2026 GMT"），
 * 统一转成 ISO，前端再按界面语言显示月份，避免英文月份漏进中文界面。 */
function isoDate(value, fallback) {
    const stamp = Date.parse(String(value || ''));
    return Number.isFinite(stamp) ? new Date(stamp).toISOString() : fallback;
}

/* ARRL 把呼号/证书有效期/DXCC 塞在这些私有 OID 里（tqsllib 也是这么读的）。 */
const OID_CALLSIGN = '1.3.6.1.4.1.12348.1.1';
const OID_QSO_START = '1.3.6.1.4.1.12348.1.2';
const OID_QSO_END = '1.3.6.1.4.1.12348.1.3';
const OID_DXCC = '1.3.6.1.4.1.12348.1.4';

/* 签名原文的字段顺序（字母序 = tqsllib 的字段表）。 */
const STATION_FIELDS = ['AU_STATE', 'CA_PROVINCE', 'CN_PROVINCE', 'CQZ', 'FI_KUNTA',
    'GRIDSQUARE', 'IOTA', 'ITUZ', 'JA_CITY_GUN_KU', 'JA_PREFECTURE', 'RU_OBLAST',
    'US_COUNTY', 'US_STATE'];
const CONTACT_FIELDS = ['BAND', 'BAND_RX', 'CALL', 'FREQ', 'FREQ_RX', 'MODE',
    'PROP_MODE', 'QSO_DATE', 'QSO_TIME', 'SAT_NAME'];

/* 国家/地区 -> 该填哪个台站字段（LoTW 按 DXCC 决定要不要州/省/县）。 */
const DXCC_US = [6, 110, 291];
const DXCC_RU = [15, 54, 61, 125, 151];
const DXCC_FI = [5, 224];

function text(value) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f<>\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function upper(value) {
    return text(value).toUpperCase();
}

/** ADIF 字段：长度按 UTF-8 字节算（本模块产出的都是 ASCII，仍按字节数写）。 */
function field(name, value, eol) {
    const body = value == null ? '' : String(value);
    if (!body) return '';
    return '<' + name + ':' + Buffer.byteLength(body, 'utf8') + '>' + body + (eol === false ? '' : '\n');
}

/* ------------------------------------------------------------------ 证书导入 */

function bags(p12, oid) {
    try {
        const got = p12.getBags({bagType: oid});
        return (got && got[oid]) || [];
    } catch (e) {
        return [];
    }
}

/** 从已解析的证书对象里取 ARRL 私有 OID 的值。 */
function attrValue(cert, oid) {
    const rdns = [cert.subject, cert.issuer];
    for (const rdn of rdns) {
        if (!rdn || !Array.isArray(rdn.attributes)) continue;
        for (const a of rdn.attributes) {
            if (a.type !== oid) continue;
            const decoded = decodeAttributeValue(a.value);
            if (decoded) return decoded;
        }
    }
    return '';
}

/**
 * forge 只在 OID 是它认识的字段（CN/O…）时把值给成字符串；ARRL 这些私有 OID
 * 解出来是 ASN.1 的原始形态（value 是分片的字节串数组，或直接是 asn1 节点），
 * 所以必须自己拼，否则会拿到 "[object Object]"。
 */
function decodeAttributeValue(raw) {
    if (raw == null) return '';
    if (typeof raw === 'string') return raw;
    if (Buffer.isBuffer(raw)) return raw.toString('latin1');
    if (typeof raw.getBytes === 'function') return raw.getBytes();
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.value) ? raw.value : null);
    if (list) {
        let out = '';
        for (const chunk of list) {
            if (typeof chunk === 'string') out += chunk;
            else if (chunk && typeof chunk.getBytes === 'function') out += chunk.getBytes();
        }
        return out;
    }
    if (typeof raw.value === 'string') return raw.value;
    return String(raw);
}

/**
 * 读 PKCS#12（.p12）→ {certPem, keyPem, 元信息}。
 * @param {Buffer} buf 原始 p12 字节
 * @param {string} passphrase 导出时设的口令，没设就传空
 */
function importPkcs12(buf, passphrase) {
    if (!buf || !buf.length) return {ok: false, error: '证书文件为空'};
    if (buf.length > 256 * 1024) return {ok: false, error: '证书文件过大（>256KB），确认传的是 .p12 而不是别的文件'};
    let p12;
    const errs = [];
    /* ARRL 的「不设口令」导出仍带一个空口令的 MAC，forge 对 ''/null 是两种不同算法，
     * 所以按 原口令 → 空串 → null 依次试，取第一个能解开的。 */
    const candidates = [];
    const rawPass = passphrase == null ? '' : String(passphrase);
    for (const guess of [rawPass, '', null]) {
        if (!candidates.includes(guess)) candidates.push(guess);
    }
    for (const guess of candidates) {
        try {
            const asn1 = forge.asn1.fromDer(forge.util.createBuffer(buf.toString('binary')));
            p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, guess);
            break;
        } catch (e) {
            errs.push(String((e && e.message) || e));
            p12 = null;
        }
    }
    if (!p12) {
        const msg = errs[0] || 'unknown';
        if (/MAC could not be verified|bad password|decryption|invalid (?:padding|mac)|could not decrypt/i.test(msg)) {
            return {ok: false, error: '口令错误或文件不是 PKCS#12（LoTW 网页导出时若设了口令必须填对）：' + msg.slice(0, 100)};
        }
        return {ok: false, error: '无法解析 .p12：' + msg.slice(0, 160)};
    }
    const keyBag = bags(p12, forge.pki.oids.pkcs8ShroudedKeyBag)
        .concat(bags(p12, forge.pki.oids.keyBag)).find(b => b && b.key);
    const certBag = bags(p12, forge.pki.oids.certBag).find(b => b && b.cert);
    if (!keyBag) return {ok: false, error: '文件里没有私钥（这是别人的证书或只导出了公钥证书）'};
    if (!certBag) return {ok: false, error: '文件里没有 X.509 证书'};
    const cert = certBag.cert;
    const certPem = forge.pki.certificateToPem(cert);
    const keyPem = forge.pki.privateKeyToPem(keyBag.key);
    let serial = cert.serialNumber || '';
    let notBefore = cert.validity.notBefore ? cert.validity.notBefore.toISOString() : '';
    let notAfter = cert.validity.notAfter ? cert.validity.notAfter.toISOString() : '';
    try {
        const x509 = new crypto.X509Certificate(certPem);
        serial = x509.serialNumber || serial;
        notBefore = isoDate(x509.validFrom, notBefore);
        notAfter = isoDate(x509.validTo, notAfter);
    } catch (e) { /* forge 已给出可用值 */ }
    const cn = attrValue(cert, '2.5.4.3');
    return {
        ok: true,
        certPem,
        keyPem,
        callsign: upper(attrValue(cert, OID_CALLSIGN)) || upper(cn),
        serial,
        notBefore,
        notAfter,
        qsoStart: attrValue(cert, OID_QSO_START),
        qsoEnd: attrValue(cert, OID_QSO_END),
        dxcc: Number(attrValue(cert, OID_DXCC)) || 0,
        bits: cert.publicKey && cert.publicKey.n ? cert.publicKey.n.bitLength() : 0
    };
}

/**
 * 已存好的 PEM 束（证书 + 私钥）→ 同样的对象；用于启动时/状态页显示证书信息。
 * 口令不进内存常驻，所以只在导入时解一次 p12。
 */
function fromPemBundle(bundle) {
    const pem = String(bundle || '');
    const certMatch = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/;
    const keyMatch = /-----BEGIN (?:RSA |EC |)PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |)PRIVATE KEY-----/;
    const certPem = (certMatch.exec(pem) || [''])[0];
    const keyPem = (keyMatch.exec(pem) || [''])[0];
    if (!certPem || !keyPem) return null;
    let cert;
    try {
        cert = forge.pki.certificateFromPem(certPem);
    } catch (e) {
        return null;
    }
    let serial = cert.serialNumber || '';
    let notBefore = cert.validity.notBefore ? cert.validity.notBefore.toISOString() : '';
    let notAfter = cert.validity.notAfter ? cert.validity.notAfter.toISOString() : '';
    try {
        const x509 = new crypto.X509Certificate(certPem);
        serial = x509.serialNumber || serial;
        notBefore = isoDate(x509.validFrom, notBefore);
        notAfter = isoDate(x509.validTo, notAfter);
    } catch (e) { /* 用 forge 的值 */ }
    return {
        certPem,
        keyPem,
        callsign: upper(attrValue(cert, OID_CALLSIGN)) || upper(attrValue(cert, '2.5.4.3')),
        serial,
        notBefore,
        notAfter,
        qsoStart: attrValue(cert, OID_QSO_START),
        qsoEnd: attrValue(cert, OID_QSO_END),
        dxcc: Number(attrValue(cert, OID_DXCC)) || 0,
        bits: cert.publicKey && cert.publicKey.n ? cert.publicKey.n.bitLength() : 0
    };
}

/** 证书能不能用来上传（有效期 + 有没有私钥）。 */
function certUsable(info, nowMs) {
    const now = nowMs || Date.now();
    if (!info || !info.keyPem || !info.certPem) return {usable: false, reason: '未导入 LoTW 呼号证书（.p12）'};
    const until = Date.parse(String(info.notAfter || ''));
    if (Number.isFinite(until) && until < now) {
        return {usable: false, reason: '证书已于 ' + info.notAfter.slice(0, 10) + ' 过期，请到 lotw.arrl.org 重新导出'};
    }
    const from = Date.parse(String(info.notBefore || ''));
    if (Number.isFinite(from) && from - now > 86400000) {
        return {usable: false, reason: '证书尚未生效（' + info.notBefore.slice(0, 10) + ' 起）'};
    }
    return {usable: true, reason: ''};
}

/* ---------------------------------------------------------------- 签名原文 */

/**
 * 台站字段：值全部来自设置里的「LoTW 台站信息」，按 DXCC 决定哪些字段生效。
 * 注意 US_STATE / CA_PROVINCE 等要用 LoTW 认可的全名（不是 ADIF 的两字母码），
 * 我们写进文件什么就签什么，服务端只会原样比对，所以填错的后果是 LoTW 拒绝，
 * 而不是验签失败——错误信息照样能从 UPLMESSAGE 里读到。
 */
function stationFields(source) {
    const s = source || {};
    const dxcc = Number(s.dxcc) || 0;
    const state = upper(s.state);
    const county = upper(s.county);
    const out = {
        CALL: upper(s.callsign),
        DXCC: dxcc ? String(dxcc) : '',
        GRIDSQUARE: upper(s.gridsquare).slice(0, 10),
        CQZ: text(s.cqz),
        ITUZ: text(s.ituz),
        IOTA: upper(s.iota)
    };
    if (!state && !county) return out;
    if (DXCC_US.includes(dxcc)) {
        if (county) out.US_COUNTY = county;
        if (state) out.US_STATE = state;
    } else if (dxcc === 1) {
        if (state) out.CA_PROVINCE = state;
    } else if (dxcc === 318) {
        if (state) out.CN_PROVINCE = state;
    } else if (dxcc === 150) {
        if (state) out.AU_STATE = state;
    } else if (dxcc === 339) {
        if (county) out.JA_CITY_GUN_KU = county;
        if (state) out.JA_PREFECTURE = state;
    } else if (DXCC_FI.includes(dxcc)) {
        if (state) out.FI_KUNTA = state;
    } else if (DXCC_RU.includes(dxcc)) {
        if (state) out.RU_OBLAST = state;
    }
    return out;
}

/** 一条 QSO -> LoTW 的 tCONTACT 字段（值都已经是要写进文件的最终形态）。 */
function contactFields(row, adifLib, opts) {
    const when = adifLib.utcParts(row && row.timestamp);
    const khz = Number(row && row.freq_khz) || 0;
    const band = adifLib.adifBand(row && row.band, khz);
    const out = {
        CALL: upper(row && row.call),
        BAND: upper(band),
        /* LoTW 的 MODE 直接写 USB/LSB（TQSL 也是这么展开 SSB+SUBMODE 的）。 */
        MODE: (opts && opts.forceMode) || adifLib.adifMode(row && row.mode, band, khz)
    };
    if (when) {
        out.QSO_DATE = when.date.slice(0, 4) + '-' + when.date.slice(4, 6) + '-' + when.date.slice(6, 8);
        out.QSO_TIME = (when.hh + ':' + when.mm + ':' + (when.ss || '00')) + 'Z';
    }
    const freq = adifLib.freqMhz(khz);
    if (freq) out.FREQ = freq;
    const rxKhz = Number(row && row.rx_freq_khz) || 0;
    if (rxKhz) {
        const freqRx = adifLib.freqMhz(rxKhz);
        if (freqRx) out.FREQ_RX = freqRx;
        const bandRx = adifLib.adifBand(row && row.band_rx, rxKhz);
        if (bandRx) out.BAND_RX = upper(bandRx);
    }
    const prop = upper(row && row.prop_mode || (opts && opts.propMode));
    if (prop) out.PROP_MODE = prop;
    const sat = upper(row && row.sat_name || (opts && opts.satName));
    if (sat) out.SAT_NAME = sat;
    return out;
}

/** 拼接签名原文（台站字段在前，QSO 字段在后；整体大写）。 */
function signString(station, contact) {
    let s = '';
    for (const key of STATION_FIELDS) s += String((station && station[key]) || '');
    for (const key of CONTACT_FIELDS) s += String((contact && contact[key]) || '');
    return s.toUpperCase();
}

/** base64 每 64 字符折行，末行也带换行（LoTW 严格要求这个形态）。 */
function foldSignature(base64) {
    let folded = '';
    for (let i = 0; i < base64.length; i += 64) folded += base64.slice(i, i + 64) + '\n';
    return folded;
}

/** 折行后的声明长度：tqsllib 的 strlen + intdiv(strlen,64) + 1。 */
function foldedLength(base64) {
    return base64.length + Math.floor(base64.length / 64) + 1;
}

/** RSA-SHA1 签名 → 折行 base64。 */
function signOne(keyPem, plain) {
    const der = crypto.createSign('RSA-SHA1').update(plain, 'utf8').sign(keyPem);
    const b64 = der.toString('base64');
    return {b64, folded: foldSignature(b64), declared: foldedLength(b64)};
}

/* -------------------------------------------------------------------- TQ8 */

/** 证书 PEM 去掉 BEGIN/END 行，剩下的 base64 体（tCERT 记录里放的是这个）。 */
function certificateBody(certPem) {
    const lines = String(certPem).replace(/\r\n/g, '\n').split('\n');
    const keep = [];
    for (const line of lines) {
        if (line.indexOf('-----') === 0) continue;
        if (line.trim()) keep.push(line.trim());
    }
    return keep.join('\n');
}

/**
 * 组一份 .tq8 纯文本（上传前再 gzip）。
 * @param {object} o {cert:{certPem,keyPem}, station:{...字段}, contacts:[{row,fields,signString,sig}]}
 */
function buildTq8(o) {
    const opt = o || {};
    const cert = opt.cert || {};
    if (!cert.certPem || !cert.keyPem) throw new Error('缺少证书或私钥');
    const station = opt.station || {};
    const parts = [];
    parts.push(field('TQSL_IDENT', TQSL_IDENT));
    parts.push('\n');
    parts.push(field('Rec_Type', 'tCERT'));
    parts.push(field('CERT_UID', '1'));
    const body = certificateBody(cert.certPem);
    parts.push(field('CERTIFICATE', body + '\n'));
    parts.push('<eor>\n\n');
    parts.push(field('Rec_Type', 'tSTATION'));
    parts.push(field('STATION_UID', '1'));
    parts.push(field('CERT_UID', '1'));
    for (const key of ['CALL', 'DXCC', 'GRIDSQUARE', 'ITUZ', 'CQZ', 'IOTA']) {
        parts.push(field(key, station[key]));
    }
    for (const key of STATION_FIELDS) {
        if (key === 'GRIDSQUARE' || key === 'CQZ' || key === 'ITUZ' || key === 'IOTA') continue;
        parts.push(field(key, station[key]));
    }
    parts.push('\n<eor>\n\n');
    for (const item of opt.contacts || []) {
        const f = item.fields || {};
        parts.push(field('Rec_Type', 'tCONTACT'));
        parts.push(field('STATION_UID', '1'));
        /* 写进文件的日期/时间和签名里的形态不同：日期去掉短横线，时间去掉结尾的 Z
         * （Wavelog 也是这么做的——签的是 canonical 形式，文件里是 ADIF 形式）。 */
        for (const key of ['CALL', 'BAND', 'MODE', 'FREQ', 'FREQ_RX', 'PROP_MODE', 'SAT_NAME',
            'BAND_RX', 'QSO_DATE', 'QSO_TIME']) {
            let value = f[key];
            if (value && key === 'QSO_DATE') value = String(value).replace(/-/g, '');
            if (value && key === 'QSO_TIME') value = String(value).replace(/Z$/i, '');
            parts.push(field(key, value));
        }
        if (item.sig) {
            /* 声明串后紧跟签名体（Wavelog 的 print 里没有换行），折行的 base64 自身末行带 \n。 */
            parts.push('<SIGN_LOTW_V2.0:' + item.sig.declared + ':6>' + item.sig.folded);
            parts.push(field('SIGNDATA', item.signString));
        }
        parts.push('<eor>\n\n');
    }
    return parts.join('');
}

/**
 * 一批 QSO -> TQ8 文本。签名与写出的字段严格同源，杜绝「签了一份、发了另一份」。
 * @param {object} o {cert, station, rows, adifLib, adifOpts}
 * @returns {{tq8:string, contacts:Array, errors:Array}}
 */
function buildBatch(o) {
    const opt = o || {};
    const adifLib = opt.adifLib;
    const station = stationFields(opt.station);
    const contacts = [];
    const errors = [];
    for (const row of opt.rows || []) {
        const fields = contactFields(row, adifLib, opt.adifOpts || {});
        const plain = signString(station, fields);
        if (!fields.CALL || !fields.QSO_DATE || !fields.QSO_TIME || (!fields.BAND && !fields.FREQ)) {
            errors.push({id: row.id, error: '缺少呼号/日期/波段（LoTW 必需字段）'});
            continue;
        }
        let sig;
        try {
            sig = signOne(opt.cert && opt.cert.keyPem, plain);
        } catch (e) {
            errors.push({id: row.id, error: '签名失败：' + String((e && e.message) || e).slice(0, 120)});
            continue;
        }
        contacts.push({id: row.id, fields, signString: plain, sig});
    }
    const tq8 = buildTq8({cert: opt.cert, station, contacts});
    return {tq8, station, contacts, errors};
}

/* ------------------------------------------------------------------- 上传 */

/* 与 TQSL 一致的两条表达式（marker 大小写敏感，点匹配任意字符）。 */
const UPL_RE = /<!--\s*.UPL.\s*([^-]+?)\s*-->/;
const UPLMSG_RE = /<!--\s*.UPLMESSAGE.\s*([\s\S]+)\s*-->/;

/** 响应体 -> {accepted, status, message}；status 为空 = 没给出回执（不能当成功）。 */
function parseResponse(res) {
    const body = String((res && res.text) || '');
    const status = ((UPL_RE.exec(body) || [])[1] || '').trim();
    let message = ((UPLMSG_RE.exec(body) || [])[1] || '').replace(/\s+/g, ' ').trim();
    if (!message) {
        /* 有些拒绝页没有注释（ARRL 的限流页/维护页），退而求其次取可读文本。 */
        message = body.replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    message = message.slice(0, 300);
    return {
        accepted: /^accepted$/i.test(status),
        rejected: /^rejected$/i.test(status),
        status: status,
        message: message
    };
}

/**
 * 提交 .tq8。返回 {ok, accepted, rejected, status, message, error}。
 * 网络/HTTP 层错误一律留在 error 里交给上层重试，不抛异常。
 */
async function upload(o) {
    const opt = o || {};
    const url = opt.url || UPLOAD_URL;
    if (!/^(https|http):\/\//i.test(url)) return {ok: false, error: 'bad-url'};
    const callsign = upper(opt.callsign) || 'LOTW';
    const filename = callsign.replace(/[^A-Z0-9]+/gi, '-') + '-' +
        new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '') + '-dxcompass.tq8';
    let gz;
    try {
        gz = zlib.gzipSync(Buffer.from(String(opt.tq8 || ''), 'utf8'), {level: 9});
    } catch (e) {
        return {ok: false, error: 'gzip 失败：' + String((e && e.message) || e)};
    }
    const res = await http.request({
        url,
        timeoutMs: Math.min(120000, Math.max(20000, Number(opt.timeoutMs) || 90000)),
        files: {upfile: {filename, content: gz, type: 'application/octet-stream'}}
    });
    if (!res || res.status === 0) {
        return {ok: false, error: (res && res.error) || 'network down', retry: true};
    }
    const got = parseResponse(res);
    if (!got.status) {
        /* 没有 .UPL. 回执：可能是限流页、登录页或改版。按可重试处理，绝不标成功。 */
        return {
            ok: false, status: res.status, accepted: false, rejected: false,
            message: got.message, retry: true,
            error: 'LoTW 未返回上传回执（HTTP ' + res.status + '）：' + (got.message || '').slice(0, 140)
        };
    }
    if (got.accepted) return {ok: true, status: res.status, accepted: true, message: got.message, error: ''};
    return {
        ok: false, status: res.status, accepted: false, rejected: true, message: got.message,
        error: ('rejected: ' + (got.message || '')).slice(0, 300)
    };
}

module.exports = {
    UPLOAD_URL, TQSL_IDENT, STATION_FIELDS, CONTACT_FIELDS,
    importPkcs12, fromPemBundle, certUsable,
    stationFields, contactFields, signString, signOne, foldSignature, foldedLength,
    certificateBody, buildTq8, buildBatch, parseResponse, upload
};
