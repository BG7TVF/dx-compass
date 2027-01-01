const net = require('node:net');
const seen = new Set();
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patched(...args) {
    const o = args[0];
    const label = Array.isArray(o) ? String(o[1]) + ':' + String(o[0])
        : (o && typeof o === 'object') ? ((o.host || 'localhost') + ':' + o.port) : 'unknown';
    if (/1883|10\.10|broker\.local/.test(label) && !seen.has(label)) {
        seen.add(label);
        console.log('CONNECT-AT ' + label + '\n' + new Error().stack.split('\n').slice(2, 16).join('\n'));
    }
    return original.apply(this, args);
};
