/**
 * 联动结论的渲染口径（纯函数，不碰 DOM）。
 *
 * 服务端在 `switch-verified` / `band-link-tick` 广播里直接带上结论需要的一切
 * （目标天线名、acked、拒绝原因、波段），页面收到即可渲染提示，不必等下一次
 * 3 秒快照——这正是「绿字比 verified 晚 2.5 秒」「拒绝轮页面什么都不显示」的根因。
 * 抽成纯函数是为了能在浏览器/Node 里单独验：同一份口径，页面与用例都读它。
 */

/** 联动「不动手」且必须让操作员看见的结论。 */
export const LINK_REJECT_REASONS = ['no-antenna', 'occupied', 'ambiguous'];

function label(t, reason) {
    const key = 'op.station.reason.' + reason;
    const value = typeof t === 'function' ? t(key) : key;
    return value === key ? String(reason || '') : value;
}

/** 拒绝结论 → 天线区黄字（带波段），不是拒绝就返回 null。 */
export function rejectNotice(t, last) {
    const reason = String((last && last.reason) || '');
    if (!LINK_REJECT_REASONS.includes(reason)) return null;
    /* 去重键跟结论时间走：同一条结论（含快照回放）只提示一次，不刷屏。 */
    const band = last && last.band ? String(last.band).toUpperCase() + ' ' : '';
    return {
        text: band + label(t, reason),
        level: 'warn',
        kind: 'link',
        key: reason + '|' + String((last && last.ts) || '')
    };
}

/** 切换确认 → 绿字。acked=true 才写「设备已回执」，否则写「回读已确认」。 */
export function successNotice(t, info) {
    const source = info || {};
    const name = String(source.antenna_name || source.antenna_id || '');
    if (!name) return null;
    const key = source.acked === true
        ? 'op.device.commandConfirmedSwitch' : 'op.device.switchConfirmedReadback';
    return {text: t(key, {ant: name}), level: 'good', kind: 'switch'};
}

/**
 * 一条 WS 广播 → 该画什么。返回 `{notice, followAntenna, seat}`：
 *   - `switch-verified`：立即出绿字（不等快照）；
 *   - `band-link-tick` + 拒绝结论：立即出黄字；
 *   - `band-link-tick` + 已下发：记下目标天线，供切换器高亮补刷。
 */
export function linkNoticeForMessage(t, message) {
    const info = message && typeof message === 'object' ? message : {};
    const out = {notice: null, followAntenna: '', seat: String(info.seat || '')};
    if (info.action === 'switch-verified' && info.antenna_id) {
        out.notice = successNotice(t, info);
        out.followAntenna = String(info.antenna_name || info.antenna_id);
        return out;
    }
    if (info.action === 'band-link-tick') {
        if (info.switch_follow_up && info.antenna_id) {
            out.followAntenna = String(info.antenna_name || info.antenna_id);
        }
        out.notice = rejectNotice(t, info.last);
    }
    return out;
}

/**
 * 切换成功的唯一文案入口（手动点击与频率联动共用）。
 *
 * 能拿到「原天线」时写成「已从 {from} 切换到 {to}」，操作员一眼看出从哪副切到哪副；
 * 拿不到（页面刚打开、首次切换、原天线不在本波段可达集里）退回「已切换到 {to}」，
 * 不编造来源。分档口径不变：`acked === true` 才写「设备已回执」。
 */
export function successText(t, info) {
    const source = info || {};
    const to = String(source.to || '');
    const from = String(source.from || '');
    const acked = source.acked === true;
    if (!to) return t('op.device.commandConfirmed');
    if (from && from !== to) {
        return t(acked ? 'op.device.switchFromAcked' : 'op.device.switchFromReadback',
            {from, to});
    }
    return t(acked ? 'op.device.commandConfirmedSwitch' : 'op.device.switchConfirmedReadback',
        {ant: to});
}

/** 结论行里「真的切了天线」的三类原因。 */
export const LINK_SWITCH_REASONS = ['single-band', 'only', 'preferred'];

/**
 * 切换结论行：`{原天线} → {目标天线}`。
 *
 * 目标天线名本身已含波段（现场就是「80M V」），过去还在前面拼一次 `band`，
 * 于是出现「切到单频段天线 80M → 80M V」：波段重复、而且完全没有原天线。
 * 原天线未知（首次、刚开页面、上一条没留来源）时降级成「切换到 {目标}」，
 * 不编造来源；来源与目标同一副也不写「A → A」。
 */
export function linkSwitchLine(t, last) {
    const source = last || {};
    const to = String(source.antenna_name || source.antenna_id || '');
    const from = String(source.from_antenna_name || source.from_antenna_id || '');
    if (from && to && from !== to) return from + ' → ' + to;
    return to ? t('op.station.linkSwitchTo', {ant: to}) : '';
}

/** 「设备已回执」档的保鲜期：这段时间内不许被「（回读已确认）」改写。
 *
 * 手动点击时 ACK 与回读确认几乎同时到（实测 0.36s 先出「（设备已回执）」、
 * 0.47s 被改写成「（回读已确认）」），同一句话在 0.1 秒内换两套说法，
 * 操作员看到的是闪烁而不是结论。联动不追踪 ACK（`opts.auto`），只会走回读档，
 * 所以这条只影响手动路径。
 */
export const ACK_TIER_HOLD_MS = 1500;

/** 同一副天线的成功提示：ACK 档在保鲜期内不接受回读档的降级改写。 */
export function nextSuccessNotice(prev, candidate) {
    if (!candidate) return prev || null;
    const prevAcked = !!(prev && prev.kind === 'switch' && prev.level === 'good' && prev.acked === true);
    const nextAcked = candidate.acked === true;
    const prevAt = Number(prev && prev.at) || 0;
    const at = Number(candidate.at) || 0;
    if (prevAcked && !nextAcked && at >= prevAt && at - prevAt < ACK_TIER_HOLD_MS) return prev;
    return candidate;
}

/**
 * 波段拦截的两种语义，不能混成一句：
 *   - 操作员点了某一副天线 → 只说这副天线支不支持该波段；
 *   - 没有候选天线（联动/整波段） → 才说「该波段没有可用天线」。
 * 过去两者拼在一起（「该波段没有可用天线，未下发 · 该天线不支持 6m…」），
 * 前半句否定整个波段、后半句只否定一副天线，读起来自相矛盾。
 */
export function bandBlockedMessage(t, opts) {
    const note = String((opts && opts.note) || '').replace(/^\s*·\s*/, '').trim();
    if (opts && opts.antenna === true) {
        return note || t('op.device.antennaBandBlocked');
    }
    return t('op.device.bandBlocked') + (note ? ' · ' + note : '');
}
