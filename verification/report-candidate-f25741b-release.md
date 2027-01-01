# 候选 f25741b 发版验报告（相对 3059f38：版本位 + 成功文案）

- 结论：**阻塞**。硬门槛第 1 项未过——`npm test` 不加 `--test-force-exit` 仍然不退出（200 秒被杀，`EXIT=124`）。其余三项（版本位、成功文案、回归抽查）通过。
- 对象：`origin/release/0.4.28-release` → `f25741b`；`3059f38..f25741b` = 5 文件 +33/−5（`public/index.html`、`public/js/main.mjs`、`public/js/i18n.js`、`public/js/pages/op-page.mjs`、`tests/architecture.test.js`）
- 环境：隔离实例（`git archive f25741b` + 软链 node_modules，Node 22.23.4 / Node-RED 3.1.15，57585），假切换器 18845（`broker14.mjs`：可配口位 / 心跳周期 / echo / ACK / stuck / 延迟 / 同主题两条帧的先后顺序与间隔），频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未改版本号、未发版（`package.json` 仍 0.4.27）；取证后已停进程并删 `/tmp/dx-e2e`

## 一、点名 4 项

| # | 要求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | `npm test` 自然退出、`cancelled 0`（硬门槛） | **未通过** | `npm test` 跑到 598 个用例全 `ok` 后挂住，200 秒被 timeout 杀掉：`EXIT=124`，无 `# tests` 汇总。加 `--test-force-exit` 才得到 `tests 1109 / pass 1109 / fail 0 / cancelled 0`。单文件 `node --test tests/devices.test.js` 同样挂住（无汇总） |
| 2 | 版本位与树一致、旧缓存 URL 拿不到旧内容 | **通过** | 入口 `main.mjs?v=2.4.50`、`i18n.js?v=2.4.50`、`css/op.css?v=1.6.13`；`main.mjs` 内 `op-page.mjs?v=2.4.50`；`op-page` 含 `commandConfirmedSwitch`；i18n 含 `已切换到 {ant}（设备已回执）` 与原回退句。旧 URL（`op-page?v=2.4.49`、`i18n?v=2.4.49`、`op.css?v=1.6.12`、`main?v=2.4.49`）返回的字节与 2.4.50 新 URL **逐字节一致**，拿不到旧内容 |
| 3 | 成功文案带天线名、取不到名回退 | **通过（回退仅代码层核对）** | 点击 `G 20m B` 后 82ms 出绿色「**已切换到 G 20m B（设备已回执）**」，约 6 秒后撤除；`op.device.commandConfirmed`（`设备已回执，切换成功`）仍在词典中作回退。回退分支只在快照里查不到该天线时命中，UI 无自然触发路径，仅做代码与键值核对 |
| 4 | 回归抽查 | **通过** | 换口确认：verified 85–102ms（心跳周期 5 秒/60 秒）、绿色 82ms；两档未回执文案两处一致（已回执档 9 秒内 0 次串档）；band-mismatch 黄色 8 秒不被顶掉；静默设备 0 次绿色、保持黄色未回执 |

## 二、上一轮（3059f38）补测项：同主题 ack-only 帧

用适配器级确定性用例（`cand17c.mjs`，直接调 `lib/devices/custom/mqtt.js`）验证，**5/5 通过**：

| 用例 | 结果 |
| --- | --- |
| 同一主题先发状态帧（含 `data.ports`）、20ms 后发 ack-only 帧；`read({since: T-1, path:'data.ports'})` | 返回**状态帧**（`ports.in=ant3`、`at` 为状态帧时间），ack-only 帧没有挤掉它 |
| `since` = 状态帧时间再读 | 不再把状态帧当新回读（返回 ack-only 帧 / 无 `ports`），`since` 语义正确 |
| `path:'data.ack_msg_id'` | 能取到 ack-only 帧，证明缓存保留多帧而非只留最后一条 |
| 只有 ack-only 帧时带 `path:'data.ports'` 读 | 返回 `ok:true` 且无 `ports`（按 absent 处理），不报 `transport-timeout` |
| 连发 12 帧 | 仍能取到最新带口位帧（环形缓冲上限 10 生效后仍是新帧） |

路由侧：心跳周期 60 秒、设备 120ms 才回帧时，`waitSwitchReadback` 在其预算内即可确认（verified 228–233ms）；设备 0ms 立即回帧时 202 的 `steps[0]` 为 `verified=true`、`readback_probe.probes=1`、`hit=true`、`source:'custom'`。

## 三、阻塞项（唯一）

### B1 `npm test` 不自然退出（第 3 轮未修复）

- 复现：干净工作区、无任何假设备在跑，`npm test` → 598 个用例全 `ok` → 进程存活超过 200 秒 → `timeout` 杀掉 `EXIT=124`。
- 定位：只有 `tests/devices.test.js` 会挂（其余 56 个文件单跑都正常退出并在汇总里返回 0）。
- 残留句柄（`process._getActiveResourcesInfo()` / `_getActiveRequests()`）：
  `ConnectWrap×4`、`TCPSocketWrap×4`、`Timeout×13`、`TCPConnectWrap×4`。
- 连接目标（monkeypatch `net.Socket.prototype.connect` 取证，`e2e-scripts/handles-probe.cjs`）：
  - `10.10.100.123:1883`、`broker.local:1883` → 由 **mqtt.js 客户端**（`mqtt/lib/connect/tcp.js`）发起，测试夹具里写了真实主机名，永不回连；
  - `127.0.0.1:39093` → 测试用 HTTP 服务连接。
  mqtt.js 默认 `reconnectPeriod=1000`，每次重连都新建连接与 ref 定时器 → 永远有活句柄，事件循环不停。
- 建议（按性价比排序）：
  1. `tests/devices.test.js` 里给这些夹具换成 `createMqttAdapter({connect: fakeConnect})` 或把主机改成 `127.0.0.1` 的本地假 broker；
  2. `lib/devices/custom/mqtt.js` 的 `clientFor()` 支持 `reconnectPeriod` 配置（默认 0 或由 `access.connection` 声明），并在 `closeAll()` 里真正 `client.end(true)`（现已 clear 缓存但与测试生命周期无关）；
  3. 测试 `after()` 调用适配器 `closeAll()`，并 `unref()` HTTP/连接兜底定时器。

## 四、其它观察（非本轮改动引入，未计入阻塞）

- **P2 残留（warn→warn 档切换）**：同一台设备「先已回执且位置不一致」后，再发一次会丢 ACK 的命令，天线区在新命令返回前（约 4 秒，等于 ack 超时窗口）仍显示上一档「已回执·未回读…」，而电台卡已按现算显示「已发送，设备未回执…」。本次采样 41/80 个 100ms 样本处于该窗口，之后收敛一致。`3059f38` 的「现算文案优先」只覆盖了 `level==='pending'` 的旧提示，warn 级旧提示仍会压住现算结果。
- **型号/继电器链路（4F）本轮未复测**：本沙箱没有起假 WA4MCM 1×4（18850），`sw-m` 路由返回 502 `transport-connect`，属环境缺口；`f25741b` 未改 `lib/devices/*`，该路径沿用 `c0a4647` 轮结论（`steps[0].verified=true`、`source='model'`）。
- 空闲期观察：custom 设备在无命令、无新帧期间不会在两次轮询里推进 `last_readback`（心跳每 600ms 一帧、口位由 ant2 变成 ant1 后 20 秒内快照仍是 ant2），需确认是否为有意的空闲停轮询策略。

## 五、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand17-natural.txt` | `npm test` 未退出（598 ok 后挂住，`EXIT=124`） |
| `evidence/cand17-forced.txt` | `--test-force-exit`：1109 pass / 0 fail / 0 cancelled |
| `evidence/cand17-devices-only.txt` | 单文件 `devices.test.js` 129 ok 后挂住 |
| `evidence/cand17-verdicts.json` / `cand17-detail.json` / `cand17-op.png` | 20 条判定、两档文案采样、成功文案与淡出曲线、截图 |
| `evidence/cand17b-verdicts.json` / `cand17b-detail.json` | `last_readback` / `age_ms` 冻结窗口、探针三轮回读 |
| `evidence/cand17c-verdicts.json` | 适配器级同主题多帧 5 条 |
| `evidence/cand17-broker14.log` | 假切换器帧时间线（状态帧→ack-only 帧的先后） |
| `e2e-scripts/cand17.mjs`、`cand17b.mjs`、`cand17c.mjs`、`broker14.mjs`、`handles-probe.cjs` | 可复跑脚本 |

## 六、发版判断

- 代码面：版本位、成功文案、两档未回执文案、band-mismatch、静默、同主题多帧缓存、`since` 语义均达标。
- 交付面：**`npm test` 仍不退出**，CI/现场无法据此判定通过，按既定硬门槛不能定发版。修好 B1（把测试里的真实 mqtt 主机换成假连接或关掉重连）后可再跑一轮，仅需复核第 1 项 + 全量即可。
