#!/usr/bin/env node
/**
 * S5 保底（呼号前缀 → DXCC 实体 → 离线参考点）数据快照构建脚本。
 *
 * 位置降级链里 S5 是最后一档：拿不到精确坐标时，用呼号前缀推出 DXCC 实体的
 * 参考点，保证地图上一定出点（并标记 approximate）。本脚本只产「快照」，运行时不联网：
 *   输入 1  GridTracker2 的 DXCC 参考点数据（resources/data/dxcc-base.json）
 *           —— 构建期一次性人工准备，需要本地有一份 GridTracker2 源码；脚本不会下载。
 *   输入 2  public/shared/dxcc/prefixes.mjs 的 ARRL 前缀表 + callsign.mjs 的
 *           resolveCall() —— 前缀→实体一律交给现网同一套解析器判定，
 *           绝不在此另写一套前缀规则（表里已含 3D2C、FT5W、VP8/G、KH8/S 等覆盖字头）。
 *   输出    public/shared/dxcc-centers.json（centers + prefixes），供
 *           lib/qsos/position.js 的 S5 分支读取。
 *
 * 消费口径：lib/qsos/position.js 匹配前会把呼号里的非字母数字字符全部剥掉，
 * 所以 prefixes 里的字头统一去掉斜杠（VP8/G → VP8G、KH8/S → KH8S），
 * 实体编号仍按带斜杠的原字头问 resolveCall 拿，保证判的是被覆盖的那个实体。
 *
 * 用法：
 *   node scripts/build-dxcc-centers.mjs
 *   node scripts/build-dxcc-centers.mjs --src <dxcc-base.json 路径>
 *
 * 幂等：重复运行覆盖写出同一份文件（fetched 取当天日期）。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PREFIX_ENTRIES} from '../public/shared/dxcc/prefixes.mjs';
import {resolveCall} from '../public/shared/dxcc/callsign.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT_FILE = path.join(ROOT, 'public', 'shared', 'dxcc-centers.json');
const ENTITIES_FILE = path.join(ROOT, 'public', 'shared', 'dxcc', 'entities.json');
/* GridTracker2 仓库里的参考点数据；本机一次性快照路径，可用 --src 覆盖。 */
const DEFAULT_SRC = 'C:/Users/BG7TV/AppData/Local/Temp/research/gt2/gridtracker2-main/resources/data/dxcc-base.json';
const SOURCE_LABEL = 'GridTracker2 resources/data/dxcc-base.json (gitlab.com/gridtracker.org/gridtracker2, MIT)' +
    ' + public/shared/dxcc 前缀表';
/* 参考点经纬度保留 4 位小数（约 11m），够地图用又不至于把浮点全精度塞进 JSON。 */
const DECIMALS = 4;
/* 拼呼号样本用的候选尾巴，逐个试，选不会让表里更长字头抢走匹配的那个。 */
const TAILS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');

function argValue(flag) {
    const index = process.argv.indexOf(flag);
    if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
    return '';
}

function round(value) {
    const factor = 10 ** DECIMALS;
    return Math.round(value * factor) / factor;
}

/** 与 lib/qsos/position.js 同一口径：字头只留字母数字，匹配前呼号也会这样归一。 */
function bareKey(prefix) {
    return String(prefix || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * centers：键为 ADIF 编号字符串，值 {name, lat, lon}。
 * 剔除：编号 <= 0、经纬度非有限数、经纬度同时为 0（GT2 这份快照里没有该实体几何）、
 *       deleted 为真的行。注意 GT2 每行都带 geo:"deleted"，那是几何数据的取数状态标记
 *       （本文件不含几何），不能当实体是否作废用，作废实体靠经纬度为 0 筛掉。
 */
function buildCenters(raw, stats) {
    const centers = new Map();
    for (const [key, item] of Object.entries(raw || {})) {
        const number = Number(item && item.dxcc);
        const lat = Number(item && item.lat);
        const lon = Number(item && item.lon);
        const reason = !item ? '空对象'
            : !(number > 0) ? '编号无效'
                : !Number.isFinite(lat) || !Number.isFinite(lon) ? '经纬度非有限数'
                    : item.deleted === true ? '已删除'
                        : lat === 0 && lon === 0 ? '经纬度为 0（无几何）'
                            : number !== Number(key) ? 'dxcc 与键不一致' : '';
        if (reason) {
            stats.dropped.push(`DXCC ${key}${item ? ' ' + item.name : ''}：${reason}`);
            continue;
        }
        centers.set(String(number), {
            name: String(item.name || item.aname || '').trim() || `DXCC ${number}`,
            lat: round(lat),
            lon: round(lon)
        });
    }
    return centers;
}

/** 表里出现过的全部字头（与 callsign.mjs 的 PREFIX_INDEX 同源：只取 prefixes 数组，保留原样含斜杠）。 */
function collectTokens() {
    const tokens = new Set();
    for (const entry of PREFIX_ENTRIES) {
        for (const prefix of entry.prefixes || []) {
            const token = String(prefix || '').trim().toUpperCase();
            if (token) tokens.add(token);
        }
    }
    return tokens;
}

/**
 * 给字头挑一条安全的尾巴凑成呼号样本，再交给 resolveCall 判定实体。
 * 不能用固定的 '0A'：VK / UA / ST / CE0 这类字头接上 0 之后会命中表里更长的
 * VK0 / UA0 / ST0 / CE0Y 等字头，判到别的实体上去。这里要求「表内没有任何更长
 * 字头以 token+tail 开头」，这样 resolveCall 命中的就正好是这个 token 本身。
 */
function pickTail(token, tokens) {
    const longer = [...tokens].filter(item => item.length > token.length);
    for (const tail of TAILS) {
        if (!longer.some(item => item.startsWith(token + tail))) return tail;
    }
    return TAILS[0];
}

/**
 * prefixes：{p, dxcc} 列表，按 p 长度倒序 + 字典序排列，消费方从头往后扫即可
 * 得到「最长前缀优先」；同 p 去重，只保留能在 centers 里查到参考点的条目。
 * 第二个返回值 overrideKeys 是「由带斜杠字头剥掉斜杠得来」的字头集合。
 */
function buildPrefixes(tokens, centers, stats) {
    /* 同一字头可被多个实体声明（VQ9 同时属于 Chagos / Aldabra / Desroches…），
       owners 只用于统计「被别的实体接管」，判定权仍然在 resolveCall。 */
    const owners = new Map();
    for (const entry of PREFIX_ENTRIES) {
        for (const prefix of entry.prefixes || []) {
            const token = String(prefix || '').trim().toUpperCase();
            if (!token) continue;
            if (!owners.has(token)) owners.set(token, new Set());
            owners.get(token).add(String(entry.dxcc));
        }
    }

    const rows = new Map();
    const overrideKeys = new Set();
    /* 长字头先建行，短字头（如 VP8）之后建行，长度倒序保证消费方先扫到长的那条。 */
    const ordered = [...tokens].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
    for (const token of ordered) {
        const resolved = resolveCall(token + pickTail(token, tokens));
        const dxcc = resolved && resolved.dxcc !== null && resolved.dxcc !== undefined
            ? String(resolved.dxcc) : '';
        if (!dxcc) {
            stats.unresolved.push(token);
            continue;
        }
        if (!centers.has(dxcc)) {
            /* 落到的实体没有参考点（多为已删除实体）：整条丢弃，让更短的字头兜底。 */
            stats.uncentered.push(`${token} → ${dxcc} ${resolved.country || ''}`.trim());
            continue;
        }
        if (!(owners.get(token) || new Set()).has(dxcc)) {
            stats.crossed.push(`${token} → ${dxcc} ${resolved.country || ''}`.trim());
        }
        const key = bareKey(token);
        const taken = rows.get(key);
        if (taken) {
            if (taken !== dxcc) stats.collisions.push(`${key}：保留 ${taken}，忽略 ${token} → ${dxcc}`);
            continue;
        }
        rows.set(key, dxcc);
        if (key !== token) {
            overrideKeys.add(key);
            stats.stripped.push(`${token} → ${key} (${dxcc} ${resolved.country || ''})`.trim());
        }
    }
    const list = [...rows.entries()].map(([p, dxcc]) => ({p, dxcc}))
        .sort((a, b) => b.p.length - a.p.length || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
    return [list, overrideKeys];
}

/**
 * 自检：把每条字头当成呼号开头（补 '9A'），按快照顺序模拟消费方的最长前缀匹配，
 * 再拿同一串文本去问 resolveCall，比对两边判出的实体。
 * 只接受一种偏差：resolveCall 判到的实体在 centers 里没有参考点（已删除 / 无几何），
 * 此时快照退回更短的字头，正是 S5「必出点」要的效果。
 * 由带斜杠字头剥掉斜杠得来的行（VP8G、KH8S…）按设计保留被覆盖的实体，不参与比对。
 */
function auditRows(rows, centers, overrideKeys, stats) {
    for (const row of rows) {
        if (overrideKeys.has(row.p)) continue;
        const sample = row.p + '9A';
        const hit = rows.find(item => sample.startsWith(item.p));
        if (!hit) {
            stats.shadowed.push(`${sample} 未命中任何字头`);
            continue;
        }
        if (hit.p !== row.p) stats.preempted.push(`${sample} 由更长字头 ${hit.p} 接管`);
        const resolved = resolveCall(sample);
        const dxcc = resolved && resolved.dxcc !== null && resolved.dxcc !== undefined
            ? String(resolved.dxcc) : '';
        if (dxcc === hit.dxcc) continue;
        if (!dxcc || centers.has(dxcc)) {
            stats.mismatch.push(`${sample} 快照=${hit.dxcc}(${centers.get(hit.dxcc).name}) ` +
                `resolveCall=${dxcc ? dxcc + ' ' + (resolved.country || '') : 'null'}`);
        } else {
            stats.fallbacks.push(`${sample} resolveCall→${dxcc}（无参考点）退回 ${hit.p} → ${hit.dxcc}`);
        }
    }
}

function localDate() {
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function main() {
    const srcArg = argValue('--src');
    const srcFile = path.resolve(srcArg || DEFAULT_SRC);
    let raw;
    try {
        raw = JSON.parse(await fs.readFile(srcFile, 'utf8'));
    } catch (error) {
        throw new Error(
            `读不到 GridTracker2 参考点数据：${srcFile}（${error && error.code ? error.code : error.message}）\n` +
            '  这是构建期一次性人工快照输入，脚本不会联网下载。请先在本地准备一份 GridTracker2 源码，\n' +
            '  例如：git clone https://gitlab.com/gridtracker.org/gridtracker2.git\n' +
            '  再用 --src 指向其中的 resources/data/dxcc-base.json。'
        );
    }

    const stats = {
        dropped: [], unresolved: [], uncentered: [], crossed: [], stripped: [],
        collisions: [], shadowed: [], preempted: [], fallbacks: [], mismatch: []
    };
    const centers = buildCenters(raw, stats);
    const tokens = collectTokens();
    const [prefixes, overrideKeys] = buildPrefixes(tokens, centers, stats);
    auditRows(prefixes, centers, overrideKeys, stats);

    /* 交叉核对（不改内容）：GT2 编号是否也在 ADIF 实体表里、有没有实体永远命中不到。 */
    const known = new Set((JSON.parse(await fs.readFile(ENTITIES_FILE, 'utf8')).entities || [])
        .map(item => String(item.dxcc)));
    const orphans = [...centers.keys()].filter(dxcc => !known.has(dxcc));
    const reachable = new Set(prefixes.map(row => row.dxcc));
    const isolated = [...centers.keys()].filter(dxcc => !reachable.has(dxcc));

    const payload = {
        source: SOURCE_LABEL,
        fetched: localDate(),
        note: 'S5 位置降级链的离线参考点快照：拿不到精确坐标时，先用 prefixes 做最长前缀匹配得到 DXCC 实体，' +
            '再用 centers 里该实体的参考点出点，并标记 approximate。prefixes 已按 p 长度倒序 + 字典序排列，' +
            '字头统一去掉斜杠（与 lib/qsos/position.js 的归一口径一致），实体编号取自 public/shared/dxcc ' +
            'resolveCall 的判定。本文件由 scripts/build-dxcc-centers.mjs 在构建期人工生成，运行时不自动下载。' +
            'GridTracker2 数据署名 Stephen Loomis (N0TTL) / Henry Forte (N2VFL), MIT。',
        centers: Object.fromEntries([...centers.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))),
        prefixes
    };

    await fs.mkdir(path.dirname(OUT_FILE), {recursive: true});
    await fs.writeFile(OUT_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');

    const bytes = Buffer.byteLength(JSON.stringify(payload));
    console.log(`[dxcc-centers] wrote ${path.relative(ROOT, OUT_FILE)}` +
        ` (${centers.size} centers / ${prefixes.length} prefixes / ${bytes} B)`);
    console.log(`[dxcc-centers] GridTracker2 实体 ${Object.keys(raw || {}).length} 条，` +
        `保留 ${centers.size} 条，剔除 ${stats.dropped.length} 条`);
    if (stats.dropped.length) console.log('  剔除明细：' + stats.dropped.join(' | '));
    console.log(`[dxcc-centers] 前缀字头 ${tokens.size} 个 → 产出 ${prefixes.length} 条` +
        `（解不出实体 ${stats.unresolved.length}，实体无参考点 ${stats.uncentered.length}，` +
        `去斜杠字头 ${stats.stripped.length}，同名冲突 ${stats.collisions.length}）`);
    if (stats.stripped.length) console.log('  去斜杠：' + stats.stripped.join(' | '));
    if (stats.collisions.length) console.log('  冲突明细：' + stats.collisions.join(' | '));
    if (stats.unresolved.length) console.log('  解不出实体的字头：' + stats.unresolved.join(','));
    if (stats.uncentered.length) console.log('  实体无参考点（丢弃字头）：' + stats.uncentered.join(' | '));
    if (stats.crossed.length) console.log(`  同字头被别的实体接管 ${stats.crossed.length} 条：` + stats.crossed.join(' | '));
    if (stats.shadowed.length) console.log(`  自检未命中 ${stats.shadowed.length} 条：` + stats.shadowed.join(' | '));
    if (stats.preempted.length) console.log(`  自检被更长字头接管 ${stats.preempted.length} 条：` + stats.preempted.slice(0, 12).join(' | '));
    if (stats.fallbacks.length) console.log(`  自检退回更短字头（原实体无参考点）${stats.fallbacks.length} 条：` +
        stats.fallbacks.slice(0, 12).join(' | '));
    if (stats.mismatch.length) console.log(`  自检与 resolveCall 真不一致 ${stats.mismatch.length} 条：` + stats.mismatch.join(' | '));
    if (orphans.length) console.log(`  注意：${orphans.length} 个参考点编号不在 entities.json 里：${orphans.join(',')}`);
    if (isolated.length) console.log(`  注意：${isolated.length} 个实体没有任何前缀指向（只能靠 S1–S4）：` +
        isolated.map(dxcc => `${dxcc} ${centers.get(dxcc).name}`).join(' | '));
    const longest = prefixes[0];
    if (longest) {
        console.log(`[dxcc-centers] 最长字头 ${longest.p}（${longest.p.length} 字符）→ ${centers.get(longest.dxcc).name}`);
    }
}

main().catch(error => {
    console.error('[dxcc-centers] ' + (error && error.message ? error.message : error));
    process.exitCode = 1;
});
