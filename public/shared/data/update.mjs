// 设置页「系统与备份」的更新检查仓储：只发请求，不碰 DOM。
import {getJson, postJson} from '../core/transport.mjs';

const defaultTransport = {getJson, postJson};

/**
 * 当前版本与上次检查结果；服务端不联网，所以给个短超时即可。
 * Input: options {transport, signal, timeoutMs}。
 * Output: {ok, current, channel, registry, update, lastCheck|null, cacheTtlMs, serverTime}。
 */
export async function getUpdateStatus(options = {}) {
    const {transport = defaultTransport, timeoutMs = 6000, ...rest} = options;
    return transport.getJson('/api/update/status', {timeoutMs, ...rest});
}

/**
 * 真正去上游问一次版本。服务端并发查 Gitee 镜像 / GitHub 真源 / npm 三个通道，
 * 单通道 8s 超时，所以这里的预算要留到 20s 以上，别让慢网络把请求掐掉。
 * Input: options {transport, force = true, signal, timeoutMs}。
 * Output: {ok, current, latest|null, hasUpdate, relation, channels[], update, checkedAt}。
 */
export async function checkForUpdate(options = {}) {
    const {transport = defaultTransport, force = true, timeoutMs = 25000, ...rest} = options;
    return transport.postJson('/api/update/check', {force}, {timeoutMs, ...rest});
}

/** 通道错误码 -> 稳定文案键；未知错误码原样回显，方便现场照日志排查。 */
export function channelErrorKey(error) {
    const code = String(error || '');
    if (['timeout', 'unreachable', 'not-found', 'bad-response', 'fetch-unavailable', 'not-published'].includes(code)) {
        return code;
    }
    return /^http-\d+$/.test(code) ? 'http' : 'other';
}
