// 记录测试期间发起但从未完成的 TCP 连接目标，定位 npm test 不退出的来源。
const net = require('node:net');
const targets = new Map();
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patched(...args) {
    const options = args[0];
    let label = null;
    if (Array.isArray(options)) {
        if (options[0] && typeof options[0] === 'object') {
            label = (options[0].host || 'localhost') + ':' + options[0].port;
        } else label = String(options[1]) + ':' + String(options[0]);
    } else if (options && typeof options === 'object') {
        label = (options.path ? 'unix:' + options.path : (options.host || 'localhost') + ':' + options.port);
    }
    const stack = new Error().stack.split('\n').slice(1, 5).join(' | ');
    if (label && !targets.has(label)) targets.set(label, stack);
    return originalConnect.apply(this, args);
};
let printed = false;
const timer = setInterval(() => {
    if (printed) return;
    printed = true;
    console.log('CONNECTS ' + JSON.stringify([...targets.entries()], null, 1));
}, 10000);
timer.unref();
