'use strict';

/**
 * 本地 COM 直连的能力探测（§5.8）。
 *
 * serialport 是可选原生依赖：装不上或系统不支持时，只把「本地 COM」这一条
 * 传输方式关掉，MQTT / 网络 / Modbus-TCP 照常可用，平台不能因此启动失败。
 *
 * 端口枚举是异步的，快照却是同步构建的，因此这里维护一份带 TTL 的缓存：
 * 快照只读缓存，刷新由启动与轮询 tick 触发，界面上的「重新检测」按钮也走同一条路。
 */

/** 缓存有效期：枚举串口要开句柄，太频繁会拖慢系统。 */
const TTL_MS = 15000;

/** 加载失败的原因要能原样回显给用户，但不能因此抛到启动路径上。 */
function defaultLoad() {
    try {
        const mod = require('serialport');
        const SerialPort = mod && (mod.SerialPort || (mod.default && mod.default.SerialPort));
        if (!SerialPort || typeof SerialPort.list !== 'function') {
            return {available: false, error: 'serialport 未导出 SerialPort.list'};
        }
        return {available: true, SerialPort, error: ''};
    } catch (error) {
        return {available: false, error: (error && error.code) || String(error && error.message || error)};
    }
}

/** 只保留界面要的三样：路径、厂商标识、系统实例号（判断是不是原生串口）。 */
function normalizePort(port) {
    const path = String(port && (port.path || port.comName) || '').trim();
    if (!path) return null;
    return {
        path: path.slice(0, 120),
        manufacturer: String(port.manufacturer || '').slice(0, 60),
        pnp_id: String(port.pnpId || '').slice(0, 120)
    };
}

function createProbe(options) {
    const opts = options || {};
    const loadImpl = typeof opts.load === 'function' ? opts.load : defaultLoad;
    const clock = typeof opts.now === 'function' ? opts.now : (() => Date.now());
    let state = {attempted: false, available: false, error: '', ports: [], checked_at: 0, busy: null};

    /** 同步：给快照用。没探测过就先标记不可用，并顺手起一次枚举。 */
    function status() {
        if (!state.attempted) refresh();
        return {
            serial_available: state.available,
            // 枚举失败也要说得出来：模块装上了但系统列不出端口，同样是「本地 COM 不可用」的原因。
            serial_error: state.error,
            serial_ports: state.ports.slice(),
            serial_checked_at: state.checked_at || null
        };
    }

    /**
     * 异步刷新：加载失败只记一次原因；枚举失败保留上一次的端口表。
     * 加载判定是同步的，所以「不可用」这条路径不会把 busy 悬挂起来，
     * 否则一次失败之后 force 重测就永远拿回同一个旧结果。
     */
    function refresh(force) {
        if (state.busy) return state.busy;
        const at = clock();
        if (!force && state.attempted && at - state.checked_at < TTL_MS) return Promise.resolve(status());
        const loaded = loadImpl();
        state.attempted = true;
        if (!loaded || !loaded.available) {
            state.available = false;
            state.error = (loaded && loaded.error) || 'serialport 未安装';
            state.checked_at = clock();
            return Promise.resolve(status());
        }
        state.available = true;
        state.error = '';
        state.busy = Promise.resolve()
            .then(() => loaded.SerialPort.list())
            .then(list => {
                state.ports = (Array.isArray(list) ? list : [])
                    .map(normalizePort)
                    .filter(Boolean);
            }, error => {
                state.error = String(error && error.message || error).slice(0, 200);
            })
            .then(() => {
                state.checked_at = clock();
                state.busy = null;
                return status();
            });
        return state.busy;
    }

    /** 本机可用端口数，供「本地 COM 有口可用」这类判定与提示使用。 */
    function portCount() {
        return state.ports.length;
    }

    return {status, refresh, portCount, ttlMs: TTL_MS};
}

/** 进程级单例：整个平台只有一份串口能力视图。 */
const probe = createProbe({});

module.exports = Object.assign({}, probe, {createProbe, TTL_MS, loadSerial: defaultLoad});
