'use strict';

/**
 * 射频链路：端口派生、无向连线、TX 方向可达判定与配置校验。
 *
 * 与机械挂载（devices.parent_id）完全独立：
 *   - 机械关系决定“谁装在谁上”，单父、无环；
 *   - 射频关系是一根同轴线，存成无向边，方向由端口能力决定。
 *
 * 端口不单独建表：按设备类型默认值 + 实例配置即时派生。
 * 遍历一律用 BFS + visited 防重，不复用 parent 链。
 */

/* 与 model.js 同一口径：米波与厘米波都算合法波段标识（70cm 是常用波段）。 */
const BAND_PATTERN = /^\d{1,3}(?:m|cm)$/;
const PORT_KEY_PATTERN = /^[A-Za-z0-9:_-]{1,32}$/;
const MAX_PORT_COUNT = 16;

/**
 * 控制 / 状态端口：圆形，不参与 RF 连线，也不影响 TX 可达与互锁。
 * 只表达“这台设备有控制或遥测通道”，具体协议配置在设备属性的 config 里。
 */
const CONTROL_PORTS = {
    amp: [
        {key: 'keying', kind: 'control'},
        {key: 'status', kind: 'status'}
    ],
    swr: [
        {key: 'report', kind: 'control'},
        {key: 'status', kind: 'status'}
    ],
    switch: [
        {key: 'relay', kind: 'control'},
        {key: 'position', kind: 'status'}
    ],
    matrix: [
        {key: 'relay', kind: 'control'},
        {key: 'route', kind: 'status'}
    ],
    tower: [
        {key: 'relay', kind: 'control'},
        {key: 'limit', kind: 'status'}
    ],
    rotator: [
        {key: 'rotctld', kind: 'control'},
        {key: 'azimuth', kind: 'status'}
    ]
};

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function countOf(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    const int = Math.floor(n);
    if (int < 1) return 1;
    return int > MAX_PORT_COUNT ? MAX_PORT_COUNT : int;
}

/**
 * 切换器/矩阵的路数：型号定义优先（device.port_plan 由服务端统一派生），
 * 否则回落到配置里手填的值。端口派生与连线校验都只走这一个函数。
 */
function plannedCount(device, side, fallback) {
    const plan = device && device.port_plan;
    if (plan && plan.source === 'model' && Number.isFinite(Number(plan[side]))) {
        return countOf(plan[side], fallback);
    }
    const config = device && device.config && typeof device.config === 'object' ? device.config : {};
    return countOf(config[side + '_count'], fallback);
}

function bandList(device) {
    const raw = device && Array.isArray(device.bands) ? device.bands : [];
    return raw.map(band => String(band).toLowerCase()).filter(Boolean);
}

/**
 * 某台设备当前拥有的 RF 端口（方形，可连线）。
 *
 * 射频源（电台）只有 out；末端（天线）只有 in；串联环节 in/out 各一。
 * 分支设备的端口数由属性派生，端口含义按物理面板命名：
 *   - 切换器：in（电台侧的 COMMON）+ ant1…antN（天线侧）；
 *   - 矩阵：in1…inN + out1…outM；
 *   - 合路器：in:<band> ×N + out。
 */
function portsFor(device) {
    if (!device || !device.id) return [];
    const config = device.config && typeof device.config === 'object' ? device.config : {};
    switch (String(device.type || '').toLowerCase()) {
        case 'radio':
            return [{key: 'out', dir: 'out', role: 'out'}];
        case 'swr':
        case 'bpf':
        case 'amp':
        case 'tuner':
        case 'notch':
        case 'lna':
        case 'balun':
        case 'spd':
        case 'coupler':
            return [
                {key: 'in', dir: 'in', role: 'in'},
                {key: 'out', dir: 'out', role: 'out'}
            ];
        case 'antenna':
        case 'dummy':
            return [{key: 'in', dir: 'in', role: 'in'}];
        case 'switch': {
            const outputs = plannedCount(device, 'out', 2);
            const ports = [{key: 'in', dir: 'in', role: 'in'}];
            for (let i = 1; i <= outputs; i += 1) {
                ports.push({key: 'ant' + i, dir: 'out', role: 'out'});
            }
            return ports;
        }
        case 'matrix': {
            const inputs = plannedCount(device, 'in', 2);
            const outputs = plannedCount(device, 'out', 4);
            const ports = [];
            for (let i = 1; i <= inputs; i += 1) {
                ports.push({key: 'in' + i, dir: 'in', role: 'in'});
            }
            for (let i = 1; i <= outputs; i += 1) {
                ports.push({key: 'out' + i, dir: 'out', role: 'out'});
            }
            return ports;
        }
        case 'combiner': {
            const ports = bandList(device).map(band => ({
                key: 'in:' + band,
                dir: 'in',
                role: 'in',
                band
            }));
            ports.push({key: 'out', dir: 'out', role: 'out'});
            return ports;
        }
        case 'divider': {
            const outputs = countOf(config.out_count, 2);
            const ports = [{key: 'in', dir: 'in', role: 'in'}];
            for (let i = 1; i <= outputs; i += 1) {
                ports.push({key: 'out' + i, dir: 'out', role: 'out'});
            }
            return ports;
        }
        default:
            // 塔、旋转器与未知类型不接射频通路。
            return [];
    }
}

function controlPorts(device) {
    if (!device) return [];
    const type = String(device.type || '').toLowerCase();
    if (type === 'serial') {
        const config = device.config && typeof device.config === 'object' ? device.config : {};
        const count = countOf(config.port_count, 4);
        const ports = [{key: 'net', kind: 'control'}];
        for (let i = 1; i <= count; i += 1) {
            ports.push({key: 'serial' + i, kind: 'control'});
        }
        return ports;
    }
    return (CONTROL_PORTS[type] || []).map(port => Object.assign({}, port));
}

function controlPortMap(devices) {
    const map = {};
    for (const device of devices || []) {
        if (!device || !device.id) continue;
        const ports = controlPorts(device);
        if (ports.length) map[device.id] = ports;
    }
    return map;
}

function portMap(devices) {
    const map = {};
    for (const device of devices || []) {
        if (!device || !device.id) continue;
        map[device.id] = portsFor(device);
    }
    return map;
}

function findPort(device, key) {
    const want = text(key);
    return portsFor(device).find(port => port.key === want) || null;
}

function canEnter(port) {
    return !!port && port.dir !== 'out';
}

function canLeave(port) {
    return !!port && port.dir !== 'in';
}

function deviceAllowsBand(device, band) {
    const bands = bandList(device);
    if (!band || !bands.length) return true;
    return bands.includes(String(band).toLowerCase());
}

/**
 * 图结构：邻接表按 (device, port) 建，孤立/失效连线单独收集。
 */
function graphOf(devices, links) {
    const byId = new Map();
    for (const device of devices || []) {
        if (device && device.id) byId.set(device.id, device);
    }
    const portMaps = new Map();
    for (const [id, device] of byId) {
        const map = new Map();
        for (const port of portsFor(device)) map.set(port.key, port);
        portMaps.set(id, map);
    }
    const adjacency = new Map();
    const orphans = [];
    const push = (deviceId, portKey, other) => {
        const key = deviceId + '\u0000' + portKey;
        if (!adjacency.has(key)) adjacency.set(key, []);
        adjacency.get(key).push(other);
    };
    for (const link of links || []) {
        if (!link) continue;
        const aDevice = byId.get(link.a_device);
        const bDevice = byId.get(link.b_device);
        const aPort = aDevice ? portMaps.get(aDevice.id).get(link.a_port) : null;
        const bPort = bDevice ? portMaps.get(bDevice.id).get(link.b_port) : null;
        if (!aDevice || !bDevice || !aPort || !bPort) {
            orphans.push(link);
            continue;
        }
        push(aDevice.id, aPort.key, {deviceId: bDevice.id, port: bPort.key});
        push(bDevice.id, bPort.key, {deviceId: aDevice.id, port: aPort.key});
    }
    return {byId, portMaps, adjacency, orphans};
}

function selectionFor(selections, deviceId) {
    const value = selections && selections[deviceId];
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * TX 方向上，信号从该设备的哪些端口继续前进。
 * 切换器/矩阵是选择性导通：已知选择只走选中的输出；未知选择时保守处理。
 *
 * opts.allConductive=true 时切换器按“面板上能切到的都算”处理：
 * 只用于列出物理可达的天线，绝不能用于归属与互锁——那样会把邻座的链路算进来。
 */
function departurePorts(device, arrival, selections, opts) {
    const allConductive = !!(opts && opts.allConductive);
    const ports = portsFor(device);
    const others = ports.filter(port => port.key !== arrival.key && canLeave(port));
    const type = String(device.type || '').toLowerCase();
    if (type !== 'switch' && type !== 'matrix') return others;

    const selection = selectionFor(selections, device.id);
    if (arrival.role === 'in') {
        const chosen = text(selection[arrival.key]);
        if (chosen) return others.filter(port => port.key === chosen);
        const outputs = others.filter(port => port.role === 'out');
        if (allConductive) return outputs;
        // 只有一个输出时选择是唯一的，不需要运行态。
        if (outputs.length === 1) return outputs;
        return [];
    }
    if (arrival.role === 'out') {
        const inputs = ports.filter(port => port.role === 'in' && text(selection[port.key]) === arrival.key);
        return inputs;
    }
    return [];
}

/**
 * 从某台电台（或任意起点设备）沿 TX 方向做 BFS，返回可达天线。
 * @returns {Array<{device: object, path: Array<{device_id: string, port: string}>}>}
 */
function reachableAntennas(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const band = text(opts.band).toLowerCase();
    const selections = opts.selections || {};
    const walk = opts.topology ? {allConductive: true} : null;
    const graph = graphOf(devices, links);
    const start = graph.byId.get(text(opts.startDeviceId));
    if (!start) return [];

    const results = [];
    const seenAntennas = new Set();
    const visited = new Set();
    // 队列元素是“从该设备的该端口离开”。起点是电台的所有可出端口。
    const queue = [];
    for (const port of portsFor(start)) {
        if (!canLeave(port)) continue;
        queue.push({
            deviceId: start.id,
            port: port.key,
            path: [{device_id: start.id, port: port.key}]
        });
    }

    while (queue.length) {
        const node = queue.shift();
        const key = node.deviceId + '\u0000' + node.port;
        if (visited.has(key)) continue;
        visited.add(key);
        const device = graph.byId.get(node.deviceId);
        const port = graph.portMaps.get(node.deviceId).get(node.port);
        if (!device || !port) continue;

        for (const neighbor of graph.adjacency.get(key) || []) {
            const nextDevice = graph.byId.get(neighbor.deviceId);
            if (!nextDevice) continue;
            const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
            if (!nextPort || !canEnter(nextPort)) continue;
            if (!opts.topology && !deviceAllowsBand(nextDevice, band)) continue;
            // 合路器特例：进入端口必须与当前波段精确匹配。拓扑口径不看波段。
            if (!opts.topology && nextPort.band && nextPort.band !== band) continue;
            const path = node.path.concat([{device_id: nextDevice.id, port: nextPort.key}]);
            if (String(nextDevice.type || '').toLowerCase() === 'antenna') {
                if (!seenAntennas.has(nextDevice.id)) {
                    seenAntennas.add(nextDevice.id);
                    results.push({device: nextDevice, path});
                }
                continue;
            }
            for (const exit of departurePorts(nextDevice, nextPort, selections, walk)) {
                queue.push({deviceId: nextDevice.id, port: exit.key, path});
            }
        }
    }
    return results;
}

/**
 * 求“把这台电台接到这副天线”要拨动哪些切换器。
 *
 * 沿 TX 方向 BFS 找通路，切换器的候选输出口按“当前已指向的排前面”排序：
 * 换天线时尽量不去动别的席位已经在用的那一路。通路走到天线即止，
 * 天线本身不是选择性导通的设备，末端设备（带通、同轴）只需要穿过去。
 *
 * @returns {{ok: boolean, steps?: Array<{device_id: string, port: string, outlet: string}>,
 *            device_ids?: string[], error?: string}}
 *          steps 只包含通路上经过的切换器/矩阵跳，port 为输入口、outlet 为目标输出口
 */
function routeToAntenna(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const selections = opts.selections || {};
    const target = text(opts.antennaId);
    const graph = graphOf(devices, links);
    const start = graph.byId.get(text(opts.startDeviceId));
    const want = graph.byId.get(target);
    if (!start) return {ok: false, error: 'unknown-radio'};
    if (!want || String(want.type || '').toLowerCase() !== 'antenna') {
        return {ok: false, error: 'unknown-antenna'};
    }

    const visited = new Set();
    const queue = [];
    for (const port of portsFor(start)) {
        if (!canLeave(port)) continue;
        queue.push({deviceId: start.id, port: port.key, deviceIds: [start.id], steps: []});
    }
    while (queue.length) {
        const node = queue.shift();
        const key = node.deviceId + '\u0000' + node.port;
        if (visited.has(key)) continue;
        visited.add(key);
        const device = graph.byId.get(node.deviceId);
        if (!device) continue;

        for (const neighbor of graph.adjacency.get(key) || []) {
            const nextDevice = graph.byId.get(neighbor.deviceId);
            if (!nextDevice) continue;
            const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
            if (!nextPort || !canEnter(nextPort)) continue;
            const deviceIds = node.deviceIds.concat([nextDevice.id]);
            if (String(nextDevice.type || '').toLowerCase() === 'antenna') {
                if (nextDevice.id !== want.id) continue;
                return {ok: true, steps: node.steps, device_ids: deviceIds};
            }
            const type = String(nextDevice.type || '').toLowerCase();
            const selectable = type === 'switch' || type === 'matrix';
            if (selectable && nextPort.role === 'in') {
                // 选择性导通设备：拓扑上每个输出口都试，已指向的那一路排前面。
                const chosen = text(selectionFor(selections, nextDevice.id)[nextPort.key]);
                const candidates = portsFor(nextDevice)
                    .filter(port => port.key !== nextPort.key && port.role === 'out')
                    .sort((a, b) => (a.key === chosen ? -1 : 0) - (b.key === chosen ? -1 : 0));
                for (const exit of candidates) {
                    queue.push({
                        deviceId: nextDevice.id,
                        port: exit.key,
                        deviceIds,
                        steps: node.steps.concat([{
                            device_id: nextDevice.id, port: nextPort.key, outlet: exit.key
                        }])
                    });
                }
                continue;
            }
            // 从天线侧倒着进入输出口时只认已记录的选择，绝不横向跳到别的输出口。
            for (const exit of departurePorts(nextDevice, nextPort, selections)) {
                queue.push({deviceId: nextDevice.id, port: exit.key, deviceIds, steps: node.steps});
            }
        }
    }
    return {ok: false, error: 'antenna-unreachable'};
}

function endpoint(input, side) {
    const body = input && typeof input === 'object' ? input : {};
    const nested = body[side] && typeof body[side] === 'object' && !Array.isArray(body[side])
        ? body[side] : null;
    const suffix = side === 'a' ? ['a_device', 'from_device'] : ['b_device', 'to_device'];
    const portSuffix = side === 'a' ? ['a_port', 'from_port'] : ['b_port', 'to_port'];
    let device = nested ? nested.device || nested.device_id || nested.id : '';
    let port = nested ? nested.port || nested.port_key : '';
    for (const name of suffix) if (!text(device) && body[name] !== undefined) device = body[name];
    for (const name of portSuffix) if (!text(port) && body[name] !== undefined) port = body[name];
    return {device: text(device), port: text(port)};
}

function canonical(aDevice, aPort, bDevice, bPort) {
    const swap = aDevice > bDevice || (aDevice === bDevice && aPort > bPort);
    return swap
        ? {a_device: bDevice, a_port: bPort, b_device: aDevice, b_port: aPort}
        : {a_device: aDevice, a_port: aPort, b_device: bDevice, b_port: bPort};
}

function linkId(pair) {
    return 'rf:' + pair.a_device + ':' + pair.a_port + '~' + pair.b_device + ':' + pair.b_port;
}

/**
 * 校验一条 RF 连线。反向重复视为同一条，返回 existing=true。
 */
function normalizeLink(input, options) {
    const opts = options || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const a = endpoint(input, 'a');
    const b = endpoint(input, 'b');
    if (!a.device || !a.port || !b.device || !b.port) {
        return {ok: false, status: 400, error: 'invalid-link'};
    }
    if (a.device === b.device && a.port === b.port) {
        return {ok: false, status: 400, error: 'invalid-link'};
    }
    const byId = new Map(devices.filter(device => device && device.id).map(device => [device.id, device]));
    for (const side of [a, b]) {
        const device = byId.get(side.device);
        if (!device) return {ok: false, status: 404, error: 'unknown-device', detail: side.device};
        if (!findPort(device, side.port)) {
            return {ok: false, status: 400, error: 'unknown-port', detail: side.device + ':' + side.port};
        }
    }
    const pair = canonical(a.device, a.port, b.device, b.port);
    const id = linkId(pair);
    const existing = links.find(link => link && link.link_id === id) || null;
    if (existing) return {ok: true, existing: true, link: existing};
    // 一个射频口就是一根同轴接头：已被占用时拒绝，而不是叠出第二条链路。
    const busy = links.find(link => {
        if (!link) return false;
        return (link.a_device === a.device && link.a_port === a.port) ||
            (link.b_device === a.device && link.b_port === a.port) ||
            (link.a_device === b.device && link.a_port === b.port) ||
            (link.b_device === b.device && link.b_port === b.port);
    });
    if (busy) {
        return {ok: false, status: 409, error: 'rf-port-busy', detail: busy.link_id || ''};
    }
    return {
        ok: true,
        existing: false,
        link: Object.assign({link_id: id}, pair)
    };
}

function publicLink(link) {
    const value = link || {};
    return {
        link_id: value.link_id || '',
        a_device: value.a_device || '',
        a_port: value.a_port || '',
        b_device: value.b_device || '',
        b_port: value.b_port || '',
        created_ts: value.created_ts || null
    };
}

function warn(list, code, extra) {
    list.push(Object.assign({code}, extra || {}));
}

/**
 * 配置校验（只提示，不在运行时仲裁）：
 *   - 同一副天线接了多个上游；
 *   - 合路器下游天线的波段未覆盖 in 口波段集合；
 *   - 连线引用了已被删除的端口或设备。
 */
function warnings(devices, links) {
    const list = [];
    const graph = graphOf(devices, links);
    for (const link of graph.orphans) {
        warn(list, 'rf-link-orphan', {link_id: link.link_id || ''});
    }

    const upstream = new Map();
    const addUpstream = device => {
        if (!device || String(device.type || '').toLowerCase() !== 'antenna') return;
        upstream.set(device.id, (upstream.get(device.id) || 0) + 1);
    };
    for (const link of links || []) {
        if (!link || graph.orphans.includes(link)) continue;
        addUpstream(graph.byId.get(link.a_device));
        addUpstream(graph.byId.get(link.b_device));
    }
    for (const [deviceId, count] of upstream) {
        if (count <= 1) continue;
        const device = graph.byId.get(deviceId);
        warn(list, 'antenna-multi-upstream', {
            device_id: deviceId,
            name: device ? device.name : deviceId,
            count
        });
    }

    for (const device of devices || []) {
        if (!device || String(device.type || '').toLowerCase() !== 'combiner') continue;
        const bands = bandList(device);
        if (!bands.length) continue;
        const out = portsFor(device).find(port => port.role === 'out');
        if (!out) continue;
        for (const link of links || []) {
            if (!link || graph.orphans.includes(link)) continue;
            let otherId = '';
            if (link.a_device === device.id && link.a_port === out.key) otherId = link.b_device;
            else if (link.b_device === device.id && link.b_port === out.key) otherId = link.a_device;
            if (!otherId) continue;
            const antenna = graph.byId.get(otherId);
            if (!antenna || String(antenna.type || '').toLowerCase() !== 'antenna') continue;
            const covered = bandList(antenna);
            const missing = bands.filter(band => !covered.includes(band));
            if (missing.length) {
                warn(list, 'combiner-antenna-band-uncovered', {
                    combiner_id: device.id,
                    antenna_id: antenna.id,
                    missing
                });
            }
        }
    }
    return list;
}

/**
 * TX 互锁范围：从发射状态源绑定的设备出发，沿 RF 链路双向找出
 * 同一物理通路上的设备与端口。切换器/矩阵按当前选择精确跟随；
 * 选择未知时保守地覆盖全部端口，宁可多锁不可漏锁。
 */
function txLockPorts(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const selections = opts.selections || {};
    const graph = graphOf(devices, links);
    const source = graph.byId.get(text(opts.sourceDeviceId));
    const devicesSet = new Set();
    const ports = new Map();
    if (!source) return {devices: devicesSet, ports};

    const addPort = (deviceId, key) => {
        if (!ports.has(deviceId)) ports.set(deviceId, new Set());
        ports.get(deviceId).add(key);
    };
    const visited = new Set();
    const queue = [];
    devicesSet.add(source.id);
    for (const port of portsFor(source)) {
        addPort(source.id, port.key);
        queue.push({deviceId: source.id, port: port.key});
    }

    while (queue.length) {
        const node = queue.shift();
        const key = node.deviceId + '\u0000' + node.port;
        if (visited.has(key)) continue;
        visited.add(key);
        const device = graph.byId.get(node.deviceId);
        const arrival = graph.portMaps.get(node.deviceId).get(node.port);
        if (!device || !arrival) continue;

        // 源设备本身没有“到达”动作：直接从它的每个端口沿连线走出去。
        if (device.id === source.id) {
            for (const neighbor of graph.adjacency.get(key) || []) {
                const nextDevice = graph.byId.get(neighbor.deviceId);
                if (!nextDevice) continue;
                const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
                if (!nextPort) continue;
                devicesSet.add(nextDevice.id);
                addPort(nextDevice.id, nextPort.key);
                queue.push({deviceId: nextDevice.id, port: nextPort.key});
            }
            continue;
        }

        const type = String(device.type || '').toLowerCase();
        const selection = selectionFor(selections, device.id);
        let nextPorts;
        if (type === 'switch' || type === 'matrix') {
            const others = portsFor(device).filter(port => port.key !== arrival.key);
            if (arrival.role === 'in') {
                const chosen = text(selection[arrival.key]);
                nextPorts = chosen
                    ? others.filter(port => port.key === chosen)
                    : others;
            } else if (arrival.role === 'out') {
                const inputs = portsFor(device).filter(port =>
                    port.role === 'in' && text(selection[port.key]) === arrival.key);
                nextPorts = inputs.length ? inputs : portsFor(device).filter(port => port.role === 'in');
            } else {
                nextPorts = others;
            }
        } else {
            nextPorts = portsFor(device).filter(port => port.key !== arrival.key);
        }

        for (const next of nextPorts) {
            addPort(device.id, next.key);
            const neighbors = graph.adjacency.get(device.id + '\u0000' + next.key) || [];
            for (const neighbor of neighbors) {
                const nextDevice = graph.byId.get(neighbor.deviceId);
                if (!nextDevice) continue;
                const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
                if (!nextPort) continue;
                devicesSet.add(nextDevice.id);
                addPort(nextDevice.id, nextPort.key);
                queue.push({deviceId: nextDevice.id, port: nextPort.key});
            }
        }
    }

    return {devices: devicesSet, ports};
}

/**
 * 从某台设备（一般是电台）沿 TX 方向走到底，返回这条链路上经过的全部设备 id。
 *
 * 与 txLockPorts 的分工是刻意的：互锁回答“我发射时哪些设备可能带电”，
 * 切换器选择未知时铺满全部端口，宁可多锁不可漏锁；这里回答的是
 * “这段同轴是谁的”，同一条规则会把邻座倒着认领进来。所以遇到选择未知、
 * 且存在多个输出的切换器就停住：越过它之后归属已经不唯一，不认。
 * 切换器一旦有已验证的选择（或本来就只有一个输出），照样继续往下走。
 *
 * @returns {Set<string>} 含起点自身；起点缺失时为空集合
 */
function chainDevices(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const selections = opts.selections || {};
    const graph = graphOf(devices, links);
    const start = graph.byId.get(text(opts.startDeviceId));
    const found = new Set();
    if (!start) return found;
    found.add(start.id);

    const queue = [];
    for (const port of portsFor(start)) {
        if (!canLeave(port)) continue;
        queue.push({deviceId: start.id, port: port.key});
    }
    const visited = new Set();
    while (queue.length) {
        const node = queue.shift();
        const key = node.deviceId + '\u0000' + node.port;
        if (visited.has(key)) continue;
        visited.add(key);
        const device = graph.byId.get(node.deviceId);
        if (!device) continue;

        for (const neighbor of graph.adjacency.get(key) || []) {
            const nextDevice = graph.byId.get(neighbor.deviceId);
            if (!nextDevice) continue;
            const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
            if (!nextPort || !canEnter(nextPort)) continue;
            found.add(nextDevice.id);
            // 天线是链路终点，不再往里穿。
            if (String(nextDevice.type || '').toLowerCase() === 'antenna') continue;
            for (const exit of departurePorts(nextDevice, nextPort, selections)) {
                queue.push({deviceId: nextDevice.id, port: exit.key});
            }
        }
    }
    return found;
}

/**
 * 席位 TX 源：从电台 out 沿 TX 方向走，遇到切换器/矩阵立即停止。
 *
 * 这些设备有遥测，能证明“这条链路还在工作”，所以它们最近一次上报的时间
 * 参与席位离线判定；塔、旋转器、串口、摄像头不在这条同轴通路上，不算。
 * 功放/驻波表/滤波器/天调/合路器/低噪放/巴伦/避雷器/耦合器都算。
 */
const TX_SOURCE_TYPES = new Set([
    'amp', 'swr', 'bpf', 'tuner', 'combiner', 'lna', 'balun', 'spd', 'coupler'
]);

/**
 * @returns {Set<string>} TX 源设备 id（不含电台自身，不含切换器/矩阵）
 */
function txSourceDevices(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const graph = graphOf(devices, links);
    const start = graph.byId.get(text(opts.startDeviceId));
    const found = new Set();
    if (!start) return found;

    const queue = [];
    for (const port of portsFor(start)) {
        if (!canLeave(port)) continue;
        queue.push({deviceId: start.id, port: port.key});
    }
    const visited = new Set();
    while (queue.length) {
        const node = queue.shift();
        const key = node.deviceId + '\u0000' + node.port;
        if (visited.has(key)) continue;
        visited.add(key);
        const device = graph.byId.get(node.deviceId);
        if (!device) continue;
        for (const neighbor of graph.adjacency.get(key) || []) {
            const nextDevice = graph.byId.get(neighbor.deviceId);
            if (!nextDevice) continue;
            const nextPort = graph.portMaps.get(nextDevice.id).get(neighbor.port);
            if (!nextPort || !canEnter(nextPort)) continue;
            const type = String(nextDevice.type || '').toLowerCase();
            // 选择性导通设备是归属边界：越过它之后这段同轴归谁就不唯一了。
            if (type === 'switch' || type === 'matrix') continue;
            if (type === 'antenna' || type === 'dummy') continue;
            if (TX_SOURCE_TYPES.has(type)) found.add(nextDevice.id);
            for (const exit of departurePorts(nextDevice, nextPort, opts.selections || {})) {
                queue.push({deviceId: nextDevice.id, port: exit.key});
            }
        }
    }
    return found;
}

module.exports = {
    BAND_PATTERN,
    PORT_KEY_PATTERN,
    MAX_PORT_COUNT,
    CONTROL_PORTS,
    TX_SOURCE_TYPES,
    bandList,
    portsFor,
    controlPorts,
    controlPortMap,
    portMap,
    findPort,
    deviceAllowsBand,
    graphOf,
    departurePorts,
    reachableAntennas,
    normalizeLink,
    publicLink,
    warnings,
    txLockPorts,
    chainDevices,
    txSourceDevices,
    routeToAntenna
};
