# dx-compass PR #14 复验报告（提交 981e7b7）

- 分支 / 提交：`fix/mqtt-switch-ack-clean` / `981e7b7`（相对 `b60de28`：5 文件 +196/−5，`verification/` 不在提交树）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：通过（Pass）**，本轮三项修复全部按描述工作，回归与两套测试全绿（专项 311、全量 1058，0 失败）。

## 1. 环境（隔离）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15 |
| 被验实例 | `git archive 981e7b7` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite |
| broker | `aedes@0.51.3` `127.0.0.1:18830`，假设备：静默（只收不回执）、`msg_id`（data 形态）、`ack_msg_id`（根上形态），均 1.5s 周期上报 |
| 其它 | HTTP 400 桩 `127.0.0.1:18888`（4xx 用例）；`18839` 无监听（502 用例） |
| 夹具 | 单跳 `sw-noack`（无 ACK）、单跳 `sw-ack`（ACK 1500ms 静默）、**两跳** `sw-a1`(ACK 1500) → `sw-a2`(无 ACK)、`sw-data`/`sw-root`、`sw-down`、`sw-off`、`sw-save` |
| 边界 | 测试服 `103.82.54.63` 未连接、未读写；未合并、未打 tag、未改版本号（0.4.27） |

## 2. 逐项结果

### 2.1 route 逐跳 warning —— 通过

| 用例 | 结果 |
| --- | --- |
| 单跳、未配 ACK（`sw-noack`） | **PASS**：202、16ms、`warning:"unverified"`、`steps[0].warning:"unverified"`、`unacked:["sw-noack"]` |
| 两跳（`sw-a1` 配 ACK 静默 + `sw-a2` 无 ACK） | **PASS**：202、1519ms、外层 `warning:"ack-timeout"`；`steps[0].warning:"ack-timeout"`、`steps[1].warning:"unverified"`；`unacked:["sw-a1","sw-a2"]` |
| 单跳、配了 ACK 静默（`sw-ack`） | **PASS**（回归）：202、1518ms、`ack-timeout`、`steps[0].warning:"ack-timeout"` |

即致命度取最严重一跳、跳级 warning 各自保留、`unacked` 齐全，硬编码已消除（[commands.js#L295-L307](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L295-L307)、[commands.js#L1002-L1032](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L1002-L1032)）。

### 2.2 ISSUE-9：`ack_off` 保留原 spec —— 通过

| 用例 | 结果 |
| --- | --- |
| 关闭 ACK 保存 | **PASS**：落库 `ack:false` + `ack_off:{topic:"heartbeat",match:"msg_id",timeout_ms:1500}`（原 1500ms 保住） |
| 重新勾选保存（`ack:true`） | **PASS**：恢复 `ack.timeout_ms = 1500`，不是 15000 |
| 伪造 `ack_off`（关闭态，`timeout_ms:9999`） | **PASS**：被丢弃，`ack_off` 仍是服务端那份 1500ms |
| 伪造 `ack_off`（恢复态） | **PASS**：被丢弃，`ack` 仍为 1500ms |
| 界面路径 | **PASS**：勾选框初始勾选且隐藏 spec 带 1500 → 取消保存（200，`ack:false`+`ack_off`）→ 重开设备未勾选但 spec 回填 1500 → 重新勾选保存（200，`ack.timeout_ms=1500`） |

### 2.3 ISSUE-10：失败原因留痕 —— 通过

| 用例 | 结果 |
| --- | --- |
| 502（broker 18839 不可达） | **PASS**：route 502，`customs["sw-down"].last_error = "transport-connect"`，快照可见；`steps=[]` |
| 4xx（HTTP 桩返回 400） | **PASS**：命令 400，`customs["sw-http"].last_error = "transport-error"`，`switches.error` 同步可见 |
| 成功后清空 | **PASS**：把 `sw-down` 改回可达 broker → route 202 → `last_error` 归 `null` |

## 3. 回归

| 用例 | 结果 |
| --- | --- |
| `ack_msg_id`：data 形态 | **PASS**：202、无 `warning`、`ack` 非 false |
| `ack_msg_id`：根上形态 | **PASS**：202、无 `warning` |
| 状态解析 `position/switching/out_count/ports` | **PASS**：`position=1 ports={in:ant1} switching=false out_count=5` |
| 无 ACK 202 | **PASS**（2.1 单跳） |
| broker 不可达 502 | **PASS**（2.3） |
| 保存 → route、`configured`/`protocol` | **PASS**：`true` / `"mqtt"` |
| 关闭 ACK 的设备（`sw-off`） | **PASS**：202、`ack:false`、`warning:"unverified"`（上一轮的 ISSUE-8 现象已消除） |
| 专项套件 | **311 通过 / 0 失败**（`evidence/pr14e-regression-311.txt`） |
| 全量 `npm test` | **1058 通过 / 0 失败 / 0 跳过**（`evidence/pr14e-full-suite-1058.txt`，上一版 1055，+3 为本 PR 新增） |

## 4. 观察项（不阻塞，供后续排期）

1. **4xx 的错误原因被压平成 `transport-error`**：HTTP 传输层对非 2xx 返回 `{ok:false,status:400}` 而没有 `error` 字段，`custom.last_error` 只能记到通用值，设备页看到的仍是"传输错误"，无法区分"设备拒绝参数"和"链路不通"。建议带上 `detail`（例如 `transport-status:400`）。
2. **写-only 设备永远 `online:true`**：`sw-down` 没有 `state` 字段，轮询恒成功，`online` 不会翻 `false`；而 `switches.error`/`status.error` 按设计只在离线时透出，所以这两处看不到上一次的下发失败原因（`customs.last_error` 有）。属既有投影取舍，列此备查。
3. `GET /api/analysis/paths?hours=2` 仍返回 400 `call-required`（既有，OP 页轮询会持续打日志）。

## 5. 清理与工作区

- 实例（57581）、broker（18830）、HTTP 桩（18888）、浏览器与夹具全部停止；`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；`git diff` 为空；版本号仍 `0.4.27`；未合并/未打 tag/未发版；测试服真实设备未接触。
- 当前分支 `pr14-981e7b7`（非 detached HEAD）。本轮沙箱重置曾清空上一轮的 `verification/`（其中报告与脚本），本目录为重建版本。

## 6. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 981e7b7 | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)
node verification/e2e-scripts/broker2.mjs        # 18830
node verification/e2e-scripts/http400.mjs        # 18888
node verification/e2e-scripts/pr14e-seed.mjs
node verification/e2e-scripts/pr14e-api.mjs      # 1/2/3/回归
node verification/e2e-scripts/pr14e-ui.mjs       # 勾选框 ack_off 恢复
npm test
```
