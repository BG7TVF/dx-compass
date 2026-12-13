# 呼号位置降级链（S1–S5）设计

评审通过口径：按「精度由高到低、覆盖面由高到低」降级，S5 保底必出点，S4 也实现（开关默认关）。

## 顺位定义

| 顺位 | 来源 | 说明 |
|---|---|---|
| S1 | QRZ XML 订阅（lat/lon 或声明 grid） | 仅 NORMAL（有 key 且登录/查询成功）参与；grid 需过 AA00aa 拒绝与 4/6 位合法性，坐标经 `gridToLatLng` |
| S2 | SPOT 流 sender_grid（6→4 位） | 实时真实位置；与缓存冲突时以更新的 spot 为准 |
| S3 | 本台历史沉淀（qsos 表该呼号最近一次非空坐标） | 超 48h 仅作参考，不覆盖 S2 |
| S4 | 免费 callbook：Callook（仅美国实体，城市级）、HamQTH（需账密） | `settings.callbookS4Enabled` 默认关；HamQTH 需 `hamqthUser/hamqthPass`；实体非美国跳过 Callook |
| S5 | 呼号前缀 → DXCC 实体 → 离线质心表 | 保底：有呼号必出点；样式区分并标「近似」，永不冒充精确 |

- 缓存不是独立顺位：各顺位自带缓存层；`found 但无坐标` 归类为 `nocoords` 状态入缓存（30 分钟负缓存），同时是 DEGRADED 触发信号。
- QRZ 登录失败指数退避（1→5→30 分钟），期间直接走 S2→S5，不再尝试 S1。
- 坐标回写 qsos 带 `source`（`qrz`/`spot`/`log`/`callbook`/`dxcc-center`）与 `accuracy`（`exact`/`approximate`）；恢复订阅后 S1 结果可覆盖低顺位缓存值。
- S5 数据：`public/shared/dxcc-centers.json`，快照自 GridTracker2 `dxcc-base.json`（gitlab.com/gridtracker.org/gridtracker2，MIT），每行含 ADIF 编号与参考经纬度；构建期人工快照，记录来源与日期，运行时不自动下载。
- Callook 响应 `error` 或非美国呼号视为无结果；HamQTH session 55 分钟复用（QRZ 4h 沿用）。

## 模式

- NORMAL：QRZ key 有效且 SubExp 未过期 → S1→S2→S3→S4→S5。
- DEGRADED：无 key / 登录退避中 / nocoords / 预算耗尽 → S2→S3→S4→S5。
- 网络整体故障（HTTP 连续失败超阈值）→ 外部调用（S4）熔断 10 分钟，纯本地 S2→S3→S5。

## 涉及模块

- `lib/qsos/qrz.js`：nocoords 归类、AA00aa 拒绝、登录退避。
- `lib/qsos/position.js`（新增）：S2→S5 的同步状态机，链的唯一入口；每一步返回一个 action 交给 flow 路由。
- `lib/qsos/callbooks.js`（新增）：Callook / HamQTH 客户端与熔断。
- `lib/storage/qrz-sql.js`：加 `source` 列（幂等迁移）。
- `lib/storage/qso-sql.js`：S3 查询 + 回写带 source/accuracy + upsert 保坐标。
- `public/shared/dxcc-centers.json`（新增数据快照）+ `scripts/build-dxcc-centers.mjs`。
- 前端：approximate 标记样式与来源标签（i18n 全语言）。

`lib/qsos/service.js` 里旧的 `coordinateRoute` / `coordinateTopic` / `applySpotCoords` / `spotCoordsUpdate`
已随本次落地删除——它们在 flow 里已无引用，且回写时不带 `coord_source`，留着就是两套口径。

## 实现落地

### 状态机与 flow 接线

链是纯同步的，外部 I/O 全部由 flow 节点执行后把结果喂回来（`msg.step` 分派）：

| 节点 id | 类型 | 作用 |
|---|---|---|
| `dxpos0000000001` | function | 链主，6 根出线：`0→c5 回写坐标`、`1→a5 直接广播`、`2→a4 查 spots(S2)`、`3→dxpos…02 查历史(S3)`、`4→dxpos…03 查 Callbook(S4)`、`5→dxhis0000000012 位置黑匣子` |
| `dxpos0000000002` | sqlite | S3 `historyCoords`（`msg.topic`），结果回链 |
| `dxpos0000000003` | http request | S4 Callbook（`ret: xml`，timeout 8s），唯一出线回到链主 |
| `dxpos0000000005` | inject | 每 300s 触发一次 QRZ 登录重试（受退避门约束） |
| `a3` | function | Route QSO position：有 `qrzkey` 走 S1，否则直接起链 |
| `a4` | function | S2 spot coords 查询（sqlite `msg.topic`），回链 |
| `a5` | function | Broadcast QSO：定位结束后唯一广播出口（不再自己写库） |
| `c5` | sqlite | Update QSO coords（链的 `update` 出口），执行完再进 `a5` |
| `c6` | function | QRZ miss to chain：S1 的 not-found / nocoords / 会话失效都送进链 |
| `c9` | function | QRZ 登录，先问 `dx.qso.loginBlocked()`，退避中直接起链 |

Node-RED 3.1 的 `http request` **只有一个出口**（`senderr: false` 时超时、DNS 失败、非 2xx 也照样从这根线出来，
`msg.payload` 变成 `"错误串 : url"`、`msg.statusCode` 变成错误码）。所以 S4 的成败不在 flow 里分叉，而是回到链主后
按 `statusCode` 是否为 2xx、`payload` 是否为已解析对象分流：满足才走 `onCallbook`（清熔断计数），
否则走 `onCallbookError`（记一次熔断）。曾经接过报错分支的 `dxpos0000000004` 因此被删掉——那根线根本不会有消息。

`msg.topic` 模式用 `db.all()`，因此 **payload 是行数组**且**只执行第一条语句**；需要一次发多条语句时
只能走 `batch` 模式（`db.exec()`，无返回行）。本项目的位置黑匣子复用已有的批量节点
`dxhis0000000012`（Write N1MM history，`sqlquery: batch`，与 Parse RadioInfo / QRZ result 等共用），
它单独占一根出线而不并进 `update` 那一路，否则会被 `db.all` 静默丢掉。
两种模式都要求 `typeof msg.topic === 'string'`，否则节点会 `node.error` 红标；
`msg.payload` 若是数组会被当成绑定参数，所以**链发出的派发消息一律不带 payload**。

### 数据来源标注

- `coord_source ∈ grid / qrz / spot / log / callbook / dxcc-center`，`coord_accuracy ∈ exact / approximate`。
- 4 位网格 = approximate，6 位 = exact；S3 历史超过 48h（`HISTORY_STALE_MS`）一律降为 approximate。
- `qrz_calls.source` 存 `latlon` / `grid` / `none`（不是 coord_source，它记的是这一次查询取坐标的方式）。
- nocoords 只是**缓存层**的分类，`qrz_calls.status` 仍只有 found / not-found。
- `callsign_positions`（黑匣子）由 `position.positionEvent` 生成，只在有来源时写，`ts` 统一 ISO。

### SQL 细节

`storage.qso.upsert` 从 `INSERT OR REPLACE` 改为 `ON CONFLICT(n1mm_id) DO UPDATE`，坐标四列用
`COALESCE(excluded.x, qsos.x)`：N1MM 会因为重发 ContactInfo 反复 upsert 同一行，覆盖式写入会把
降级链刚补好的坐标抹掉。`updateCoords` / `historyCoords` / `backfillCoords` 见 `lib/storage/qso-sql.js`，
来源与精度都是白名单校验后才进 SQL。

### 熔断

Callbook 熔断是**全局单桶**（不是每呼号、不是每 provider）：连续 3 次传输失败关 10 分钟，
任何一次往返成功即 `noteSuccess()` 清零。请求往返失败与「查到了但没坐标」是两回事，后者不开熔断。

