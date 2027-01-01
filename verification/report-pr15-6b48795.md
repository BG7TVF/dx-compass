# dx-compass PR #15 复验报告（提交 6b48795）

- 分支 / 提交：`fix/op-band-link-toggle-and-band-prompt` / `6b48795`（相对 `origin/main`：6 文件 +383/−26，其中新增 `tests/op-band-link.test.js` 315 行）
- 验证人：测试交付工程师（BG7TVF 团队）
- 日期：2027-01-02
- **结论：通过（Pass）**。开关点击真正落到服务端并按服务端 tick 下发天线、操作员取自席位计划；波段判定改用共享 kHz 表，`6m/2m/70cm` 与表外频率不再被粗分桶折叠；回归与全量测试全绿（专项 306、全量 1040，0 失败）。另有 2 项轻微缺陷与 3 项观察，均不阻塞合并。

## 1. 环境（隔离，未触碰测试服 103.82.54.63）

| 项 | 值 |
| --- | --- |
| Node / Node-RED | v22.23.4 / 3.1.15 |
| 实例 | `git archive 6b48795` → `/tmp/dx-e2e/app`，`-p 57581`，全新 SQLite |
| 夹具 | 电台 `radio-1`（席位 1、ComputerName `PC-A`、型号 `IC-7610`）+ 继电器矩阵 `matrix-1`（`relay_url=http://127.0.0.1:18841/out`）+ 天线 `ant-20`(20m)/`ant-6`(6m)/`ant-40`(40m) |
| 频率注入 | 真实 N1MM+ `RadioInfo` UDP 报文发到 12060（`scripts/radioinfo.mjs`），`Freq 14020` / `50150` / `144300000`(Hz) 等 |
| 假继电器 | `scripts/relay.mjs`：记录每次 `POST /out` 并回 200，用于证明天线切换真的下发 |
| 浏览器 | `/opt/google/chrome/chrome` + playwright-core，1600–1680×1000，headless |
| 边界 | 未合并、未打 tag、未发版；版本号仍 `0.4.27` |

## 2. 逐项结果

### 2.1 频率联动开关 —— 通过

| 用例 | 结果 |
| --- | --- |
| 点击后请求真的发出 | **PASS**：拦截到 `POST /api/devices`，体为 `{"action":"band-link","seat":"S1","enabled":true,"operator":"BG7TV"}`，不再在发请求前抛错 |
| `global.bandLink` 落库 | **PASS**：`/api/devices` 快照 `band_link.seats.S1.enabled=true`，且 `context/global/global.json` 的 `bandLink` 键同步写入（关掉后写回 `enabled:false` 并保留 `last`），重启不丢 |
| 勾选不回弹 | **PASS**：点击后 1.2s、3s、后续多轮 tick 后 `#opBandLink.checked` 均为 `true`；关闭后为 `false` |
| 按服务端 tick 下发天线 | **PASS**：20m 时 tick 下发 `ant-20`（日志 `band-link: S1 ?->20m single-band ant-20`，假继电器收到 `{"channel":1,"action":"pulse"}`，`last.status=202`）；换到 6m 下发 `ant-6`（`channel:2`）；2m/70cm 无对应天线时 `no-antenna` 不动手；表外频率 tick 空转（继电器 0 次、`last` 不写） |
| 操作员取自席位计划 | **PASS**：把电台 `OpCall` 改成 `BG7XX` 后再点开关，请求体 `operator` 随之变成 `BG7XX`（席位计划 `seats[0].operator` 同源），证明不是写死值，也不读 `state.station` |

### 2.2 波段判定（同一张 kHz 表） —— 通过

| 频率 | 波段徽标 | 说明 |
| --- | --- | --- |
| 50.150 MHz | **6M** | 不再被粗分桶折成 `VHF` |
| 144.300 MHz | **2M** | |
| 430.000 MHz | **70CM** | |
| 21.470 MHz | **--** | 不是 15M |
| 5.300 MHz | **--** | 不是 60M |
| 0 / 未调谐 | **--** | 见 2.3 |

- 表外频率时徽标 `title` = 「当前频率不在已知波段内」，联动栏文案 = 「当前频率不在已知波段内」（首次开启、`last` 为空时）。
- **不再沿用上一条 QSO 波段**：往库里插一条 20m QSO（14.020）后，电台报到 21.470 / 5.300 时徽标仍是 `--`（旧实现会兜成 20M/15M）；回到 14.020 才显示 `20M`。只有完全没有频率时才会走 `seatOwnership().view.band → 最近 QSO` 兜底（[op-page.mjs#L749-L762](public/js/pages/op-page.mjs#L749-L762)）。
- 表外频率不再有「联动已开启，等待频段判定结果」这种无结论悬挂：`linkNoteText` 先判表外再退回等待（[op-page.mjs#L2222-L2235](public/js/pages/op-page.mjs#L2222-L2235)）。

### 2.3 频率 0 / 未上报 —— 通过（与验收措辞有 1 处偏差，见 ISSUE-15-2）

`Freq 0` 在服务端 `toKhz()` 被解析成 `null`，前端无法区分「0」与「未上报」，因此徽标为 `--`、`title` 为「波段」、联动栏为「联动已开启，等待频段判定结果」，而不是「当前频率不在已知波段内」。

### 2.4 波段占用条 / 电台格 / 功放 / SPOT 过滤同源 —— 通过

| 面 | 结果 |
| --- | --- |
| 波段占用条 | **PASS**：20m 时 `20M` 格变 occupied 并显示 `BG7TV`；6m/2m/70cm 不进占用带（`HF_BANDS` 只到 10M，与既有设计一致） |
| 电台格 | **PASS**：`Radio 1 / 20M CW`、`Radio 1 / 6M CW`；表外显示 `--`（`bandOfKhz(freq) || '--'`） |
| 功放 | **PASS（代码核对）**：`bandOfKhz(frequency / 1000)`，与卡片同一把尺（[op-page.mjs#L2831](public/js/pages/op-page.mjs#L2831)）；本轮无功放夹具，未做界面实测 |
| SPOT 过滤 | **PASS**：库内插 3 条 spot（14.020 / 50.150 / 21.470，经度 100/130/160 便于区分）。20M 时只画 20m 那条，6M 时只画 6m 那条，表外时只画表外那条——两侧都用 `bandOfKhz`，且过滤规则确实生效 |

### 2.5 跨波段点天线：toast 与卡片一致 —— 通过

电台在 6M 时点 20m 天线：toast「指令发送失败 · 该天线不支持 6m，可用 20m」，同一时刻卡片徽标为 `6M`（旧实现卡片会显示 `VHF`，与服务端 `6m` 对不上）。同波段点 6m 天线正常下发（继电器收到 `channel:2`）。

### 2.6 i18n —— 通过

- `op.station.outOfBand` 中英各一条：`当前频率不在已知波段内` / `Current frequency is outside any known band`。
- 切英文后实测标题为 `Current frequency is outside any known band`，无缺键、无回退到 key。

### 2.7 回归

| 套件 | 结果 |
| --- | --- |
| 专项：op-band-link（7 用例）、op-seat-model、op-first-paint、architecture、i18n-dictionary、devices、devices-error-codes、device-access、shared-core、main-i18n、wall-server | **306 通过 / 0 失败**（[证据](verification/evidence/pr15-suite-306.txt)） |
| 全量 `npm test` | **1040 通过 / 0 失败 / 0 跳过**（[证据](verification/evidence/pr15-full-suite.txt)） |

> 数量说明：上一轮 PR #14 分支的全量是 1061，本分支基于 `origin/main`（1040 = main 基线 + 本 PR 新增 7），PR #14 的用例尚未合入 main，两者不冲突。

## 3. 缺陷与观察（均不阻塞）

| 编号 | 级别 | 摘要 |
| --- | --- | --- |
| ISSUE-15-1 | 轻微 | 已有判定结论后 QSY 到表外频率，联动栏仍显示上一条结论，与徽标 `--` 不一致 |
| ISSUE-15-2 | 轻微 | 频率 0 / 未上报时联动栏仍是「等待频段判定结果」，未用 `outOfBand` 文案 |
| ISSUE-15-3 | 观察 | 表外频率时 SPOT 过滤把正常波段 spot 全部隐藏 |
| ISSUE-15-4 | 观察 | OP 地图 spot 图层不随 radio 报文即时重绘，约 10–15s 后才跟上（非本 PR 引入） |
| ISSUE-15-5 | 观察 | 前端 kHz 表比 `lib/radio/bands.js` 宽（且多出 `4M`），注释「同一张表」不完全成立 |

详见 [issues-pr15-6b48795.md](verification/issues-pr15-6b48795.md)。

## 4. 复跑方式

```bash
mkdir -p /tmp/dx-e2e/app && git -C /workspace/dx-compass-a4emwlpd archive 6b48795 | tar -x -C /tmp/dx-e2e/app
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/app/node_modules
DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json node scripts/set-auth.mjs --user admin --password 'DxE2ePass123'
(cd /tmp/dx-e2e/app && DX_AUTH_FILE=/tmp/dx-e2e/app/var/auth.json \
  node node_modules/node-red/red.js -u . -s settings.js -p 57581)

mkdir -p /tmp/dx-e2e/scripts && cp verification/e2e-scripts/*.mjs /tmp/dx-e2e/scripts/
ln -s /workspace/dx-compass-a4emwlpd/node_modules /tmp/dx-e2e/scripts/node_modules
(cd /tmp/dx-e2e/scripts && node relay.mjs &)               # 18841 假继电器
DX_E2E_BASE=http://127.0.0.1:57581 node seed15.mjs        # 电台/矩阵/天线/连线
cd /tmp/dx-e2e/scripts && node ui15.mjs                   # 开关 + 波段 + 跨波段 toast
node qso15.mjs                                            # 表外频率不沿用 QSO 波段
node spot15e.mjs / qsy15b.mjs                             # SPOT 过滤同源与刷新节奏
node lang15.mjs                                           # 英文文案 + operator 取自席位计划
```

## 5. 清理与工作区

- 实例（57581）、假继电器（18841）、浏览器均已停止，`/tmp/dx-e2e` 已删除。
- 仓库仅新增未跟踪目录 `verification/`；源码无改动；版本号仍 `0.4.27`；未合并、未打 tag、未发版。
- 当前分支 `pr15-6b48795`（非 detached HEAD）。
