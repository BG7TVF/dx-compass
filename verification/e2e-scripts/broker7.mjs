// 2aac2b5/b9a6dca 复验用「静默设备」：18837，只收不答（不心跳、不回 ACK）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');

const PORT = Number(process.env.DX_BROKER7_PORT || 18837);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker7 listening ' + PORT));
aedes.on('publish', (packet) => {
    console.log('broker7 got publish on ' + packet.topic + ' (no reply)');
});
process.on('SIGTERM', () => process.exit(0));
