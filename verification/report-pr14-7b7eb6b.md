# dx-compass PR #14 复验报告（提交 7b7eb6b）

- 分支 / 提交：`fix/mqtt-switch-ack-clean` / `7b7eb6b`（相对 `981e7b7`：4 文件 +169/−32）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：通过（Pass）**。心跳作为回读证据、`decode` 的 string 分支全部按描述工作，回归与两套测试全绿（专项 314、全量 1061，0 失败）。

## 1. 环境（隔离）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15 |
| 实例 | `git archive 7b7eb6b` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite |
| broker / 假设备 | `aedes` `127.0.0.1:18830`；静默（只收不回执）、`msg_id`、`ack_msg_id` 三类，均 1.5s 上报心跳 |
| 关键夹具 | `sw-hb`（只有心跳读字段、无 readback 端口，poll 1s）、`sw-hb2`（poll 600s，用于"心跳早于下发"）、`sw-dec`（string/enum/json/缺字段）、`sw-noack`、`sw-a1`→`sw-a2`（两跳）、`sw-data`/`sw-root`、`sw-down`、`sw-off`、`sw-save9` |
| 边界 | 测试服 `103.82.54.63` 未接触；未合并、未打 tag、未改版本号（0.4.27） |

## 2. 逐项结果

### 2.1 只有心跳、无 readback —— 通过

| 用例 | 结果 |
| --- | --- |
| 只有心跳的设备 | **PASS**：`last_readback=2027-01-01T18:07:19.371Z`、`age_ms=350`、`status.last_report` 有值（此前为空） |
| 设备页显示 | **PASS**：卡片显示「在线 最近上报 02:07:41」，表单/卡片均无「从未上报」 |
| 心跳晚于下发 | **PASS**：route 后 1646ms 转 `state=verified`、`verified=true`、`status.state=online`、`status.online=true` |
| 心跳早于下发（poll 600s） | **PASS**：`state=unverified`、`verified=false`，`last_readback` 保持下发前那次心跳（与下发前一致），`age_ms=15074`、`status.state=unverified` |

即回读时间按 `state.last_readback_ms → entry.last_report_ms → custom.last_report_ms` 三级取（[service.js#L290-L322](file:///workspace/dx-compass-a4emwlpd/lib/devices/service.js#L290-L322)），心跳晚于 `last_command_ms` 才升级为 verified。

### 2.2 `decode` 的 string 分支 —— 通过

| 用例 | 结果 |
| --- | --- |
| `data.state:"ok"`（string） | **PASS**：解析为 `"ok"`，不再是 `0` |
| `enum`（`{'0':'off','1':'on'}`，心跳 `mode:1`） | **PASS**：`"on"` |
| `json`（`ports`） | **PASS**：`{in:"ant5"}` 原样对象 |
| 缺字段（`data.not_there`） | **PASS**：不出现该键，其余值照常解码，无报错 |

### 2.3 回归 —— 通过

| 用例 | 结果 |
| --- | --- |
| route 逐跳 warning | **PASS**：单跳 `unverified`；两跳 `ack-timeout` + `steps=[ack-timeout, unverified]` + `unacked=[sw-a1,sw-a2]` |
| `ack_msg_id` 两形态 + 状态解析 | **PASS**：data/root 均 202 无 warning；`position=1 ports={in:ant1} switching=false out_count=5` |
| ACK 勾选 / `ack_off` | **PASS**：关闭 → `ack:false` + `ack_off.timeout_ms=1500`；重开 → `1500`；伪造 `9999` 被忽略 |
| 502 `last_error` | **PASS**：`transport-connect` 写入并在快照可见 |
| 保存 → route、configured/protocol | **PASS**：201 → 202，`configured:true`、`protocol:"mqtt"` |

## 3. 套件

| 套件 | 结果 |
| --- | --- |
| 专项（devices / switch-link / custom-kernel / custom-transport / op-seat-model / architecture / device-access / devices-error-codes / i18n 等） | **314 通过 / 0 失败** |
| 全量 `npm test` | **1061 通过 / 0 失败 / 0 跳过**（上一版 1058，+3 为本 PR 新增） |

## 4. 观察项

1. **"心跳"依赖 read 字段**：自定义设备只有声明了 `read` 字段（哪怕只有一个 `string` 状态）才会被轮询并产生上报时间；纯 presence（lwt/heartbeat）且无任何 `read` 字段的设备仍不会被轮询（[poll.js#L36-L46](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/poll.js#L36-L46) 的设计），这类设备依旧显示"从未上报"。若现场有"只发心跳、不带任何可读字段"的设备，需要显式加一个心跳读字段才能享受本次修复。
2. 上一轮记录的 ISSUE-11（4xx 的 `last_error` 压平成 `transport-error`）与 ISSUE-12（写-only 设备恒在线）本轮未改动，仍适用。

## 5. 清理与工作区

- 实例（57581）、broker（18830）、浏览器与夹具均已停止，`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；`git diff` 为空；版本号仍 `0.4.27`；未合并/未打 tag/未发版。
- 当前分支 `pr14-7b7eb6b`（非 detached HEAD）。说明：本沙箱在多轮切换分支时会清掉未跟踪目录，因此本轮验证脚本先存放在 `/home/trae/dx-verify/scripts`，收尾时复制回 `verification/e2e-scripts/`（两者内容一致）。

## 6. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 7b7eb6b | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)
node verification/e2e-scripts/broker2.mjs     # 18830
node verification/e2e-scripts/seed.mjs
node verification/e2e-scripts/f1-api.mjs      # 心跳/解码/回归
node verification/e2e-scripts/f1-ui.mjs       # 设备页上报时间
npm test
```
