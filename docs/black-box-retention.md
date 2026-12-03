# 黑匣子细颗粒度留痕（交付记录）

日期：2026-12-03 · 范围：把 5758/5859 的显示数据与全部竞赛运行态按「飞机黑匣子」
颗粒度落库，14 天滚动保留，纯加法迁移，不清库。

## 1. 需求条目 → 实现落点

| 条目 | 落点 |
| --- | --- |
| 2 硬性留痕按细颗粒度拆字段 | `lib/storage/history-sql.js` 15 张历史表，旋转器拆到 `device_telemetry(device_id, metric, value, value_text, unit, source)`，metric 逐字段（方位角、俯仰、塔底/塔顶限位、功放状态…） |
| 6.2 页面显示数据从数据库读取 | PROP tab 回灌链 `dxhis0000000031→32→33→34`；`/api/prop` 的 `stale` 标记随 `propData` 本体流转，回灌值一律标「旧数据 + 当时 UTC」，不冒充实时值 |
| 6.3 完整 payload 入库 + 解析指标历史 | `raw_payloads`（原文，哈希去重 + `RAW_AUDIT_MAX` 截断 + 真实 `bytes`）与 `prop_metric_history`（解析后逐指标 + 前值） |
| 6.4 按区域 MUF/校正系数与派生结果 | `region_corrections(ts, region, band, muf, correction, source, detail)` + `raw_payloads` 保留 NOAA/HamQSL/USGS 原文 |
| 6.5 Super Check Partial 入 DB | `scp_batches`（批次头 + 哈希 + 字节）与 `scp_entries`（逐条 call/band/count） |
| 6.6 N1MM 原始报文 + 解析归类 | `n1mm_packets`（原始 UDP 报文）+ `radio_state_history` / `score_history` / `operator_events`（解析后按列拆细） |
| 6.7 告警命中 + 建议输出 | `alert_hits`（含规则快照、动作、冷却）+ `advice_events` |
| 6.8 恢复出厂＝硬件全清、竞赛规则保留 | `/api/reset` 走 `history.clearAll()` 清 15 张滚动表 + `qrz_calls` + `alert_rules`，`contest_rules` 明确保留，并把这次清理写进 `system_events(kind='reset')` |
| 6.9 按细化记录便于读取 | 每表都带独立时间列与可筛选列；`/api/history/:table?limit&col&val` 白名单查询；5758 记录页「黑匣子」tab 动态列表 |
| 6.10 OP 上线/离线 | `operator_events(seat, event, operator, prev_operator, detail)`，事件含 session-start / session-end / take-over / hand-over / drop / unknown-detected |
| 6.11 全部入库 | 见 §2 映射，含思维导图未列出的项（§3） |
| 6.12 滚动存储 2 周 | `retentionHistoryDays` 设置项（默认 14）驱动 `history.purgeExpired()`，按各表时间列分批删除 |

## 2. 数据源 → 表映射

| 表 | 颗粒度 | 写入点 |
| --- | --- | --- |
| `n1mm_packets` | 每条 UDP 报文原样一行（port 12060/12061/12062、sender、rtype、解析状态） | N1MM tab 收包节点 |
| `radio_state_history` | 每次电台变化的全部字段：频率、模式、call、comment、band、DX、分、倍率、power、ant1-3、radio_id/name、是否我的 QSO | RadioInfo/Contacts 解析后 |
| `operator_events` | OP 会话上下线、换人、抢占、掉线，含前后 OP 与详情 | OP 状态机 |
| `score_history` | 每次得分上报的分、QSO 数、倍率、QSO 速率、时间 | Score 解析后 |
| `prop_metric_history` | 逐指标逐时刻：SFI/SSN/Kp/A/Bz/Bt/Wind/Dens/Xray/Dst/Aurora/DRAP/MUF，含前值与区域 | `Collect propagation data` |
| `raw_payloads` | 每次外部抓取与内部快照的原文：source、url、kind、status、bytes、sha1、payload（截断） | 采集链 + `propData` 快照 |
| `region_corrections` | 区域×波段的 MUF 与校正系数及其来源 | 区域校正计算 |
| `scp_batches` / `scp_entries` | 母表批次头（release、条目数、哈希、字节）+ 逐条呼号×波段命中数 | SCP 刷新（每天一次）与查询命中 |
| `callsign_positions` | 呼号坐标的每次上报与质量指标（完整度、新鲜度、评分、来源、QSO 数、是否本机） | PSKReporter / 定位源 |
| `device_telemetry` | 旋转器方位/俯仰、塔底/塔顶限位、功放状态与告警、电台在线、硬件健康，每字段一行 | DEVICES tab 轮询 |
| `alert_hits` | 每条规则的每次命中：severity、指标/阈值/实测值、动作、原因、冷却 | 告警引擎 |
| `advice_events` | 建议引擎每次输出：kind、action、reason、payload | 建议引擎 |
| `system_events` | 非滚动系统事件：恢复出厂审计、疑似错误呼号等 | 见 §3 |
| `contest_rules` | 竞赛规则的版本化快照（不随恢复出厂清除） | 规则更新链 |

## 3. 思维导图未列出、本次自行分类入库的项

- **疑似错误呼号**：`system_events(kind='callsign-suspect')`，两个来源各自留痕 —
  QRZ 查不到（`detail.source='qrz-not-found'`，带 band/mode）与 SCP 母表未命中
  （`detail.source='scp-lookup-miss'`，带排除名单）。
- **恢复出厂审计**：`system_events(kind='reset')`，记录本次清了哪些表、保留了哪些表。
- **原始报文与解析结果并存**：`n1mm_packets.raw` 保留全量报文，`radio_state_history`
  保留解析列，事后可重放校验解析逻辑。
- **前值对照**：`prop_metric_history.prev_value` / `callsign_positions.prev_value`，
  无需回溯即可判断是「新出现」还是「变化」。

## 4. 迁移与回滚

- 迁移是**纯加法**：启动时幂等 `CREATE TABLE IF NOT EXISTS` + 索引/触发器补齐，
  存量表只加列不改义，既有接口与测试不变。
- 启动自检：`Schema ready` 探针覆盖全部新表与新索引；缺失时先建表再复检（实测
  `{"tables":32,"indexes":6,"triggers":3,"columns":27,"rows":113}`）。
- 回滚：`history.dropStatements()` 生成 15 张新表的 DROP（**不含** `contest_rules` 等
  原有表），执行后应用回到改造前形态；不需要恢复备份库，因为原表数据未被改写。
- 恢复出厂（`/api/reset`）＝硬件/运行态全清 + `contest_rules` 保留；
  **生产环境切勿随意点 `/api/reset`**，它按设计会清空 14 天留痕。

## 5. 写入点与量级（本机实测，2026-12-03，采集修复后约 25 分钟窗口）

| 表 | 实测行数 | 折算/天 | 14 天 |
| --- | --- | --- | --- |
| `scp_entries` | 100,028（2 个批次） | ≈5 万（母表每天刷新一次） | ≈70 万行 / ≈14 MB |
| `raw_payloads` | 36 行 / 2.07 MB（含一次性 scp 原文 0.72 MB） | ≈75 MB | ≈1.0 GB |
| `region_corrections` | 389 | ≈2.2 万 | ≈31 万行 |
| `device_telemetry` | 552 | ≈3.2 万 | ≈45 万行 |
| `prop_metric_history` | 142 | ≈8 千 | ≈11 万行 |
| `advice_events` | 51 | ≈2.9 千 | ≈4 万行 |
| `operator_events` | 24 | 按 OP 会话 | 少量 |
| `contest_rules` | 7 行 / 8.9 KB | 按规则更新 | 少量 |
| `system_events` | 1 | 按事件 | 少量 |
| `n1mm_packets` / `radio_state_history` / `score_history` / `callsign_positions` / `alert_hits` | 0（本机无 N1MM 流量、无规则命中） | 随真实赛事流量 | 见风险 |

- 库体积：本机 `dxcompass` 19.1 MB（黑匣子启用前）。
- 主要成本在 `raw_payloads`，两个可调旋钮：`RAW_AUDIT_MAX`（当前 65536 字节，
  截断原文但 `bytes` 保留真实长度，降到 16384 可省约 4 倍）与哈希去重（原文未变不落库）。
- `retentionHistoryDays` 默认 14，`maintenance` 周期性 `purgeExpired()` 分批清理；
  实测日志 `retention purge: recordings, neighbors, activity, activity, history ×12`。

## 6. 本轮修复的缺陷

`lib/propagation/collector.js` 计算原文指纹时用到 `crypto.createHash`，但该文件没有
`require('crypto')`，命中的是 Node 18+ 的全局 Web Crypto（只有 `subtle`）。结果每轮
采集有 **16 条源**留痕变成 `crypto.createHash is not a function`，`propData` 长时间不刷新。
已显式引入 Node 的 `crypto` 并导出 `auditEntry`，配套回归用例：
`tests/propagation.test.js` → `auditEntry 用 Node crypto 生成指纹并截断原文`。

## 7. 验证结果

- 全量测试：`npm test` → **653 / 653 通过，0 失败**（含黑匣子表名双向白名单校验、
  `stale` 透传 4 例、i18n 11 语言键集合一致、大屏禁硬编码中文）。
- `flow.json` 静态校验：151 个 function 节点，语法错误 0。
- Node-RED 实启（本机）：`Schema ready`，15 张历史表经 `/api/history/:table` 全部 200，
  未知表 404 并回表列表；日志无 `not defined as string` / `SQLITE_ERROR`；
  修复后 `/api/prop` 错误列表清空，`raw_payloads` 出现 `kind='fetch'` 与 `kind='snapshot'`
  行且 `bytes` 落库（propData 快照 69,537 B、wx 25,204 B、muf 42,420 B、wind 原文 3,032,091 B）。
- 真浏览器验证：5758 记录页「黑匣子」tab（15 表下拉、列/值筛选、300 行渲染、
  提示「历史留痕，非实时值」、无 undefined）；5758 传播页时间戳为正常态（非橙色 stale）；
  5859 大屏渲染完整、9 个上游接口 200、`/api/history/` 代理可用、`POST /api/reset` 被 405 拒绝。
