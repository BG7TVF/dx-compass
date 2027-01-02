# PR #18 候选 46cf94b 发版前确认（阻塞：点天线的文案分流没生效）

- 结论：**阻塞（1 条）**。点一根本身不支持当前波段的天线，页面仍然输出旧的前后矛盾句：`该波段没有可用天线，未下发 · 该天线不支持 6m，可用 20m / 15m / 10m`。`bandBlockedMessage()` 的 `antenna:true` 分支在本路径上永远进不去。
- 其余全绿：联动整波段无候选文案与 toast 正常、实载 2.4.58、手动 ACK 档 2 秒内不被改写、联动绿字 −40/−28ms、`npm test` 1157/1157 自然退出。
- 对象：`46cf94b`（`bandBlockedMessage()` 分流 + `op.device.antennaBandBlocked` + 版本位 2.4.58）
- 环境：隔离实例（57585 / 假切换器 18845 / RadioInfo 12060，真 Chrome）；未触碰现场与测试服；未合并、未发版

## 一、项 1：点天线（不通过，根因已定位）

夹具：`ANT 20/15/10`（bands `20m 15m 10m`，不含 6m）挂在端口 1；电台报文 `50100`（6m）；点击该天线 chip。

```
#opAntSwitchNote = "该波段没有可用天线，未下发 · 该天线不支持 6m，可用 20m / 15m / 10m"
cls = op-bottom-note op-antswitch-pending warn
下发 = 0（CMD sw-g +0，拦截正确）
```

- 期望：只有 `该天线不支持 6m，可用 20m / 15m / 10m`。
- 实际：旧拼接句原样保留，前半句否定整个波段、后半句只否定这副天线。

**根因**：[op-page.mjs](file:///workspace/dx-compass-a4emwlpd/public/js/pages/op-page.mjs#L4392-L4401) 的天线 chip 点击处理器传给 `runDeviceCommand` 的 device 是 `{id: antennaId}` —— **没有 `type`**；分流判断在 [op-page.mjs](file:///workspace/dx-compass-a4emwlpd/public/js/pages/op-page.mjs#L3421-L3431) 用的是 `!!device && device.type === 'antenna'`，于是恒为 false，走「整波段」分支，把 `t('op.device.bandBlocked') + ' · ' + note` 拼了出来。第二处调用（catch 分支，L3511–L3518）拿到的是同一个 `{id}`，同样进不去。

**建议改法**（一处）：chip 点击时把类型带上，`runDeviceCommand(chip, {id: antennaId, type: 'antenna'}, …)`；或把判断放宽成 `device && (device.type === 'antenna' || (!device.type && device.id))`。补一条断言：chip 路径传进去的 device 必须让 `bandBlockedMessage` 走天线分支。

## 二、项 2：联动整波段无候选（通过）

联动打开后报 `50100`（6m，本席位没有任何 6m 天线）：

```
#opAntSwitchNote = "6M 该频段没有本席位可达的天线"   （warn）
toast            = 1 次，同文案
```

- 文案不含「该天线不支持」，也不是两句话拼在一起。
- 另外单独验了 `bandBlockedMessage` 的非天线分支（页面实载的 `link-notice.mjs?v=1.2.0` 里直接调用）：`bandBlockedMessage(t, {antenna:false, note:''}) === '该波段没有可用天线，未下发'` —— 整波段口径本身没坏。
- 说明：联动拒绝这条黄字走的是 `rejectNotice`（`op.station.reason.no-antenna`），不是 `op.device.bandBlocked`；「该波段没有可用天线，未下发」只在「非天线的波段拦截」上出现。

## 三、项 3：版本位（通过）

```
/js/main.mjs?v=2.4.58
/js/pages/op-page.mjs?v=2.4.58
/shared/op/link-notice.mjs?v=1.2.0
```

`index.html` → `main.mjs` → `op-page.mjs` 一致，`link-notice.mjs` 同步升到 1.2.0。

## 四、项 4：不退化（通过）

| 检查 | 实测 |
| --- | --- |
| 手动点击 ACK 档 | 2 秒内只有一条文案 `已切换到 ANT 20/15/10（设备已回执）`，无改写 |
| 联动绿字与 `verified` | 2m **−40ms**、15m **−28ms**（≤0.2s） |
| 联动文案 | 均为「（回读已确认）」，未出现「设备已回执」 |
| 报文→发布 / 端到端 | 104–108ms / 167–172ms |
| 拒绝提示 | `#opToast` 仍只弹 **1** 次 |

## 五、项 5：全量（通过）

`npm test`（不加 `--test-force-exit`）：**EXIT=0**，33s，`tests 1157 / pass 1157 / fail 0 / cancelled 0`，全文 0 处 `not ok`。

## 六、证据

| 文件 | 内容 |
| --- | --- |
| [pr18k-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18k-browser.txt) | 11 条结论：点天线/联动/ACK/绿字/版本位原文 |
| [pr18k.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18k.json) | 原始采样（文案、时间轴、计时） |
| [pr18k2-green.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18k2-green.txt) | 补测 2m/15m 联动绿字（首轮误用 432000 即 70cm） |
| [pr18k-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18k-full.txt) | 全量 1157/1157、`cancelled 0` |
| [pr18k-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18k-op.png) | 复验结束时 OP 截图 |

## 七、放行结论

- **暂不放行**：项 1 是本次改动的目标场景，实际未生效（文案仍自相矛盾）。
- 改法只要一处（chip 点击带上 `type`，或放宽判定），改完只需复验「点天线文案只含该天线那一句、且不含『该波段没有可用天线』」，其余项无需重跑（本轮已全绿）。
