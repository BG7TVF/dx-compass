# 候选 1adadbd 复验报告（B1 收尾：amp-link/switch-link 离线工厂）

- 结论：**不通过**。两条命令仍都不自然退出（`EXIT=124`），`after()` 护栏依旧抓到 `TCPSocketWrap,TCPSocketWrap`。
- 根因已定位并复现：**`resetForTests({mqtt: offlineMqtt()})` 传入的适配器实例被静默丢弃**——`registry.createDefaults()` 只认 `mqttConnect` 工厂，不认 `mqtt` 实例键，所以 12/19 处「传离线桩」等于把注册表重置回真实适配器。`amp-link`/`switch-link` 的工厂注入本身是对的，但它们不是本轮残留的来源。
- 对象：`origin/release/0.4.28-release` → `1adadbd`；`13395d4..1adadbd` = 3 文件 +53/−26
- 边界：未触碰测试服 103.82.54.63，未合并、未打 tag、未发版

## 一、点名复跑

| 命令 | 结果 |
| --- | --- |
| `node --test tests/devices.test.js` | **未通过**：129 个用例全 `ok` → `not ok 130`（`after()` 护栏，`location: tests/devices.test.js:64`）→ 进程挂住，180 秒被杀 `EXIT=124`，无汇总 |
| `npm test` | **未通过**：598 个用例全 `ok` → `not ok 599`（同一护栏）→ 200 秒被杀 `EXIT=124 at 07:21:08`，无汇总 |

护栏原文（两次一致）：

```
用例结束后不得残留 TCP 连接：TCPSocketWrap,TCPSocketWrap
  expected: []   actual: [ 'TCPSocketWrap', 'TCPSocketWrap' ]
```

## 二、根因（可直接复现）

`lib/devices/custom/registry.js:21`：

```js
function createDefaults(options) {
    const opts = options || {};
    return {
        http: http.createHttpAdapter({fetch: opts.fetch}),
        tcp: tcp.createTcpAdapter({connect: opts.connect}),
        udp: udp.createUdpAdapter({createSocket: opts.createSocket}),
        mqtt: mqtt.createMqttAdapter({connect: opts.mqttConnect}),
        serial: serial.createSerialAdapter({load: opts.loadSerial})
    };
}
```

`resetForTests(options)` 走的是 `adapters = createDefaults(options || {})`，而这里**只读 `opts.mqttConnect`，没有读 `opts.mqtt`**。所以 `resetForTests({mqtt: offlineMqtt()})` 实际效果 = 重置成真实 mqtt 适配器，离线桩被丢掉。

现场用一行脚本即可证明：

```
setAdapters 后是离线桩: true
resetForTests({mqtt}) 后是离线桩: false
```

`setAdapters()` 是合并实例（生效），`resetForTests()` 是整体重建（把实例丢了）——这就是「beforeEach 注入了但用例体内一重置又变回真 socket」的原因。

调用栈取证（monkeypatch `mqtt.connect`，`after()` 之前）：

```
MQTTCONNECT mqtt://10.10.100.123:1883
  at defaultConnect (lib/devices/custom/mqtt.js:21)
  at clientFor (lib/devices/custom/mqtt.js:90)
  at read (lib/devices/custom/mqtt.js:181)
  at readField (lib/devices/custom/index.js:436)
  at waitSwitchReadback (lib/devices/commands.js:431)
```

即 `custom` 注册表这一路仍在建真连接——`amp-link` / `switch-link` 不是本轮残留源（它们的 `clientFactory`/`mqttFactory`/`socketFactory` 注入已生效）。

## 三、最小修法（二选一）

1. 让 `createDefaults` 认实例键（改 1 处，19 个调用点立刻生效）：

```js
function createDefaults(options) {
    const opts = options || {};
    const built = {
        http: http.createHttpAdapter({fetch: opts.fetch}),
        tcp: tcp.createTcpAdapter({connect: opts.connect}),
        udp: udp.createUdpAdapter({createSocket: opts.createSocket}),
        mqtt: mqtt.createMqttAdapter({connect: opts.mqttConnect}),
        serial: serial.createSerialAdapter({load: opts.loadSerial})
    };
    /* 直接给适配器实例时优先用它，别静默丢弃 */
    if (opts.mqtt) built.mqtt = opts.mqtt;
    return built;
}
```

2. 或把 19 处改成 `resetForTests({mqttConnect: () => offlineClient})`（`mqttConnect` 是现成支持的键，但离线桩要写成 mqtt 客户端形状：`on/once/publish/subscribe/end`）。

## 四、为什么后端自测能过

- `10.10.100.123:1883` 是私网地址、`broker.local` 需要解析：在解析/连接**快速失败**的机器上，这两条 socket 会在 `after()` 之前就关掉，护栏看到的是空数组、进程也能退出（自测 25s/31s 应该是这种环境）；
- 在本沙箱这两条连接一直处于 pending（`TCPConnectWrap` 未完成），socket 不关 + mqtt.js 每秒重连 → 护栏报残留、进程不退。
- 也就是说：护栏通过与否取决于机器的网络行为，不是代码正确性。**建议把测试改成不依赖网络失败速度**（即上面的实例修复），并在护栏里同时断言 `ConnectWrap`（不只是 `TCPSocketWrap`）。

## 五、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand20-devices.txt` | 单文件：129 ok + `not ok 130`（残留 2 条 TCP，`location: tests/devices.test.js:64`），挂住 `EXIT=124` |
| `evidence/cand20-natural.txt` | 全量：598 ok + `not ok 599`（同一护栏），`EXIT=124 at 07:21:08` |

## 六、发版判断

- 方向对、`amp-link`/`switch-link` 那两处已修好，但**注册表重置路径把离线桩丢了**，测试仍在连真实 broker。
- 改 `createDefaults` 一行（或改用 `mqttConnect`）后，两条命令应能自然退出；届时我只复跑这两条即可定论。
