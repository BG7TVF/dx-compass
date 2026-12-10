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

/**
 * 启动一次页面内安装。服务端只跑仓库自带的 scripts/apply-update.sh，
 * 这里唯一能传的就是 confirm —— 少了它后端直接回 400，防止误触发。
 * Input: options {transport, confirm = true, timeoutMs, signal}。
 * Output: {ok, started, job, unit} 或 {ok: false, error}。
 */
export async function startUpdateInstall(options = {}) {
    const {transport = defaultTransport, confirm = true, timeoutMs = 20000, ...rest} = options;
    return transport.postJson('/api/update/apply', {confirm}, {timeoutMs, ...rest});
}

/**
 * 安装进度。用 POST 而非 GET：响应含安装日志与绝对路径，必须留在管理员会话内。
 * 服务重启后请求会先失败几次，调用方要能把「连不上」和「服务端报错」区分开。
 * Output: {ok, status, phase, phaseAgeMs, from, to, message, log[], environment}。
 */
export async function getUpdateProgress(options = {}) {
    const {transport = defaultTransport, timeoutMs = 8000, ...rest} = options;
    return transport.postJson('/api/update/progress', {}, {timeoutMs, ...rest});
}

/** 回滚到上次更新记录的 commit；目标由服务端记录，前端不能指定版本。 */
export async function startUpdateRollback(options = {}) {
    const {transport = defaultTransport, confirm = true, timeoutMs = 20000, ...rest} = options;
    return transport.postJson('/api/update/rollback', {confirm}, {timeoutMs, ...rest});
}

const PHASES = ['prepare', 'backup', 'fetch', 'reset', 'install', 'verify'];

/** phase -> 文案键；null 表示还没有任务。 */
export function updatePhaseKey(phase) {
    if (!phase) return 'idle';
    if (phase === 'done' || phase === 'failed') return phase;
    return PHASES.includes(phase) ? phase : 'prepare';
}
