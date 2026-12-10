'use strict';
/**
 * 版本号解析与比较（够用即可，不引第三方依赖）。
 *
 * 更新检查要回答「有没有新版」，而 tag 的写法五花八门：`v0.2.0`、`0.2.0`、
 * `0.2.0-rc.1`、`0.2.0+build.7`。直接比字符串会把 0.10.0 判成比 0.2.0 小，
 * 所以这里按 semver §11 实现：数字段按数值比，预发布段排在同号正式版之前。
 */

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/;

/** 解析成 {major, minor, patch, prerelease: []}；认不出来返回 null。 */
function parse(version) {
    const match = VERSION_RE.exec(String(version == null ? '' : version).trim());
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        prerelease: match[4] ? match[4].split('.') : []
    };
}

/** 预发布标识符比较：纯数字按数值，其余按字典序，数字段永远小于字母段。 */
function compareIdentifier(a, b) {
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) return Number(a) - Number(b) || 0;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a < b ? -1 : (a > b ? 1 : 0);
}

/** 两个版本号比较，返回 -1/0/1；任一无法解析时返回 null 交给调用方判断。 */
function compare(left, right) {
    const a = parse(left);
    const b = parse(right);
    if (!a || !b) return null;
    for (const key of ['major', 'minor', 'patch']) {
        if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
    }
    // 有预发布段的排在无预发布段的后面（semver 语义：1.0.0-rc.1 < 1.0.0）。
    if (a.prerelease.length !== b.prerelease.length) {
        return a.prerelease.length ? -1 : 1;
    }
    for (let i = 0; i < a.prerelease.length; i += 1) {
        const delta = compareIdentifier(a.prerelease[i], b.prerelease[i]);
        if (delta) return delta < 0 ? -1 : 1;
    }
    return 0;
}

/** candidate 是否比 current 更新（含版本写错、无法解析时一律算「没有更新」）。 */
function isNewer(candidate, current) {
    const result = compare(candidate, current);
    return result !== null && result > 0;
}

/** 是否预发布版本（稳定通道要跳过 -rc/-beta 这类 tag）。 */
function isPrerelease(version) {
    const parsed = parse(version);
    return Boolean(parsed && parsed.prerelease.length);
}

module.exports = {parse, compare, isNewer, isPrerelease};
