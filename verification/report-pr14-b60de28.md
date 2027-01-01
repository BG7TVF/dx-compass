# dx-compass PR #14 复验报告（提交 b60de28）

- 分支 / 提交：`fix/mqtt-switch-ack-clean` / `b60de28`（相对 `3a45a3e` 改 9 文件 +235/−17，`verification/` 不在提交树）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：阻塞（Blocked）**。5 项里 4 项通过（含界面级），但**第 1 项的 route 分支仍未达到要求**：未配 ACK 的自定义设备走 route 返回 `warning:'ack-timeout'` 而不是 `'unverified'`（直连 select 才是 `'unverified'`）。其余回归与两套测试全绿（专项 308、全量 1055，0 失败）。

## 1. 验证环境（隔离）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15（本沙箱 `node_modules` 曾被清空，已按 `package.json` 重装，`sqlite3` 用官方 napi-v3 预编译二进制） |
| 被验实例 | `git archive b60de28` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite，临时 `DX_AUTH_FILE` |
| MQTT broker | 真实 broker `aedes@0.51.3` `127.0.0.1:18830` |
| 假设备 | `e2e/swack`（只收不回执）、`e2e/ackdata`（回 `data.ack_msg_id`）、`e2e/ackroot`（回根上 `ack_msg_id`），后两者每 1.5s 上报 heartbeat |
| 夹具 | `sw-noack`（自定义非预设、**未配 ACK**）、`sw-ack`（静默 1500ms）、`sw-data`/`sw-root`、`sw-down`（18839 不可达）、`sw-save2`、`sw-off` 及对应电台/天线；测试服 `103.82.54.63` 未接触 |

## 2. 逐项结果

### 2.1 未配 ACK 的自定义设备 —— **部分通过（route 分支不达标）**

| 用例 | 结果 |
| --- | --- |
| `POST /api/devices/ant-70/command {command:'route'}`（链路经 `sw-noack`） | **FAIL**：202、`ack:false`、`state:unverified`、`commanded={in:ant1}`、16ms（没有等超时）——**但 `warning:"ack-timeout"`、`unacked:["sw-noack"]`**，不是要求的 `"unverified"` |
| `POST /api/devices/sw-noack/command {command:'select'}` | **PASS**：202、`ack:false`、`warning:"unverified"`、`state:unverified`、`commanded={in:ant2}`、11ms |
| OP 界面点该链路天线（`6m`） | **PASS**：常驻黄色「已发送，设备未回执」`rgb(241,196,15)`，无红字 toast，chip 未回滚 |

**根因**：[commands.js#L977](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L977) 只把 `ack === false` 的跳记进 `unacked`，[commands.js#L995](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L995) 又**硬编码** `warning: 'ack-timeout'`，丢掉了每一跳自己的 `warning`（select 侧返回的正是 `'unverified'`）。现场含义会失真：没配 ACK 的设备被报成"等超时"，一旦将来前端按 warning 文案展示，操作员会以为设备超时无响应。

**建议**：聚合时保留跳级 warning，例如
```js
const warnings = applied / steps 收集 step.payload.warning
warnings.includes('ack-timeout') ? {ack:false, warning:'ack-timeout', unacked} : {ack:false, warning:'unverified', unacked}
```

### 2.2 三处投影同源 —— 通过

`switches`（`online`/`last_readback`/`error`）、`customs`（`online`/`last_report`/`last_error`）、`status`（`online`/`last_report`/`error`）逐台对比：

| 设备 | 结果 |
| --- | --- |
| `sw-noack`（未配 ACK、无设备上报） | 三处 `online=true`、`last_report` 均 `null`、`error` 均 `null` — PASS |
| `sw-data`（正常回执 + 轮询） | 三处 `online=true`、`last_report` 同一时间戳 `2027-01-01T17:45:20.429Z`、`error` 均 `null` — PASS |
| `sw-down`（broker 不可达，502 后） | 三处 `online=false`、`last_report` 均 `null`、`error` 均 `null`（下发失败不写 `last_error`，三处一致） — PASS |
| 502 不写 `commanded` | `commanded=null`、`state=waiting` — PASS |

### 2.3 ACK 勾选 —— 通过

| 用例 | 结果 |
| --- | --- |
| MQTT 自定义接入区出现 ACK 勾选框，已配 ACK 的设备默认勾选 | PASS |
| 取消勾选 → 保存（200） | 请求体 `access.ack=false`，库里 `"ack": false` — PASS |
| 不改再保存一次 | 仍 `false` — PASS |
| 重新勾选 → 保存 | `ack` 恢复为 `{topic:'heartbeat', match:'msg_id', timeout_ms:15000}` — PASS |

> 观察（低）：重新勾选恢复的是**预设默认 15000ms**，不是原来的 1500ms（勾选框只表达"开/关"，不保存数值）。现场若曾把超时调短，取消再勾选会回到 15s。

### 2.4 画布连线 —— 通过（自动化 2 项 + 实现核对 1 项）

| 用例 | 结果 |
| --- | --- |
| 射频口热区 | PASS：`.dev-rf-port` 本体 12×12，`::after` 计算尺寸 20×20、`inset:-6px`、`cursor:crosshair`（命中区比视觉大） |
| 拖到空白处松手 | PASS：toast「松开在另一个方形射频口上才能连线；拖到空白处不会创建。」 |
| 在同一端口自连松手 | PASS：同上提示 |
| 混连（射频口 → 控制口） | 未自动化（本次夹具无控制口 `[data-ctl-device]`）；核对实现：[devices-page.mjs#L4276-L4286](file:///workspace/dx-compass-a4emwlpd/public/js/pages/devices-page.mjs#L4276-L4286) 命中 `[data-ctl-device], .dev-ctl-port` 时走 `errorText('mixed-ports')`，`architecture.test.js` 亦有源码级断言 |

### 2.5 删除提示与断链文案 —— 通过

| 用例 | 结果 |
| --- | --- |
| 删除设备 | PASS：确认框确认后 toast「设备已删除」，节点从画布消失 |
| broker 不可达文案 | PASS：`dev.error.transport-connect` = 「连接设备或 MQTT 代理失败」（英文版含 "MQTT broker"），接口错误码仍为 `transport-connect` |

### 2.6 回归与套件 —— 通过

| 用例 | 结果 |
| --- | --- |
| `ack_msg_id`：data 形态 | PASS：202、73ms、无 `warning`；`position=1 ports={in:ant1} switching=false out_count=5` |
| `ack_msg_id`：根上形态 | PASS：202、75ms、无 `warning`；同上状态解析 |
| 不回执预设设备 route | PASS：202、1510ms、`ack:false`、`warning:'ack-timeout'`、`unacked:["sw-ack"]`、`state=unverified`、`commanded={in:ant1}` |
| `configured` / `protocol` | PASS：`true` / `"mqtt"` |
| 保存(201) → route(202) | PASS |
| 显式关闭 ACK（`sw-off`）route | PASS：202、9ms、`ack:false`、`state=unverified`（`warning` 仍是 `ack-timeout`，同 2.1 的聚合问题） |
| 专项套件 | **308 通过 / 0 失败** |
| 全量 `npm test` | **1055 通过 / 0 失败 / 0 跳过**（上一版 1052，+3 为本 PR 新增） |

## 3. 结论

- 阻塞项：**第 1 项的 route 分支**——未配 ACK 的自定义设备 route 返回 `warning:'ack-timeout'`，与要求（`'unverified'`）不符，也与 select 分支自相矛盾；根因是 [commands.js#L995](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L995) 硬编码 warning。改动很小，建议本 PR 内修掉并补一条 route 级单测（未配 ACK → `unverified`；配了 ACK 超时 → `ack-timeout`）。
- 其余 2–6 项全部通过，界面级证据完整；套件全绿。
- 观察项：重新勾选 ACK 会回到预设默认 15000ms（不保留原值）；「下发失败不写 `last_error`」使 502 后三处 error 均为 null（三处一致，但界面拿不到失败原因，属既有行为）。

## 4. 清理与工作区

- 实例（57581）、broker（18830）、浏览器与 fixture 均已停止；`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；`git diff` 为空；版本号仍 `0.4.27`；未合并、未打 tag、未发版；测试服真实设备数据未接触。
- 当前分支 `pr14-b60de28`（`b60de28`），非 detached HEAD。本沙箱本轮重新安装了 `node_modules`（已被 `.gitignore` 覆盖）。

## 5. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive b60de28 | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)
node verification/e2e-scripts/broker2.mjs
node verification/e2e-scripts/pr14d-seed.mjs
node verification/e2e-scripts/pr14d-api.mjs   # 1/2/3/回归
node verification/e2e-scripts/pr14d-ui.mjs    # A/B/C/D/E（约 30s）
npm test
```
