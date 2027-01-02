# PR #18 候选 f3eb427 定向复验（通过，可放行）

- 结论：**通过**。点一根本不支持当前波段的天线，`#opAntSwitchNote` 只写 `该天线不支持 6m，可用 20m / 15m / 10m`，不再出现「该波段没有可用天线」；整波段无候选的联动文案未受影响；实载 2.4.59。
- 对象：`f3eb427`（chip 点击传 `{id, type:'antenna'}`；新增 `isAntennaTarget(device, body)` 放宽判定，两处 `bandBlockedMessage` 调用点都用它）
- 环境：隔离实例（Node-RED 57585、假切换器 18845、RadioInfo 12060，真 Chrome）；未触碰现场与测试服；未合并、未发版

## 一、项 1：点天线（通过）

夹具：`ANT 20/15/10`（bands `20m 15m 10m`，不含 6m）挂端口 1；电台报文 `50100`（6m）；点击该天线 chip。

```
#opAntSwitchNote = "该天线不支持 6m，可用 20m / 15m / 10m"
cls = op-bottom-note op-antswitch-pending warn
下发 = 0（CMD sw-g +0）
```

| 检查 | 结果 |
| --- | --- |
| 只含该天线那一句 | ✅（上一版是 `该波段没有可用天线，未下发 · 该天线不支持 6m…`） |
| 不含「该波段没有可用天线」 | ✅ |
| 拦截不下发 | ✅ |

chip 处理器现在传 `{id, type:'antenna'}`，`isAntennaTarget` 同时兜住「只有 id、但命令体里的 `device_id/antenna_id` 就是它」的形状，因此两处调用点（正常响应分支与异常分支）都会走天线口径。

## 二、项 2：整波段无候选（联动）未受影响（通过）

联动打开后报 `50100`（6m，本席位没有任何 6m 天线）：

```
#opAntSwitchNote = "6M 该频段没有本席位可达的天线"（warn）
toast = 1 次，同文案
```

不含「该天线不支持」，也不是两句拼接；拒绝仍只弹一次 toast。

> 过程说明：同一实例上连跑第二遍时曾见到 2 次 toast，应用日志显示那两次是**两次真正的 no-antenna 判定**（两条不同 `ts`，结论键不同，各弹一次属预期）；换全新实例重跑为 1 次，已按干净实例结论记录。

## 三、项 3：版本位（通过）

```
/js/main.mjs?v=2.4.59
/js/pages/op-page.mjs?v=2.4.59
/shared/op/link-notice.mjs?v=1.2.0
```

`index.html` → `main.mjs` → `op-page.mjs` 三处一致（`performance` entries 实测请求到的 URL）。

## 四、证据

| 文件 | 内容 |
| --- | --- |
| [pr18l-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18l-browser.txt) | 6 条结论（点天线文案/不含整波段句/不下发/联动文案/toast/版本位） |
| [pr18l.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18l.json) | 同上的结构化采样 |
| [pr18l-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18l-op.png) | 复验结束时 OP 截图 |
| [pr18l.mjs](file:///workspace/dx-compass-a4emwlpd/verification/e2e-scripts/pr18l.mjs) | 本轮探针（真实点击 chip + note 采样 + toast 计数 + perf） |

## 五、放行结论

- 本轮 3 项全部通过，上一轮的阻塞项（点天线文案自相矛盾）已消除。
- **建议放行**：可合并 PR #18 并打 tag / 发 Release（`package.json` 0.4.29，版本位 2.4.59，tag 与版本位保持一致）。
