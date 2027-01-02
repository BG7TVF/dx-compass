# PR #18 复验报告（设备快照缓存 + 100ms 防抖）

- 结论：**通过**。快照缓存在「并发写后立刻判定」下读到新配置，读操作不失效、命中不重复下发；100ms 防抖把一次 QSY 的 4 连包合并成 1 次下发，报文→发布稳定 **104ms**、报文→设备动作 **105ms**；全量 1128/1128、`cancelled 0`。
- 对象：`perf/band-link-snapshot-cache` → `8345ca5`（从 main `d22d718` 拉，含 PR #17）；delta = 4 文件 +324/−6
  - `lib/devices/service.js` +58：`snapshotCache/rememberSnapshotRows`、`handle()` 写 SQL 判定失效、TTL 5 分钟、代数校验
  - `flow.json` +11/−3：`Prepare band link` 改双输出（命中直达）、`Band link kick` 150ms→100ms 并带 `dx_probe` 诊断、`Run band link` 回填缓存 + 慢日志
  - `tests/band-link-latency.test.js` +184、`tests/devices-switch-ack.test.js` +77
- 环境：隔离实例（`git archive` + 软链依赖，Node 22.23.4 / Node-RED 3.1.15，57585）、假切换器 MQTT 18845（6 口）、RadioInfo UDP 12060
- 边界：未触碰现场 10.10.20.202 与测试服；未合并、未发版

## 一、项 1：快照缓存正确性

| 用例 | 结果 |
| --- | --- |
| 并发写 3 台设备 + 1 条 RF 连线（26ms 完成）后立刻发 6m 报文 | **26ms 后立即判定**读出 `20m->6m`，下发 `ant6`，耗时 105ms —— 新配置被读到，没有被缓存钉住 |
| 同一频率再报一次（走缓存命中路径） | 0 条 route（读不失效、也不重复下发） |
| 缓存命中时的判定依据 | `ports=ant6`、`verified=true`，与写后状态一致 |
| 代数校验 / 写失效 / TTL | 单测覆盖（`band-link-latency.test.js` 新增「写之前读」竞态、只读不失效、TTL 兜底；`devices-switch-ack.test.js` 新增 77 行），全量全绿 |

实现要点核对：`invalidateSnapshot()` 只在 `handle()` 返回的 SQL 命中 `devices|rf_links|control_links|device_layout|tx_sources` 时调用；`rememberSnapshotRows(rows, generation)` 代数不符直接丢弃（不回填）；TTL `5*60*1000`。

## 二、项 2：`Prepare band link` 双输出与结构

| 检查 | 结果 |
| --- | --- |
| `Prepare band link`（`dxdev00000000b1`） | `outputs: 2`；out1 → `Read devices for band link`（`b2`）→ `Run band link`（`b3`）；**out2 → `b3` 直达**（命中） |
| 命中路径 | `msg.dx_cache='hit'`、`node.send([null, msg])`，不经过 sqlite 读节点 |
| 未命中路径 | 读一次（`b2`），`Run band link` 里 `rememberSnapshotRows(payload, dx_snapshot_gen)` 回填 |
| `同一波段只切一次` | 单测 `ok 282` 通过 |
| pending 重试 | `bandLinkTick` 的 queued 链未改；单测 `ok 284`（事件+轮询并发只下发一次）通过 |
| 审计行位置 | `Run band link`（`b3`）`wires[0]=[Apply band link audit(b4)]`、`wires[1]=[broadcast]`，与合并前一致 |
| flow 结构 | 470 节点、**无重复 id**、`node --check` 与仓库结构断言（`ok 158`）通过；`Band link kick` 仍 1 路输出接 `b1` |

## 三、项 3：100ms 防抖（假电台 + 假切换器实测）

| 场景 | 报文数 | 报文→发布 | 下发条数 | 目标 |
| --- | --- | --- | --- | --- |
| 单包（6m→40m） | 1 | **104ms** | 1 | `ant2` |
| 一次 QSY 4 连包（同频，15ms 间隔） | 4 | **104ms** | **1**（诊断 `packets=4`） | `ant1` |
| 一次 QSY 4 连包（同频，40ms 间隔） | 4 | **104ms** | **1**（诊断 `packets=4`） | `ant3` |

- 104ms ≈ 100ms 窗口 + 判定/发布 ~4ms，稳定复现三次；4 连包被合并成一次判定，没有出现第二条 route。
- 联动日志确认：`S1 40m->20m single-band ant-20`、`S1 20m->15m single-band ant-15` 各一条。

## 四、项 4：端到端

| 指标 | 实测 |
| --- | --- |
| 报文 → 设备动作（MQTT 命令到达切换器） | **105 / 105 / 105 ms**（≤1 秒） |
| 下发 → `verified` | 25 / 29 / 34 ms（即时回显夹具，与 PR #17 的 15–34ms 同档） |
| 下发 → 界面（`verified` 投影） | 同上；OP 绿色气泡本轮仍未采样到（见第六节） |

## 五、项 5：回归与全量

| 项 | 结果 |
| --- | --- |
| `npm test`（不加 `--test-force-exit`） | 自然退出，`tests 1128 / pass 1128 / fail 0 / cancelled 0 / skipped 0`，`duration_ms 33279` |
| band-link 套件 | `ok 158 / 281 / 282 / 283 / 284 / 285（缓存命中绕过 sqlite）/ 286（未命中回填 + 慢诊断）` |
| devices 相关 | `devices-switch-ack` 新增用例全绿；`ok 456`（70cm 波段标识）等保持 |

## 六、采样缺口（不阻塞）

1. OP 绿色气泡在 3.4s 采样窗内仍未出现（与 PR #17 复验同一现象）：平台侧 `verified` 25–34ms 完成，天线字段同步更新，但 `#opAntSwitchNote` 没有渲染联动触发的成功句。建议现场确认一次；若要自动化覆盖，需要先确定该气泡在联动路径上的渲染条件。
2. 本轮 `verified` 用的是「命令即回帧」的假切换器，未构造「按自身 500ms 心跳上报」的设备来验证 0.3–0.6 秒档；该路径本轮未改动。

## 七、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18-natural.txt` | 全量 1128/1128、`cancelled 0`、33.3s |
| `evidence/pr18.json` | 缓存三例、防抖三条、端到端三条与全部判定 |
| `evidence/pr18-op.png` | OP 截图 |
| `e2e-scripts/pr18.mjs`、`broker14.mjs` | 可复跑脚本 |
