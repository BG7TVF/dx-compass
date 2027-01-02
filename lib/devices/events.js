'use strict';

/**
 * 设备事件的主动出口。
 *
 * `commands.execute` 的返回体只能由 HTTP 响应或 board-link tick 带出去，而
 * 「回读确认」是命令**之后**才发生的事：联动没有响应可等，页面也就只能靠下一次
 * 快照轮询去猜。flow 里的广播节点在启动后的第一轮 tick 把 `node.send` 注册进来，
 * lib 在 markSwitchVerified 那一刻直接推一条，前端不必等轮询。
 *
 * 没有注册时静默丢弃：单元测试与独立脚本不会因为缺 flow 而报错。
 */
let sink = null;

function setSink(fn) {
    sink = typeof fn === 'function' ? fn : null;
}

function emit(payload) {
    if (!sink || !payload || typeof payload !== 'object') return false;
    try {
        sink(payload);
        return true;
    } catch (error) {
        // 广播失败只是页面晚一点看到，不能把设备链路带崩。
        return false;
    }
}

function resetForTests() {
    sink = null;
}

module.exports = {setSink, emit, resetForTests};
