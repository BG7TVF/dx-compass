# PR #19 候选 b04b469 定向复验（阻塞：结论行永远写不出「A → B」）

- 结论：**阻塞（1 条）**。`#opStationNote` 的切换结论行在真实浏览器里始终是降级形态 `切换到 {目标}`，从来没有出现过 `40M 2EL → 80M V`。服务端广播里其实**带了**原天线，是持久化的字段白名单把它丢了：页面拿到的快照没有来源，只能降级。
- 其余项通过：首次降级、刷新后（客户端那侧）成功提示行、拒绝/发射黄字、版本位 2.4.61、`npm test` 1162/1162 自然退出。
- 对象：`b04b469`（`linkSwitchLine` 唯一入口 + `from_antenna_name` 随 `band-link-tick` 带出；版本位 2.4.61，`link-notice.mjs?v=1.3.0`）
- 环境：隔离实例（57585 / 18845 / 12060，真 Chrome），现场五副天线名；未触碰现场与测试服；未合并、未发版

## 一、项 1：换波段结论行（不通过）

现场五副天线：`20M 3EL / 40M 2EL / 80M V / 15M 4EL / 10M 5EL`，逐个走 20m → 40m → 80m → 15m：

```
20m 首切   #opStationNote = "切换到 20M 3EL"          （应降级，对）
20m→40m    #opStationNote = "切换到 40M 2EL"          （应为 "20M 3EL → 40M 2EL"）
40m→80m    #opStationNote = "切换到 80M V"            （应为 "40M 2EL → 80M V"）
刷新→15m   #opStationNote = "切换到 15M 4EL"          （应为 "80M V → 15M 4EL"）
```

同刻 20ms 采样（30ms 内没有出现箭头形态，不是「闪一下又掉」）：

```
t= 10ms  切换到 15M 4EL
t=130ms  已发送，设备未回执（回读位置仍为 ant4）
t=250ms  切换到 20M 3EL        ← 真实换波段后的结论行，仍是降级形态
```

**服务端其实是对的**——抓 `band-link-tick` 帧，80m 那次的载荷是：

```json
{"seat":"S1","last":{"ts":"…","band":"80m","reason":"single-band",
 "antenna_id":"ant-80","antenna_name":"80M V",
 "from_antenna_id":"ant-40","from_antenna_name":"40M 2EL"}}
```

**但快照里没有这两个字段**（同一实例、同一秒的 `/api/devices`）：

```json
"S1":{"last":{"ts":"…","band":"20m","from":"15m","antenna_id":"ant-20",
 "antenna_name":"20M 3EL","reason":"single-band","status":202}}
```

根因：[band-link.js](file:///workspace/dx-compass-a4emwlpd/lib/devices/band-link.js#L91-L109) 的 `sanitizeLast()` 是写盘白名单，只放行 `ts/band/from/antenna_id/antenna_name/reason/status/error`，新增的 `from_antenna_id`、`from_antenna_name` 在持久化时被丢弃，`view()` 原样输出给 `/api/devices`，页面每 3 秒一次快照就把来源冲掉，`linkSwitchLine` 于是永远走降级分支。广播是 tick 之后在内存里拼的，所以帧里有——这也解释了「帧对、页面不对」。

**建议改法**（一处，两行）：

```js
const fromId = text(raw.from_antenna_id, MAX_SEAT);
if (fromId) out.from_antenna_id = fromId;
const fromName = text(raw.from_antenna_name, 60);
if (fromName) out.from_antenna_name = fromName;
```

另建议补一条断言：`sanitizeLast` 之后 `from_antenna_name` 仍在（这正好能锁住本轮的漏字段）。

## 二、项 2：两种降级（通过）

| 场景 | 实际 |
| --- | --- |
| 首次切换（原天线未知） | `切换到 20M 3EL` ✅ |
| `from === to`（页面实载 `linkSwitchLine` 直接调用） | `切换到 80M V` ✅ |

没有出现 `A → A`，也没有空来源（`已从 切换到`）。

## 三、项 3：刷新后首切（部分通过）

刷新后切到 15m：`#opAntSwitchNote` = `已从 80M V 切换到 15M 4EL（回读已确认）` ✅（客户端用自己的 `lastRoutedAntenna`，正确）；而结论行 `#opStationNote` = `切换到 15M 4EL` ❌ —— 与本轮阻塞同源（服务端快照丢字段）。

## 四、项 4：两行同屏（不矛盾，但一头一尾不对称）

```
#opStationNote   = 切换到 80M V
#opAntSwitchNote = 已从 40M 2EL 切换到 80M V（回读已确认）
```

方向一致、没有互相否定，结论行不重复回执字样 ✅；但两行对「有没有原天线」的说法不一致（同一屏上一条写了来源、一条没写），观感上仍是缺陷——同一根因，修好 `sanitizeLast` 后两行会一致。

## 五、项 5：拒绝 / 发射口径与版本位（通过）

| 检查 | 实际 |
| --- | --- |
| 整波段无候选（6m） | 天线区 `6M 该频段没有本席位可达的天线`（warn）；电台卡 `该频段没有本席位可达的天线 6M`（warn，band 后缀是既有排版） |
| 发射中（tx-active） | `发射中，联动重试已放弃 40M · 40M 2EL`（warn），不含箭头 |
| 占用 / 歧义 | 仍走 `rejectNotice` 的 reason 清单（`no-antenna/occupied/ambiguous`） |
| 版本位 | `/js/main.mjs?v=2.4.61`、`/js/pages/op-page.mjs?v=2.4.61`、`/shared/op/link-notice.mjs?v=1.3.0` |
| `npm test` | **EXIT=0**，33s，`tests 1162 / pass 1162 / fail 0 / cancelled 0`，0 处 `not ok` |

## 六、证据

| 文件 | 内容 |
| --- | --- |
| [pr19b-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b-browser.txt) | 14 项判定 + 每段结论行/成功提示行原文 |
| [pr19b.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b.json) | 原始采样 |
| [pr19b2-frames.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b2-frames.txt) | `band-link-tick` 三次载荷（含 `from_antenna_name`） |
| [pr19b3-station.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b3-station.txt) | 20ms 结论行时间轴 + 同刻快照 `last`（缺 `from_antenna_*`） |
| [pr19b-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b-full.txt) | 全量 1162/1162、`cancelled 0` |
| [pr19b-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19b-op.png) | 复验结束时 OP 截图 |

## 七、放行结论

- **暂不放行**：本次改动的核心场景（结论行写「原 → 目标」）在浏览器里没有生效。
- 修法一处（`sanitizeLast` 补两个字段）+ 一条断言；改完只需复验「换波段后 `#opStationNote` = `40M 2EL → 80M V`、波段只出现一次、reason 只在 tooltip」，其余项本轮已绿，不必重跑。
