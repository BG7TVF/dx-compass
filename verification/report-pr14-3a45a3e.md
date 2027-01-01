# dx-compass PR #14 复验报告（提交 3a45a3e）

- 分支 / 提交：`fix/mqtt-switch-ack-clean` / `3a45a3e835eb12da3cad555a56001c82a50440e9`
- 相对上一轮 `9a09ec9`：11 个文件、+243/−17；`verification/` 不在提交树（`git ls-tree 3a45a3e verification/` 为空）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：通过（Pass）**。本轮重点的 4 个修复点全部按描述工作，回归与套件全绿；另记录 1 项既有缺陷（状态读数可能长时间停留在旧缓存）与 1 项既有高风险问题（MQTT 连接失败永久缓存，本轮未改动、未复测），均不阻塞本 PR 合并。

## 1. 验证环境（隔离，未接触现场）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15 |
| 被验实例 | `git archive 3a45a3e` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite，临时 `DX_AUTH_FILE` |
| MQTT broker | 真实 broker `aedes@0.51.3` 监听 `127.0.0.1:18830` |
| 假设备 | ① `e2e/swack` 只收不回执；② `e2e/silent` 静默（预设默认 ack 15s）；③ `e2e/ackdata` 回 `data.ack_msg_id`；④ `e2e/ackroot` 回根上 `ack_msg_id`；后两者每 1.5s 周期上报 heartbeat |
| 浏览器 | Chromium（`/opt/google/chrome/chrome`）+ `playwright-core@1.49.1` |
| 夹具 | 临时 fixture（`sw-ack`/`sw-slow`/`sw-data`/`sw-root`/`sw-off`/`sw-down`/`sw-save` 等），测试服 `103.82.54.63` 未连接、未读写 |

## 2. 逐项结果

### 2.1 ISSUE-1b：显式关闭 ACK 持久化 —— 通过

真实 `POST /api/devices {action:'save'}` 走完整链路（含落库），并直接读 SQLite 原文核对：

| 步骤 | 结果 |
| --- | --- |
| 创建时带 `ack:null` | 201；`access.ack === false`，库里 `"ack": false`（布尔，键存在） |
| 第二次普通保存（表单不带 ack） | 200；仍 `false` |
| 第三、四次连续普通保存 | 200；仍 `false` |
| 重新 `ack:{timeout_ms:1500}` → `ack:null` → 普通保存 | 1500 → false → 仍 false |
| 设备页（界面）打开该设备直接保存 | 200；库里仍 `false`；另一台 1500ms 的设备保存后仍 1500ms |

实现核对：`normalizeAck(false|null) → {ack:false}`，`normalize()` 只在 `ack !== null && !== undefined` 时写键，因此"关闭"成为可持久化状态；[access.js#L533](file:///workspace/dx-compass-a4emwlpd/lib/devices/access.js#L533) 取到 `previous.ack === false`，[presets/index.js#L67](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/presets/index.js#L67) 的 `=== undefined` 判定不再填回 15000ms。
证据：`evidence/pr14c-issue1b.txt`、`evidence/pr14c-ui-ack-save.txt`。

### 2.2 ISSUE-5：客户端 25s > 服务端 15s —— 通过（含中止兜底）

浏览器实测（OP 点 `60m Dipole`，`sw-slow` 只收不回执）：

| 场景 | 结果 |
| --- | --- |
| S1 预设默认 `ack.timeout_ms=15000` | 请求未被中止（无 `requestfailed`），**202**、`ack:false`、`warning:ack-timeout`，总耗时 16.5s（15s ack 等待 + 刷新）；提示为黄色「已发送，设备未回执」（`rgb(241,196,15)`），无红字 toast |
| S2 把 ack 超时调到 60000（> 客户端 25s），制造真实中止 | 确实 `net::ERR_ABORTED`（25s），界面**仍显示黄色**「已发送，设备未回执」，**没有**红色「指令发送失败」、无 toast |

实现核对：`sendDeviceCommand` 默认 `timeoutMs = 25000`；OP 的 catch 分支把 `TimeoutError/AbortError` 按"已下发未回执"处理并写常驻提示。
证据：`evidence/pr14c-ui-issue5.txt`、`evidence/pr14c-issue5.png`。

### 2.3 ISSUE-6：设备页编辑既有预设切换器 —— 通过

界面打开一台已存在的预设切换器（`custom_preset=dx-json-switch`），不改任何字段直接保存：

- 请求体带回 `bindings[0].transform.clamp = [1,64]` 与 `command.preset = true`；
- 响应 **200**（上一版是 `400 invalid-command-param: select.outlet 需要 range`）；
- 保存后 ACK 语义不变（关闭的仍 `false`、1500ms 的仍 1500ms）。

证据：`evidence/pr14c-ui-ack-save.txt`。

### 2.4 `ack_msg_id` 与状态解析 —— 通过（附既有刷新观测）

| 用例 | ACK 匹配 | 状态解析 |
| --- | --- | --- |
| A1 `data.ack_msg_id`（协议 §4.10） | **通过**：202、77ms、无 `ack:false`/`warning` | 解析正常（同一设备在 A3/A2 采样到正确值） |
| A2 根上 `ack_msg_id` | **通过**：202、72ms | **通过**：`position=1 switching=false out_count=5 ports={"in":"ant1"}` |
| A3 换出口（`data.ack_msg_id`, ant2） | **通过**：202、70ms | **通过**：`position=2 ports={"in":"ant2"}` |
| A4 切回 ant1 | 通过（202、无 warning） | 运行态仍显示 ant2 —— 见下方观测 |

解析链路核对：`ack.js` 先取 `ack_msg_id/ackMsgId/ack_id/ackId`（根 + `data` 两处），再回退旧 `msg_id` 等；`convert.decode` 对 `data_type=json` 原样返回，因此新增的 `ports` 字段能作为对象解析（不是 `[object Object]`）。

**观测（既有，非本 PR）：运行态读数可能长时间停留在旧缓存。** A1/A4 采样时 `customs[...].values` 仍是上一次的口位（最长观察到 12s 未跟上，而设备侧心跳帧已经带上新口位）。原因在 `read` 固定传 `since: 0`（[custom/index.js#L432-L434](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/index.js#L432-L434)），[mqtt.js#L132-L138](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/mqtt.js#L132-L138) 命中缓存即返回，不再等待新帧；同时保存任意设备会 `customKernel.release()` 关闭共享 MQTT 客户端，使订阅/缓存更新停止。`mqtt.js`、`poll.js` 在本 PR 中未改动（与 `origin/main` 逐字节相同），故判为既有问题，详见问题清单 ISSUE-7。

### 2.5 回归 —— 通过

| 用例 | 结果 |
| --- | --- |
| R1 不回执设备 route | **PASS**：202、`ack:false`、`warning:ack-timeout`、1514ms、`state=unverified`、`commanded={in:ant1}`、`configured:true`、`protocol:"mqtt"` |
| R2 直连 `select` | **PASS**：202、`ack:false`、`state=unverified`、`commanded={in:ant2}` |
| R3 broker 不可达（18839） | **PASS**：502 `transport-connect`、10ms、`commanded=null`、`state=waiting` |
| R4 保存(201) → route(202) | **PASS**：`created:true` → 202、`configured:true`、`protocol:"mqtt"` |
| R5 显式关闭 ACK 的设备 route | **PASS**：202、**9ms**（不再等 15s）、`state=unverified`、`commanded={in:ant1}` |

证据：`evidence/pr14c-regress.txt`。

### 2.6 套件

| 套件 | 结果 |
| --- | --- |
| 专项（devices、switch-link、custom-kernel、custom-transport、op-seat-model、architecture、device-access、devices-error-codes、i18n-dictionary、main-i18n、shared-core） | **305 通过 / 0 失败** |
| 全量 `npm test`（`node --test`） | **1052 通过 / 0 失败 / 0 跳过**（上一版 1045，+7 为本 PR 新增用例） |

证据：`evidence/pr14c-regression-305.txt`、`evidence/pr14c-full-suite-1052.txt`。

## 3. 结论

- 本轮重点的 4 项（ISSUE-1b、ISSUE-5、ISSUE-6、`ack_msg_id`）**全部通过**，行为与描述一致，且都有界面级 + 接口级 + 落库证据。
- 回归 5 项与两套测试全绿，无新增失败。
- 不阻塞合并的既有问题：
  - **ISSUE-7（中，既有）**：自定义设备状态读数可能长时间停留在旧缓存（`since: 0` + 关链路不清缓存/重新订阅），建议单独立项；
  - **ISSUE-3（高，既有，本轮未复测）**：MQTT 首次连接失败被永久缓存，broker 恢复后仍 502，需重启服务。本 PR 未改动该文件。

## 4. 清理与工作区

- 隔离实例（57581）、假 broker（18830）、浏览器与全部 fixture 已停止；`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；`git diff` 为空；版本号仍 `0.4.27`；未合并、未打 tag、未发版；测试服真实设备数据未接触。
- 仓库当前在本地分支 `pr14-3a45a3e`（`3a45a3e`），非 detached HEAD。

## 5. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 3a45a3e | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)

node verification/e2e-scripts/broker2.mjs          # 四台假设备
node verification/e2e-scripts/pr14-seed2.mjs       # 四条链路
node verification/e2e-scripts/pr14-issue1b.mjs     # ISSUE-1b
node verification/e2e-scripts/pr14-ackmsgid.mjs    # ack_msg_id + 状态解析
node verification/e2e-scripts/pr14c-regress.mjs    # R1-R5 回归
node verification/e2e-scripts/pr14-ui-ack-save.mjs # ISSUE-6 + 界面 ACK 保留
node verification/e2e-scripts/pr14-ui-issue5.mjs   # ISSUE-5（含中止兜底，约 60s）

node --test tests/devices.test.js tests/switch-link.test.js tests/custom-kernel.test.js \
  tests/custom-transport.test.js tests/op-seat-model.test.js tests/architecture.test.js \
  tests/device-access.test.js tests/devices-error-codes.test.js tests/i18n-dictionary.test.mjs \
  tests/main-i18n.test.mjs tests/shared-core.test.mjs
npm test
```
