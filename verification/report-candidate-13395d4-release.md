# 候选 13395d4 复验报告（B1 收尾：离线适配器 + TCP 残留护栏）

- 结论：**不通过**。护栏本身按预期生效——`after()` 抓到 2 条残留 TCP 并 `not ok`；但进程仍然不退出：单文件与全量都在 129/598 个用例全 `ok` 后挂住，`EXIT=124`。本轮改动只覆盖了 `custom` 注册表那一路，`amp-link` 与 `switch-link` 两条自带 mqtt 客户端的路径仍在建真 socket。
- 对象：`origin/release/0.4.28-release` → `13395d4`；`263f0e6..13395d4` = 1 文件 +17/−12（`tests/devices.test.js`：12 处 `resetForTests({mqtt: offlineMqtt()})` + `after()` 残留断言）
- 环境：工作区直接跑测试（Node 22.23.4，无假设备、无 broker、无隔离实例参与）
- 边界：未触碰测试服 103.82.54.63，未合并、未打 tag、未发版

## 一、点名复跑

| 命令 | 结果 |
| --- | --- |
| `node --test tests/devices.test.js`（不加 `--test-force-exit`） | **未通过**：129 个用例全 `ok`，随后 `not ok 130` = `after()` 钩子断言失败，进程挂住，180 秒被杀（`EXIT=124`），无 `# tests` 汇总 |
| `npm test`（不加 `--test-force-exit`） | **未通过**：598 个用例全 `ok`，随后 `not ok 599` = 同一钩子失败，200 秒被杀（`EXIT=124 at 07:10:33`），无汇总 |
| `cancelled 0` / 汇总完整 | 无法判定（进程不退出，没有汇总行） |

`after()` 的失败原文（`tests/devices.test.js:51`）：

```
用例结束后不得残留 TCP 连接：TCPSocketWrap,TCPSocketWrap
  expected: []
  actual:   [ 'TCPSocketWrap', 'TCPSocketWrap' ]
```

## 二、残留来源（本轮唯一未覆盖的两条路径）

| 位置 | 说明 |
| --- | --- |
| `lib/devices/amp-link.js:665` | `clientFactory ? clientFactory(url, options) : require('mqtt').connect(url, options)`；`resetForTests()`（1054–1058 行）把 `clientFactory` 置空 → 其后的 MQTT 功放用例走真实 `mqtt.connect` |
| `lib/devices/switch-link.js:850` | `mqttFactory ? mqttFactory(url, options) : require('mqtt').connect(url, options)`；`resetForTests()`（1095–1110 行）把 `mqttFactory` 置空 |

- `tests/devices.test.js` 里 `ampLink.resetForTests()` 出现约 15 次（3492、3561、3674、3722、3727、3888、3937、4022、4045…），全部没有随后重新注入工厂；`switchLink` 同理。
- 实测连接目标（monkeypatch `net.Socket.prototype.connect` 取证）：
  - `10.10.100.123:1883` → 来自 `amp-link` 的 mqtt 功放用例；
  - `broker.local:1883` → 来自 `switch-link` 的 mqtt 切换器用例。
  两条都由 mqtt.js 默认 1 秒重连续命，所以即使 `custom` 注册表已经离线化，事件循环仍不空。
- 建议（与上一轮同构，把注册表那套搬到这两个模块）：
  1. `ampLink.setClientFactory(...)`、`switchLink.setMqttFactory(...)` 在 `beforeEach` 里注入离线实现（`send/read/subscribe` 本地返回、不建 socket）；
  2. 或让两个 `resetForTests()` 接收可选工厂：`resetForTests({clientFactory, mqttFactory})`，与 `registry.resetForTests(options)` 保持一致；
  3. `after()` 里在断言前先 `ampLink.resetForTests()` / `switchLink.resetForTests()`（内部已有 closeAll），保证断言看到的是「用例泄漏」而不是「未关闭」。

## 三、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand19-devices.txt` | 单文件：129 ok + `not ok 130`（残留 2 条 TCP），挂住 `EXIT=124` |
| `evidence/cand19-natural.txt` | 全量：598 ok + `not ok 599`（同一钩子），挂住 `EXIT=124 at 07:10:33` |

## 四、发版判断

- 本轮改动方向正确、护栏有效，但覆盖不全：`custom` 注册表之外的 `amp-link` / `switch-link` 两条 mqtt 客户端路径仍未离线化。
- 补上这两处工厂注入（或让 reset 支持工厂参数）后，`node --test tests/devices.test.js` 与 `npm test` 应能自然退出；届时我只复跑这两条命令即可定论。
