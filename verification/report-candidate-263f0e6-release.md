# 候选 263f0e6 复验报告（B1 收尾 + P2 + 版本位）

- 结论：**不通过**。B1（`npm test` 自然退出）仍未达成：单文件与全量都在 129/598 个用例全 `ok` 后挂住，`EXIT=124`。P2 与版本位通过。
- 对象：`origin/release/0.4.28-release` → `263f0e6`；`f25741b..263f0e6` = 6 文件 +42/−10（`tests/devices.test.js` 注入离线 mqtt 适配器、`tests/architecture.test.js`、`public/js/pages/op-page.mjs` warn 让位、版本位 2.4.51、`package.json` 0.4.28）
- 环境：隔离实例（`git archive 263f0e6` + 软链 node_modules，Node 22.23.4 / Node-RED 3.1.15，57585），假切换器 18845（`broker14.mjs`），频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未发版；取证后已停进程并删 `/tmp/dx-e2e`

## 一、点名 3 项

| # | 要求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | `node --test tests/devices.test.js` 与 `npm test` 都不加 `--test-force-exit` 自然退出 | **未通过** | 单文件：129 个用例全 `ok` 后不退出，120 秒被杀 `EXIT=124`，无 `# tests` 汇总；全量：598 个用例全 `ok` 后不退出，`EXIT=124 at 06:57:07`，无汇总 |
| 2 | P2：先已回执+位置不一致，再发丢 ACK 命令，新命令返回前天线区已是现算档 | **通过** | 前置状态「已回执·未回读（回读位置仍为 ant1）」；换成不回 ACK 后点击，天线区在 **481ms** 翻到「已发送，设备未回执（回读位置仍为 ant1）」，电台卡同刻同档，其后 6 秒两处一致、无绿色、全程黄色。对比 `f25741b` 的 ~4 秒（ack 超时窗口）已消除 |
| 3 | 版本位 2.4.51 一致 | **通过** | 入口 `main.mjs?v=2.4.51`、`i18n.js?v=2.4.50`、`css/op.css?v=1.6.13`；`main.mjs` 内 `op-page.mjs?v=2.4.51`，实际返回 193489 字节新版（含 `commandConfirmedSwitch`）；旧 URL `op-page?v=2.4.50` 返回与 2.4.51 **逐字节一致**；`package.json` 0.4.28 |

回归抽查（同一轮）：正常换口绿色「已切换到 G 20m B（设备已回执）」**81ms**、约 6 秒撤除；band-mismatch 黄色 6 秒不被顶掉。

## 二、B1 仍未修的定位

- 只跑 `tests/devices.test.js` 就会挂；其余 56 个文件单跑都正常退出。
- 残留句柄：`ConnectWrap×2`、`TCPSocketWrap×2`、`Timeout×13`、`TCPConnectWrap×2`。
- 仍有两条**真 socket**：
  - `10.10.100.123:1883`、`broker.local:1883`，均由 mqtt.js（`mqtt/lib/connect/tcp.js` → `net.Socket.prototype.connect`）发起；mqtt.js 默认每 1 秒重连，定时器一直 ref，事件循环无法结束。
- 为什么 `beforeEach` 注入没盖住：文件里多处用例在用例体内调用 `customRegistry.resetForTests()`（第 1276、1336、1362、1426、1454、1491、1536… 行）把适配器还原成真实 mqtt；其后的路径（轮询 / 命令 / 探针）仍会建真 socket。只有显式紧跟 `setAdapters({mqtt})` 的那些用例是安全的。
- 建议（任一即可）：
  1. `registry.resetForTests()` 支持传入「还原时用的默认适配器」，测试文件里统一改成 `resetForTests(offlineMqtt())`；或把 `resetForTests()` 包一层 `resetRegistry()`，还原后立即再注入离线适配器；
  2. `createMqttAdapter()` 默认 `reconnectPeriod = 0`，或从 `connection.reconnect_period_ms` 取，避免任何一次误连都能永久续命；
  3. 用例 `after()` 里对 `customRegistry` / `commands` 各调一次 `closeAll()`/`resetForTests()` 后再断言 `process.getActiveResourcesInfo()` 不含 `TCPConnectWrap`（可作为回归护栏，防止再退化）。

## 三、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand18-devices.txt` | 单文件 129 ok 后挂住（`EXIT=124`） |
| `evidence/cand18-natural.txt` | 全量 598 ok 后挂住（`EXIT=124 at 06:57:07`） |
| `evidence/cand18-verdicts.json` / `cand18-detail.json` / `cand18-op.png` | P2 采样曲线（481ms 翻档）、绿色 81ms、band-mismatch、截图 |
| `evidence/cand18-dev4.txt` | 单文件运行输出（TAP，129 ok 后无汇总） |
| `e2e-scripts/cand18.mjs`、`broker14.mjs`、`handles-probe.cjs`、`handles-probe2.cjs` | 可复跑脚本与句柄取证 |

## 四、发版判断

- 代码面：P2 已收敛（481ms 内同档）、版本位与树一致、旧缓存 URL 不残留旧内容、换口绿色与 band-mismatch 正常。
- 交付面：**`npm test` 仍不退出**，这是连续第 4 轮同一项未过。按既定硬门槛不能放行。把 `resetForTests()` 的还原路径也换成离线适配器（或默认关闭 mqtt 重连）后，只需复跑第 1 项即可定论。
