// 0c16cb7 轮询隔离复验用「静默代理」（18846）：接受连接、永不下发任何帧。
// 指向它的自定义设备每次轮询都会走满自己的读预算 → 模拟持续超时的死设备。
import {createRequire} from 'node:module';

const require = createRequire('/tmp/e2e-tools/');
const aedes = require('aedes')();
const net = require('node:net');

const PORT = Number(process.env.DX_BROKER12_PORT || 18846);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker12 silent on ' + PORT));
process.on('SIGTERM', () => process.exit(0));
