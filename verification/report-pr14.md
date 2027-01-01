# dx-compass PR #14 复验报告（提交 9a09ec9）

- 分支 / 提交：`fix/mqtt-switch-ack-clean` / `9a09ec98dddfdb5c0c3073efffa7aacef6dd8840`（PR #11 的干净重建）
- 基线：`631cc98`（origin/main）+ 4 个提交：`d7496ab` → `82f01bf` → `1f6ddfc` → `9a09ec9`
- 与上一轮 `143bec9` 的差异：7 个文件、+126/−8（`access.js`、`presets/index.js`、`op.css`、`op-page.mjs`、`i18n-gap.js`、`architecture.test.js`、`device-access.test.js`）；`verification/` 已从提交树移除（`git ls-tree 9a09ec9 verification/` 为空，上一分支 `a567ca5` 为 4 项），与"只删 verification 产物"的说法一致
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- 结论：**阻塞（Blocked，不予通过）**
  - ISSUE-2（OP 黄色未回执提示）**已真正修好**，本轮 5 项判定全部通过；
  - ISSUE-1 **只修好一半**：显式 `ack:null` 能关闭，但"关闭后再次保存仍保持关闭"**仍然失败**（ACK 被预设填回 15000ms）；
  - 新增/暴露 **ISSUE-5（高）**：预设默认 `ack.timeout_ms=15000` 与浏览器请求默认超时 `15000ms` 撞车，默认配置设备在 OP 上**仍显示常驻红色「指令发送失败」**，而服务端其实已经切过去了；
  - 另确认一个**既有缺陷 ISSUE-6（中）**：设备页编辑已存在的预设切换器，保存必 400。

问题详情见[复验问题清单](file:///workspace/dx-compass-a4emwlpd/verification/issues-pr14.md)。

## 1. 验证环境（隔离，未接触现场）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15 |
| 被验实例 | `git archive 9a09ec9` → `/tmp/dx-e2e/app`，`node-red -u /tmp/dx-e2e/app -p 57581`，全新 SQLite `dxcompass`，临时 `DX_AUTH_FILE` |
| 对照实例 | `git archive origin/main`（`631cc98`）→ `/tmp/dx-e2e/app-main`，端口 57582，仅用于判定缺陷是否本 PR 引入 |
| MQTT broker | 真实 broker：`aedes@0.51.3` 监听 `127.0.0.1:18830` |
| 假设备 | ① `e2e/swack/command` 只订阅不回执（现场 1 切 5 行为）；② `e2e/swok/command` 收到后回 `msg_id` |
| 浏览器 | Chromium（`/opt/google/chrome/chrome`）+ `playwright-core@1.49.1` |
| 夹具 | 全部为临时 fixture（`sw-ack`/`sw-ok`/`sw-pr14`/`sw-down`/`switch-1` 等），仅在隔离副本；测试服 `103.82.54.63` 未连接 |

本机镜像缺 `make`、Python 3.13 无 `distutils`，`npm install` 无法本地编译 `sqlite3`，沿用上一轮的 npmmirror 预编译二进制，未重装依赖。`cdcc6e7` 已不在远端（`git fetch origin cdcc6e7` → 无法找到远程引用），因此以"与 `143bec9` 的 diff"作为代码树比对口径。

## 2. 两个重点问题的复验结果

### 2.1 ISSUE-1：显式 `ack:null` 关闭 ACK —— 部分通过，**"再次保存仍关闭"仍失败**

固定序列（预设 `dx-json-switch`，表单形状与 `customAccessValues()` 一致，不带 `ack` 键），同时读快照与数据库 `access_json` 原文：

| 步骤 | 操作 | 快照 `access.ack` | 库里是否有 `ack` 键 | 判定 |
| --- | --- | --- | --- | --- |
| I1-a | 首次创建（不带 ack） | `{topic:heartbeat, match:msg_id, timeout_ms:15000}` | 是 | 通过（套预设默认值，符合预期） |
| I1-b | 显式 `ack:null` | 无 | **否** | **通过（本轮修好的部分）** |
| I1-c | 再次普通保存（表单不带 ack） | `{…timeout_ms:15000}` | **是（被填回）** | **失败** |
| I1-d | 第三次保存 | `{…timeout_ms:15000}` | 是（被填回） | **失败** |
| I1-e | 重新 `ack:null` 后下发 route | 关闭态 | 否 | 通过：`202`、`elapsed_ms 12`、`state=unverified`、`commanded={in:ant1}`（关闭后不再等 15s，语义正确） |

**根因**：关闭状态没有被持久化。[schema.js#L536-L580](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/schema.js#L536-L580) 把 `ack:null` 归一成"不写这个键"，于是入库后**无法区分"从未配置过 ACK"与"用户显式关闭"**；下一次保存时 [access.js#L533](file:///workspace/dx-compass-a4emwlpd/lib/devices/access.js#L533) 取到的 `previous.ack` 是 `undefined`，[presets/index.js#L67](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/presets/index.js#L67) 的 `out.ack === undefined` 判定再次补上预设默认 15000ms。

本轮新增单测（`device-access.test.js`）之所以通过，是因为它手工构造了 `access_json` 里含 `"ack": null` 的存量记录——真实保存路径从不写这个键。这也是"代码改了、测试绿了、现场仍然错"的原因。

**修复建议**（最小改动、已验证推理）：让"关闭"成为可持久化状态，例如 `schema.normalize()` 对显式 `ack:null` 写入 `value.ack = null`（`JSON.stringify` 会保留 null），并把单测改成"先走一次真实保存、再用它的返回值作为 `existing` 复跑"，而不是手写 fixture。

### 2.2 ISSUE-2：OP 黄色「已发送，设备未回执」——**已修好**

浏览器实测（`sw-ack` 不回执，ack 1500ms；点击 `20m Yagi`）：

| 判定 | 结果 | 证据 |
| --- | --- | --- |
| 6s 后文本仍是「已发送，设备未回执」 | **PASS**（200ms/1s/2.5s/4s/6s 五次采样一致，跨多轮快照重绘） | `evidence/pr14-ui-op.txt` |
| 计算色为黄 | **PASS** `rgb(241, 196, 15)` | 同上 |
| 类名含 `op-antswitch-pending` | **PASS** `op-bottom-note op-antswitch-pending` | 同上 |
| 不弹红字 toast | **PASS** `toasts []` | 同上 |
| 天线 chip 未回滚 | **PASS** `op-antswitch-btn free` 前后一致 | 同上 |
| 快照重绘后不清空 | **PASS** note 时间线只有两次变化（初始态 → 未回执），没有被 `loadDevices()` 打回空串 | 同上 |

上一轮的两个成因都已消除：反馈改为写常驻状态并在 `renderAntSwitch()` 重绘后恢复（不再写会被重建的 `.op-device-result`），且 [op.css](file:///workspace/dx-compass-a4emwlpd/public/css/op.css#L1115-L1121) 新增 `.op-bottom-note.op-antswitch-pending{color:var(--yellow)}` 压过 `.op-bottom-note` 的灰色。顺带确认：`info.unconfirmed` 的「通路命令已下发，设备尚未回读证实」现在也是黄色（上一轮是灰色）。
截图：`evidence/pr14-op-unacked.png`。

## 3. 回归结果

| 用例 | 结果 | 证据 |
| --- | --- | --- |
| 不回执设备 route：`202` + `ack:false` + `warning:ack-timeout` + `state=unverified` + `commanded` 写入 | 通过（`elapsed_ms 1511`，ack 1500ms） | `evidence/pr14-t12-ack.txt` |
| 直连 `select`（不经 route） | 通过（`202`、`ack:false`、`state:unverified`、`commanded={in:ant2}`） | 同上 |
| 会回 ACK 的设备 | 通过（`202`、无 `ack/warning`、`elapsed_ms 61`、`commanded` 正常） | 同上 |
| broker 不可达 | 通过（`502 transport-connect`、`elapsed_ms 10`、`commanded=null`、`state=waiting`） | `evidence/pr14-t3b-down.txt` |
| 保存(201) → route(202)（接口级） | 通过（`save 201 created true` → `route 202 ack:false`） | `evidence/pr14-t5-save-route.txt` |
| 保存(201) → route(202)（界面级） | 保存 201 通过；点天线后**未拿到 202**（浏览器 15s 中止，见 ISSUE-5） | `evidence/pr14-ui-save-route.txt` |
| 设备页 `configured` / `protocol` 投影 | 通过（`configured:true`、`protocol:"mqtt"`，含界面新建的 `switch-1`） | t12/t5 输出 |
| 保存保留 ACK / 显式 null 关闭（非预设） | 通过（不带 ack 保留 1200ms；`ack:null` → 关闭；预设设备 `ack:null` → 关闭） | `evidence/pr14-t4-save.txt` |
| `ack-timeout` 文案与 11 语种词条 | 通过（新增守护测试覆盖 `dev.error.ack-timeout`/`ack-id-missing` × 11 语言） | `evidence/pr14-regression-293.txt` |
| 专项套件（devices、switch-link、custom-kernel、custom-transport、op-seat-model、architecture、device-access、devices-error-codes、i18n-dictionary、main-i18n） | **293 通过 / 0 失败** | 同上 |
| 全量 `npm test`（`node --test`） | **1045 通过 / 0 失败 / 0 跳过**（上一轮 1042，+3 为本 PR 新增用例） | `evidence/pr14-full-suite-1045.txt` |

## 4. 结论与阻塞项

**阻塞项（必须修）**

1. **ISSUE-1 后半段**：预设设备"关闭 ACK 后再保存又被填回 15000ms"仍然存在（I1-c/I1-d）。这与 PR 声称的"保持显式关闭的 ACK"不一致，且会让现场设备每次切换多等 15 秒。
2. **ISSUE-5**：预设默认 ack 15000ms + 浏览器默认请求超时 15000ms，浏览器先中止（`net::ERR_ABORTED`），界面常驻红色「指令发送失败」并反复弹 toast，而服务端在 15011ms 返回 `202` 且已写入 `commanded`。对"现场 1 切 5 只收不回执"的默认设备，本 PR 想要的黄色提示在界面上看不到——看到的恰恰是相反的红色失败。

**已关闭**

- ISSUE-2（OP 黄色未回执提示不可见 / 被灰色覆盖）。

**既有问题（不阻塞本 PR 合入，但建议一并排期）**

- ISSUE-6：设备页编辑已存在的预设切换器保存必 400（`invalid-command-param: select.outlet 需要 range`）；在 `631cc98` 上同样复现，属既有缺陷。它同时挡住了"从界面关闭 ACK / 再保存"的整条操作路径。

## 5. 清理与工作区状态

- 所有隔离实例（57581 / 57582）、假 broker（18830）、浏览器与 fixture 均已停止；`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；`git status --porcelain` 仅 `?? verification/`；`git diff` 为空。
- 未合并、未打 tag、未改版本号（`package.json` 仍 `0.4.27`）；未连接或修改测试服 14 台真实设备数据。
- 仓库当前在本地分支 `fix/mqtt-switch-ack-clean`（`9a09ec9`），非 detached HEAD。

## 6. 复跑方式

```bash
# 1) 隔离实例
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 9a09ec9 | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)

# 2) 假 broker + 假设备
node verification/e2e-scripts/broker.mjs

# 3) 夹具与用例（脚本内 BASE 默认 http://127.0.0.1:57581）
node verification/e2e-scripts/pr14-seed.mjs        # radio-1 -> sw-ack -> ant-20 / ant-10
node verification/e2e-scripts/pr14-issue1.mjs      # ISSUE-1 三步保存 + route 时延
node verification/e2e-scripts/t12-ack.mjs          # 不回执 / 回执 / 直连 select
node verification/e2e-scripts/t3b-down.mjs         # broker 不可达 502
node verification/e2e-scripts/t5-save-route.mjs    # 保存 201 -> route 202（接口级）
node verification/e2e-scripts/t4-save.mjs          # ACK 保留 / 关闭
node verification/e2e-scripts/pr14-ui-op.mjs       # ISSUE-2：黄色提示常驻
node verification/e2e-scripts/pr14-ui-ack.mjs      # 设备页保存（当前被 ISSUE-6 的 400 挡住）
node verification/e2e-scripts/pr14-ui-save-route.mjs  # 界面保存 201 -> OP 点天线（ISSUE-5 现场）
node verification/e2e-scripts/pr14-issue5-timeout.mjs # 服务端 15.0s 应答 vs 浏览器 15s 超时

# 4) 套件
node --test tests/devices.test.js tests/switch-link.test.js tests/custom-kernel.test.js \
  tests/custom-transport.test.js tests/op-seat-model.test.js tests/architecture.test.js \
  tests/device-access.test.js tests/devices-error-codes.test.js tests/i18n-dictionary.test.mjs \
  tests/main-i18n.test.mjs
npm test
```

脚本头部假定 `node_modules` 位于 `/workspace/dx-compass-a4emwlpd`，且 `playwright-core`/`aedes` 已临时安装（`npm i --no-save playwright-core aedes`）。
