# dx-compass PR #11 验证报告（提交 143bec9）

- 分支/提交：`trae/agent-04d41de6a6ecec88` / `143bec9`（父提交 `a891e95`）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- 范围：ACK 超时改按「已下发未验证」处理、自定义切换器 `configured`/`protocol` 投影、设备页 `ack-timeout` 文案、保存时保留 ACK
- 结论：**有条件通过（Conditional Pass）**。主修复行为全部按描述工作；发现 2 个需要在本 PR 内修掉的缺陷（ACK 关闭语义、OP 黄色提示可见性），另有 1 个既有高影响问题（MQTT 连接失败被永久缓存）与 1 个低风险项。详见[问题清单](file:///workspace/dx-compass-a4emwlpd/verification/issues.md)。

## 1. 验证环境与方法（隔离，不接触现场）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15（`node_modules` 按 `package.json` 安装） |
| 平台实例 | 仓库副本 `/tmp/dx-e2e/app`，`node-red -u /tmp/dx-e2e/app -p 57581`，全新 SQLite（`dxcompass`），临时 `DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json` |
| MQTT broker | 真实 broker：`aedes@0.51.3` 监听 `127.0.0.1:18830`（另有 18831 用于连接恢复实验） |
| 假设备 | ① `e2e/swack/command` 只订阅不回执（现场 1 切 5 行为）；② `e2e/swok/command` 收到后在 `e2e/swok/heartbeat` 回 `msg_id` |
| 浏览器 | Chromium（`/opt/google/chrome/chrome`）+ `playwright-core@1.49.1`（仅验证用临时安装，未改 `package.json`） |
| 夹具 | 全部为临时 fixture，仅存在于隔离副本；测试服 `103.82.54.63` 未连接、未读写 |

设备通过界面同源 REST 端点创建：`POST /api/devices {action:'save'}`、`{action:'rf-link'}`，命令走 `POST /api/devices/:id/command`；席位通过 `X-DX-Seat` 头（`S1`…）指定，未伪造 N1MM UDP。

> 环境注记（非产品缺陷）：本机镜像缺 `make`、Python 3.13 无 `distutils`，`npm install` 无法本地编译 `sqlite3`；改用 npmmirror 的 `sqlite3 v5.1.7 napi-v3 linux-x64` 预编译二进制后实例可正常起。`install.sh` 的 build-essential 前置检查在目标机仍需单独确认。

## 2. 逐项验证结果

| # | 需求 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 假 MQTT 设备只订阅不回执：route 202、`commanded` 写入、`state=unverified`、前端黄色、不弹红、不回滚 | **通过（附 UX 缺陷 ISSUE-2）** | 见 2.1 |
| 2 | 会回 ACK 的设备：原有成功路径不受影响 | **通过** | 见 2.2 |
| 3 | broker 不可达/发布失败：仍 502，且不写 `commanded` | **通过** | 见 2.3 |
| 4 | 设备页：`ack-timeout` 文案；自定义切换器 `configured:true`/`protocol:mqtt`；保存保留 ACK；显式 `ack:null` 才关闭 | **部分通过**：文案/投影/保留通过，`ack:null` 对**预设设备不生效**（ISSUE-1） | 见 2.4 |
| 5 | 补「保存(201) → route(202)」界面级端到端用例 | **通过**（界面保存 201；界面点天线后服务端 202 并写入未验证态） | 见 2.5 |
| 6 | 回归 devices、switch-link、custom-kernel、op-seat、architecture 等 | **通过**：289 项专项 + 全量 1042 项，0 失败 | 见 3 |

### 2.1 不回执设备（核心场景）

route 请求（浏览器真实点击 + 直接调接口各一次）：

```json
HTTP 202
{"ok":true,"target_antenna_id":"ant-20",
 "steps":[{"device_id":"sw-ack","port":"in","outlet":"ant1","status":202}],
 "preempted":[],"ack":false,"warning":"ack-timeout","unacked":["sw-ack"]}
```

- 运行态快照：`state=unverified`、`commanded={"in":"ant1"}`、`online=true`、`stale=false`；随后每 2s 的自定义轮询报 `transport-timeout` 也不会把 `unverified`/`commanded` 冲掉（193 次轮询后复查仍一致）。
- 直连 `select`（不经 route）：同前缀 `ack:false` + `warning:"ack-timeout"` + `state:"unverified"`，`commanded` 落到 `{"in":"ant2"}`。
- 浏览器（OP 视图点 `20m Yagi`）：
  - 反馈行文本「已发送，设备未回执」，类名 `op-device-result warn`，计算色 `rgb(241, 196, 15)`（黄）；
  - 未出现 `#opToast` 红字提示（`toasts=[]`）；
  - 天线 chip 点击前后类名一致（`op-antswitch-btn free`），界面没有回滚成失败态；
  - **但**该黄色行仅存在 22–33ms 就被紧随的 `loadDevices()` 重绘清空；持续可见的是 `#opAntSwitchNote` 的「通路命令已下发，设备尚未回读证实」，而它因 CSS 级联实际渲染为灰色 `rgb(138,151,165)`（ISSUE-2）。
- 证据：`evidence/e2e-api-transcript.txt`、`evidence/e2e-ui-transcript.txt`、`evidence/op-yellow-transient.png`、`evidence/op-persistent-unconfirmed.png`、`evidence/mqtt-broker-frames.txt`（可见 `msg_id` 注入与静默设备收帧）。

### 2.2 会回 ACK 的设备

`e2e/swok` 假设备按 `msg_id` 回 heartbeat：route 202（63ms 内返回），无 `ack`/`warning` 字段，`commanded` 正常写入，`state=unverified`（自定义设备无回读，与改动前一致）。即"成功路径"的语义、状态码、前端文案（绿色「指令已发送」）均未改变。

### 2.3 broker 不可达 / 发布失败

新建设备 `sw-down` 指向无人监听的 `127.0.0.1:18839`：

```json
HTTP 502 {"ok":false,"error":"transport-connect","failed_device_id":"sw-down","applied":[]}
```

`commanded=null`、`state` 保持 `waiting`（未被写成已下发）。route 与 select 两条路径一致。

### 2.4 设备页 / 保存语义

- 快照投影：`sw-ack`、`sw-ok`、`switch-1`（界面新建）均 `configured:true`、`protocol:"mqtt"`（修复前会回落成 `relay`/未配置）。
- `ack-timeout` 文案：`public/js/pages/devices-page.mjs` 已把 `ack-timeout`/`ack-id-missing` 接到 `dev.error.*`；中文为「等待设备确认超时（未重发，请确认设备状态）」。注：修复后 ack 超时不再以错误形式返回，这两个映射在生产路径上基本不可达（ISSUE-4）；9 个附加语言无该词条（回落英文）。
- 普通保存（表单回传 access 不带 `ack`）：`{"topic":"heartbeat","match":"msg_id","timeout_ms":1500}` → 保存后仍为 1500，**保留生效**。
- 显式 `ack:null`：
  - 非预设自定义切换器：`ack` 变 `undefined`，**关闭生效**（与新增单测一致）；
  - **预设设备（`preset:"dx-json-switch"`，现场最可能的形态）：`ack` 未被关闭，反而被写回预设默认 15000ms**（原 1500ms 被覆盖）。见 ISSUE-1。

### 2.5 「保存(201) → route(202)」界面级端到端

- 界面操作路径：登录 → 菜单「设备」→ 调色板双击「切换器」→ 名称、接入方式 `custom`、协议 `mqtt`、预设 `dx-json-switch`、host/port/topic → 保存。
  捕获到 `POST /api/devices`：`preview 200` + **`save-batch 201`**（`id_map {"draft-1":"switch-1"}`），即界面保存确实拿到 201。
- 之后在 OP 视图点击该设备链路的天线 `40m Dipole`：服务端状态变为 `state=unverified`、`commanded={"in":"ant1"}`、`online=true`（202 已受理）；OP 显示「通路命令已下发，设备尚未回读证实」，无红色 toast、chip 类名不变（未回滚）。
- 同一序列的纯接口复跑（保存新设备 201 → route 202）见 `evidence/e2e-api-transcript.txt` 的 T5 段。
- 说明：本用例的射频连线仍由接口补建（界面拖线不属本 PR 范围）；界面侧只覆盖"保存"与"点天线"两个动作。

## 3. 回归

| 套件 | 结果 |
| --- | --- |
| `devices` `switch-link` `custom-kernel` `custom-transport` `op-seat-model` `architecture` `device-access` `devices-error-codes` `i18n-dictionary` | 289 通过 / 0 失败（`evidence/regression-289.txt`） |
| 全量 `npm test`（`node --test`） | 1042 通过 / 0 失败 / 0 跳过（`evidence/full-suite-1042.txt`） |

## 4. 问题清单（摘要）

| ID | 级别 | 标题 | 是否本 PR 引入 |
| --- | --- | --- | --- |
| ISSUE-1 | 中 | 预设设备的显式 `ack:null` 无法关闭 ACK，且会把已有超时改回预设 15000ms | 是（新语义未覆盖预设分支） |
| ISSUE-2 | 中 | OP 黄色「已发送，设备未回执」只存在 22–33ms，持久提示因 CSS 级联显示为灰色 | 是（新提示未落到持久位） |
| ISSUE-3 | 高（既有） | MQTT 首次连接失败被永久缓存：broker 恢复后仍 502，必须重启 Node-RED | 否（但直接影响本 PR 的现场效果） |
| ISSUE-4 | 低 | `ack-timeout`/`ack-id-missing` 设备页映射在修复后基本不可达；多语言缺词条 | 是（映射新增） |

完整复现步骤、证据与修复建议见 [issues.md](file:///workspace/dx-compass-a4emwlpd/verification/issues.md)。

## 5. 清理与工作区状态

- 所有 fixture / 隔离实例 / 假设备 / 截图源文件均在 `/tmp/dx-e2e`，验证结束后已删除；仓库内未生成 `dxcompass`、`var/`、`context/` 等运行时产物。
- 仓库仅新增本报告目录 `verification/`（未 `git add`、未提交），`git diff` 为空；`git status --porcelain` 仅列出 `?? verification/`。
- 未合并、未打 tag、未改版本号（`package.json` 仍 0.4.27）；未连接或修改测试服 14 台真实设备数据。
- 本地 `node_modules/`、`package-lock.json` 为安装/验证产物，均已被 `.gitignore` 覆盖，不属于交付内容。

## 6. 复跑方式

```bash
# 1) 隔离实例（示例）
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 143bec9 | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)

# 2) 假 broker + 假设备
node /workspace/dx-compass-a4emwlpd/verification/e2e-scripts/broker.mjs

# 3) 用例（脚本内 BASE 默认 http://127.0.0.1:57581）
node verification/e2e-scripts/t12-ack.mjs
node verification/e2e-scripts/t3b-down.mjs
node verification/e2e-scripts/t4-save.mjs
node verification/e2e-scripts/t5-save-route.mjs
node verification/e2e-scripts/flap.mjs 1   # + 起 18831 broker + 重启实例，验证 ISSUE-3
node verification/e2e-scripts/ui-op.mjs                # 浏览器：OP 黄色提示/不回滚
node verification/e2e-scripts/ui-save-route.mjs        # 浏览器：界面保存 201
```

脚本头部假定 `node_modules` 位于 `/workspace/dx-compass-a4emwlpd`，且 `playwright-core`/`aedes` 已临时安装（`npm i --no-save playwright-core aedes`）。
