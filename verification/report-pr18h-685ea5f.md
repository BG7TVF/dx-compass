# PR #18 候选 685ea5f 定向复验（阻塞：拒绝轮帧已到，但一次拒绝弹两次 toast）

- 结论：**阻塞（仅剩一子项）**。`Run band link` 改走 `node.send([null, broadcast])` 后，拒绝轮的 `band-link-tick` 已经能到浏览器（`seat`、`last{band,reason}` 齐全），黄字也出来了；但两条通道各发一帧，页面在 WS 路径上**没有按结论键去重**，一次拒绝把 `#opToast` 写了两次。
- 对象：`685ea5f`（b3 广播改显式 `node.send`，lib 侧 `switch_follow_up===false` 再 emit 一次，页面按结论键去重）
- 环境：隔离实例（Node-RED 57585、假切换器 18845、RadioInfo 12060、真 Chrome WS 路径）；未触碰现场 10.10.20.202 与测试服；未合并、未发版

## 一、项 1：拒绝轮 `band-link-tick` 到浏览器（通过）

监听 `page.on('websocket')` → `framereceived`，按 `action` 解析（`band-link|switch-verified`）：

```
帧(首次拒绝) 3
 band-link       seat=S1  last=null
 band-link-tick  seat=S1  switch_follow_up=false  last={ts:09:31:29.366Z, band:'6m', reason:'no-antenna', antenna_id:null}
 band-link-tick  seat=S1  switch_follow_up=false  last={ts:09:31:29.366Z, band:'6m', reason:'no-antenna', antenna_id:null}
帧(重复拒绝) 0
```

- 一帧来自 b3 的显式 `node.send([null, broadcast])`，另一帧来自 lib 的 `events.emit`（同一 `updated_ts`、同一 `last.ts`），两帧间隔 2ms。
- `seat`、`last.band`、`last.reason` 都在帧体里，页面不需要等 3 秒快照。
- 下发侧没有退化：`CMD sw-g` 在拒绝前后都是 **0 → 0**。

## 二、项 2：黄字 + toast（黄字通过，**toast 弹两次不通过**）

| 检查 | 实测 |
| --- | --- |
| `#opAntSwitchNote` 文案 | `6M 该频段没有本席位可达的天线` |
| 类名 | `op-bottom-note op-antswitch-pending warn`（`warn` 黄字） |
| `#opToast` 弹出次数 | **2 次**（两次写入间隔 2–4ms，文案相同） |
| 重复拒绝（同频段再发一次 50100，间隔 5s） | 帧 0 条、toast 0 次（`seen_band` 未变，本轮不再判定，属预期） |

帧与 toast 严格 1:1：

| 阶段 | tick 帧 | 同一结论的帧间隔 | toast 次数 | 帧→toast |
| --- | --- | --- | --- | --- |
| no-antenna | 2 | 2ms | 2 | 首帧 −1ms / 次帧 0ms |
| occupied | 2 | 0ms | 2 | 首帧 −1ms / 次帧 0ms |
| ambiguous | 2 | 3ms | 2 | 首帧 −1ms / 次帧 −1ms |

根因（代码位置）：[op-page.mjs](file:///workspace/dx-compass-a4emwlpd/public/js/pages/op-page.mjs#L2911-L2923) 的 `handleDevices` 在拒绝分支里**直接**写 `antSwitchNotice` + `opToast`，只把 `decided.notice.key` 记进 `lastLinkRejectKey`，**没有先比对**；带 key 去重与 120 秒新鲜度窗口的是另一条 [noteLinkRejection](file:///workspace/dx-compass-a4emwlpd/public/js/pages/op-page.mjs#L2486-L2498)（快照路径用）。所以双发两个帧 = 两次 `opToast`。

建议改法（一处，最小）：把拒绝分支改成复用去重函数

```js
// 现状（无去重）
antSwitchNotice = {text: decided.notice.text, level: decided.notice.level,
    kind: decided.notice.kind, at: Date.now()};
lastLinkRejectKey = decided.notice.key || lastLinkRejectKey;
paintAntSwitchNote();
opToast(decided.notice.text);

// 改法：复用快照路径的去重（key + 120s 新鲜度）
noteLinkRejection(info && info.last);
```

或就地加一条前置判断：`if (decided.notice.key && decided.notice.key === lastLinkRejectKey) return;`（放在写 notice/toast 之前，仍需刷新快照）。

> 备注（非本次阻塞项）：页面加载时若快照里的结论在 120 秒内，快照路径会再弹一次 toast（`lastLinkRejectKey` 初值为空）。刷新一次 OP 会看到一次回放提示，可按需一起收掉。

**改法已实测**：在同一处改成 `noteLinkRejection(info && info.last)` 后重跑同一探针——帧数不变（每次拒绝仍 2 帧），toast 变成每次结论 1 次：

| 阶段 | tick 帧 | 结论数 | toast 次数 |
| --- | --- | --- | --- |
| no-antenna（含一次页面加载回放） | 2 | 1 | 1（+1 回放） |
| occupied 窗口（30m 拒绝 + 20m 占用） | 2 + 2 | 2 | 2（各 1） |
| ambiguous 窗口（30m 拒绝 + 20m 不唯一） | 2 + 2 | 2 | 2（各 1） |

黄字与文案完全不变，`warn` 类保留。证据见 [pr18h-ws-fixed.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-ws-fixed.txt)。

## 三、项 3：occupied / ambiguous 同入口抽验（通过）

夹具：3 进 4 出无源矩阵 `sw-x`（`access_method:'none'`），`radio-g`→`in1`、`radio-g2`(席位 2)→`in2`、`sw-g.ant5`→`in3`，出口接 20m 天线；S2 电台在线上（`routed_by` 只认在线席位）。

| 用例 | 帧 | `last.reason` | 黄字 |
| --- | --- | --- | --- |
| occupied（20m 唯一可达天线归 S2） | 2 | `occupied` | `20M 该频段天线正被其它席位占用`，`warn` |
| ambiguous（20m 三副空闲单频、无优先） | 2 | `ambiguous` | `20M 候选天线多副且未设优先天线`，`warn` |

- 三条拒绝结论走的是同一个入口（同一份 `linkNoticeForMessage` → 同一分支），到帧、到黄字都正常；toast 同样弹两次，与项 2 同一处问题。
- 补充：单输入切换器下第二个席位取不到同一天线（`rf-port-busy`），必须走矩阵；`route` 只有 `radio-unbound` / `antenna-unreachable` 两种拦截，构造占用场景时这两关都要过。

## 四、项 4：回归（通过）

| 项 | 实测 |
| --- | --- |
| 绿字与 `verified` 同步 | **−8 / −28 / −26 ms**（≤200ms） |
| 报文→发布 | 108 / 105 / 106 ms |
| 报文→verified | 139 / 164 / 159 ms（≤1 秒） |
| 绿字文案 | `已切换到 ANT 40m / 2m / 15m（回读已确认）`，`op-bottom-note good` |
| 版本位链 | 实载 `/js/main.mjs?v=2.4.55`、`/js/pages/op-page.mjs?v=2.4.55` |
| `npm test`（不加 `--test-force-exit`） | **EXIT=0**，32s，`tests 1151 / pass 1151 / fail 0 / cancelled 0` |

## 五、证据

| 文件 | 内容 |
| --- | --- |
| [pr18h-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-full.txt) | `npm test` 全量 1151/1151、`cancelled 0` |
| [pr18h-ws.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-ws.txt) | WS 帧原文（no-antenna / occupied / ambiguous）+ toast 计数 |
| [pr18h-ws.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-ws.json) | 逐帧时间戳与 toast 时间戳（帧→toast 1:1） |
| [pr18h-ws.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-ws.png) | 拒绝后 OP 截图 |
| [pr18h-ws-fixed.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-ws-fixed.txt) | 按建议改法后的同一探针输出（帧数不变、toast 每结论 1 次） |
| [pr18h-green.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18h-green.txt) | 绿字/verified 计时、`PERF` 版本位 |
| [pr18h-ws.mjs](file:///workspace/dx-compass-a4emwlpd/verification/e2e-scripts/pr18h-ws.mjs) | 本轮探针（WS 帧 + `#opToast` MutationObserver 计数 + 矩阵夹具） |

## 六、结论与放行条件

- 已通过：拒绝轮帧到浏览器（含 `seat`、`last{band,reason}`）、黄字 `warn`、occupied/ambiguous 同入口、绿字与 `verified` 同步、时延不退化、全量 1151/1151 自然退出。
- 阻塞项（1 条）：`handleDevices` 拒绝分支没有按结论键去重，双通道 → `#opToast` 一次拒绝写两次。改一行（或改走 `noteLinkRejection`）即可；改完只需复验「一次拒绝 toast=1、两条通道仍各到一帧」，其余项无需重跑。
- 该改法已在隔离实例上实测（帧仍 2 条、toast 每结论 1 次、黄字不变），可直接落到 PR 分支后再走一次本条复验。
