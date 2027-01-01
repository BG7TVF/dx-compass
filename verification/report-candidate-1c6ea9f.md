# dx-compass 0.4.28 候选整合分支发版前复验（head 1c6ea9f）

- 分支 / 提交：`release/0.4.28-candidate` / `1c6ea9f`（`#14 @ 52f7899` + `#15 @ 4bad673` 两次 merge）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：通过（Pass），可发版。** 三项验收（缓存版本位、整合回归、套件）全部达标；附 1 条发版前建议（`settings-model.mjs` 补版本位）与 2 条观察，均不阻塞。

## 1. 缓存版本位与入口一致性 —— 通过

### 1.1 入口版本位（实测 `GET /`）

| 资源 | 期望 | 实测 |
| --- | --- | --- |
| `css/op.css` | 1.6.9 | **PASS** `css/op.css?v=1.6.9` |
| `css/devices.css` | 2.1.2 | **PASS** `css/devices.css?v=2.1.2` |
| `js/i18n-gap.js` | 2.4.29 | **PASS** `js/i18n-gap.js?v=2.4.29` |
| `js/i18n.js` | 2.4.30 | **PASS** `js/i18n.js?v=2.4.30` |
| `js/main.mjs` | 2.4.39 | **PASS** `js/main.mjs?v=2.4.39` |
| `js/pages/op-page.mjs` | 2.4.39 | **PASS** `main.mjs` 内 `?v=2.4.39`（全仓唯一引用） |
| `js/pages/devices-page.mjs` | 2.4.14 | **PASS** `main.mjs` 内 `?v=2.4.14`（全仓唯一引用） |
| `shared/data/devices.mjs` | 2.4.1 | **PASS** 3 处引用一致：`devices-page` / `op-page` / `bigscreen/wall-page` 全部 `?v=2.4.1` |
| `bigscreen/js/i18n.js` | 0.4.23 | **PASS** |

无「同一模块两种版本位」的重复实例（`op-page` / `devices-page` / `shared/data/devices.mjs` 各只有一种写法）。

### 1.2 旧缓存 URL 不会拿到旧内容

| 请求 | 结果 |
| --- | --- |
| `/js/pages/op-page.mjs?v=2.4.38`（旧位） | 200，`cache-control: public, max-age=0`，含新内容（`bandOfKhz`） |
| `/js/pages/op-page.mjs?v=2.4.39` | 200，ETag 与旧位相同（同一文件，内容即最新） |
| `/css/op.css?v=1.6.8`（旧位） | 200，`max-age=0`，74982 字节（= 当前 op.css） |
| `/js/i18n.js?v=2.4.29`（旧位） | 200，`max-age=0`，含 `op.station.outOfBand` |

静态服务统一 `cache-control: public, max-age=0`（大屏 `bigscreen/server.js` 的 JS/CSS 为 `max-age=0, must-revalidate`），浏览器每次都会回源校验，因此旧位 URL 只会拿到当前内容，**不会返回旧文件**。

### 1.3 发版前建议：`settings-model.mjs` 未加版本位（非阻塞）

本候选改了 `public/js/settings-model.mjs`（+12 行，新增 `bandOfKhz` 导出），但它是全仓**唯一没有 `?v=` 的改动资源**，被 6 个模块以相同 URL 引用（`main.mjs`、`op-page`、`qso-page`、`spot-page`、`band-stats-page`、`settings-page`）。

模拟「浏览器/代理仍给旧 settings-model」后实测（[证据](evidence/cand-cache.txt)）：

```
旧 settings-model（无 bandOfKhz）时： {"menuPresent":true,"opButton":true,"qsoRows":0}
控制台问题： ["pageerror: The requested module '../settings-model.mjs' does not provide an export named 'bandOfKhz'"]
```

即新 `op-page` + 旧 `settings-model` = 整站 JS 起不来（只有静态 HTML 骨架）。

**为什么当前不阻塞**：服务端 `max-age=0` 每次回源校验，正常部署不会出现；**为什么仍建议补**：任何一层 CDN / 反代 / 浏览器「离线仍可用」策略把静态资源缓存时间拉长，就会白屏，而且排查成本高。改法很轻：给上述 6 处 import 统一加同一版本位（例如 `?v=2.4.1`）并在 `index.html` 的 `main.mjs` 位号上再进一格。

## 2. 结论栏两态（QSY 表外 / 频率 0） —— 通过

联动开启、本席位已有 20M 判定结论时，实测（[证据](evidence/cand-note.txt)）：

| 频率 | 徽标 / title | 结论栏 |
| --- | --- | --- |
| 14.020 | `20M` / 波段 | 切到单频段天线 20M → 20m Yagi |
| **21.470（QSY 出波段）** | `--` / 当前频率不在已知波段内 | **当前频率不在已知波段内**（不再挂旧 20M 结论） |
| **0（未调谐/未上报）** | `--` / 波段 | **联动已开启，等待频段判定结果**（按未上报处理） |
| 14.020（回波段） | `20M` / 波段 | 切到单频段天线 20M → 20m Yagi |

上一轮报的 ISSUE-15-1 / ISSUE-15-2 已在 `4bad673` 修复并复验通过（表外优先于旧 `last`，`!reported` 走等待文案，[op-page.mjs#L2222-L2240](public/js/pages/op-page.mjs#L2222-L2240)）。

## 3. 整合回归 —— 通过

### 3.1 PR #14（MQTT 切换器）12 项全 PASS（[证据](evidence/cand-f1-api.txt)）

| 项 | 结果 |
| --- | --- |
| 1a 只有心跳、无 readback：`last_readback/age_ms/status.last_report` 不再为空 | PASS |
| 1b 心跳晚于下发 → `state=verified`、`status.state=online` | PASS（1640ms 转 verified） |
| 1c 心跳早于下发 → 仍 unverified，上报时间正确 | PASS |
| 2a `decode()` string 分支 `data.state` 不被兜成 0 | PASS |
| 2b enum 映射 / 2c json 原样 / 2d 缺字段不失败 | PASS |
| 3a route 逐跳 warning（单跳 `unverified`；两跳 `ack-timeout`+`unverified`，`unacked=[sw-a1,sw-a2]`） | PASS |
| 3b `ack_msg_id` 两种形态（data / root）+ 状态解析 | PASS |
| 3c ACK 勾选 / `ack_off` 往返 | PASS |
| 3d 502 写 `last_error` | PASS |
| 3e 保存 → route、`configured`/`protocol` | PASS |

> 说明：首次跑 3a 出现 409 `antenna-unreachable`，原因是我的 OP 夹具复用了 `ant-40` 这个 id，把 PR #14 的 `sw-a2→ant-40` 链路清掉了。改用 `ant-40x` 后 3a 稳定 PASS——**是本轮夹具冲突，不是产品问题**。

### 3.2 PR #15（联动开关 + 波段）—— 通过（[证据](evidence/cand-ui15.txt)）

| 用例 | 结果 |
| --- | --- |
| 点开关：请求体 `{"action":"band-link","seat":"S1","enabled":true,"operator":"BG7TV"}` 真的发出 | PASS |
| 落库：快照 `band_link.seats.S1.enabled=true`，`global.json` 同步；关闭写回 `false` | PASS |
| 勾选不回弹（tick 多轮后仍勾选） | PASS |
| 按波段下发：20m→`ant-20`（继电器 `channel:1`）、6m→`ant-6`（`channel:2`）、表外 tick 空转 | PASS |
| 波段判定：`6M` / `2M` / `70CM` / 表外 `--` | PASS |
| 表外频率不沿用上一条 QSO 波段（库内插 20m QSO 后仍 `--`） | PASS |
| 跨波段点天线 toast 与卡片一致（`该天线不支持 6m` vs 卡片 `6M`） | PASS |

## 4. 套件

| 套件 | 结果 |
| --- | --- |
| 专项：op-band-link、op-seat-model、op-first-paint、architecture、i18n-dictionary、devices、devices-error-codes、device-access、custom-kernel、custom-transport、shared-core、main-i18n、wall-server | **365 通过 / 0 失败**（[证据](evidence/cand-suite.txt)） |
| 全量 `npm test` | **1070 通过 / 0 失败 / 0 跳过**（[证据](evidence/cand-full-suite.txt)） |

## 5. 问题与观察

| 编号 | 级别 | 摘要 |
| --- | --- | --- |
| CAND-1 | 建议（非阻塞） | `settings-model.mjs` 改动但无版本位；旧缓存 + 新 op-page 会导致整站 JS 起不来 |
| CAND-2 | 观察 | 大屏入口链 `index.html → main.mjs → wall-page.mjs` 无版本位（服务端 `must-revalidate`，现状安全） |
| CAND-3 | 说明 | 我的 OP 夹具曾与 PR #14 的 `ant-40` 撞 id，导致 3a 首跑失败；已改 `ant-40x` |

上一轮 PR #15 的 ISSUE-15-3（表外时 SPOT 全隐藏）、ISSUE-15-4（地图 spot 图层刷新滞后 10–15s）、ISSUE-15-5（前端 kHz 表比后端宽）本候选未涉及，仍适用，但不影响本次发版验收。

## 6. 环境与清理

- 隔离实例：`git archive 1c6ea9f` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite；假 broker `aedes 18830`、假继电器矩阵 `18841`；频率用真实 N1MM+ `RadioInfo` UDP（12060）注入。
- 测试服 `103.82.54.63` 未接触；未合并、未打 tag、未发版；`package.json` 版本仍 `0.4.27`（发版前由发版流程改）。
- 实例 / broker / 继电器 / 浏览器均已停止，`/tmp/dx-e2e` 已删除；仓库仅新增未跟踪 `verification/`；当前分支 `pr-release-1c6ea9f`。

## 7. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 1c6ea9f | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node node_modules/node-red/red.js -u . -s settings.js -p 57581)

cp verification/e2e-scripts/*.mjs /tmp/dx-e2e/scripts/ && ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/scripts/node_modules
(cd /tmp/dx-e2e/scripts && node broker2.mjs &)     # 18830
(cd /tmp/dx-e2e/scripts && node relay.mjs &)       # 18841
cd /tmp/dx-e2e/scripts && DX_E2E_BASE=http://127.0.0.1:57581 node seed.mjs
DX_E2E_BASE=http://127.0.0.1:57581 node seed15.mjs # 夹具用 ant-40x，勿与 PR14 的 ant-40 撞 id
DX_E2E_BASE=http://127.0.0.1:57581 node f1-api.mjs # PR14 12 项回归
node ui15.mjs && node cache15.mjs && node note15.mjs && node qso15.mjs
npm test
```
