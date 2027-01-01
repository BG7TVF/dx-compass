# 候选 delta 复验：`dd6b0c7 → a59991b`（release/0.4.28-candidate）

- 复验时间：2027-01-02
- 被测提交：`a59991b`（`merge: 并入 ... @ 0224cad`，含 `652d2f5` / `0224cad` / `8842d80`）
- 基线：`dd6b0c7`（上一轮已通过）
- 环境：隔离实例 127.0.0.1:57581（`git archive a59991b`），假 MQTT broker 18830 / 18832，假继电器 18841；**未接触测试服 103.82.54.63，未合并、未发版、版本号仍 0.4.27**
- 证据目录：[verification/evidence](file:///workspace/dx-compass-a4emwlpd/verification/evidence)

## 结论

**阻塞**：8 项里 7 项通过，第 6 项（状态文案互斥）只修了「下发过切换命令」的一半路径，**从未下发过切换命令、但心跳正常在报的切换器仍然显示「等待首次上报 + 最近上报 xx:xx:xx」**，与本轮要求相反。详见 [issues-candidate-a59991b.md](file:///workspace/dx-compass-a4emwlpd/verification/issues-candidate-a59991b.md) 的 ISSUE-C3-1（含定位与修法）。

## delta 统计

| 对比 | 结果 |
| --- | --- |
| `dd6b0c7..a59991b` | 12 文件 +269/−26（与交接数一致） |
| `origin/main...a59991b` | 36 文件 +2203/−158（上一轮 `dd6b0c7` 为 32 文件 +1944/−142，增量即本次 12 文件） |

改动文件：`lib/devices/{commands,model,rf,service}.js`、`public/css/devices.css`、`public/index.html`、`public/js/i18n.js`、`public/js/main.mjs`、`public/js/pages/{devices,op}-page.mjs`、`tests/devices-{band-cm,switch-ack}.test.js`。

## 逐项结论

| # | 项目 | 结论 | 关键证据 |
| --- | --- | --- | --- |
| 1 | OP 可达天线 / ACK-only 不阻塞 / 无 `rf-graph-missing` | **通过** | `by_seat.S1.ant_switch.reachable=[ant-20,ant-40x,ant-6,ant-acksum]`；`route ant-20 → 202`（无 `rf-graph-missing`）；ACK-only 切换器 `switches.state=acked/verified=false/ports=null`，OP 天线按钮 5 个全可点，点击 `POST /api/devices/ant-acksum/command → 202`，提示「指令已发送」；设备页控制区「切换状态 已回执·未回读」 |
| 2 | 新建 dx-json-switch 预设 ACK 默认勾选、报文带 `msg_id`；显式关过的仍关 | **通过** | UI：选自定义+MQTT+预设 `dx-json-switch` 后复选框 `checked=true`（选预设前为 false）；`sw-preset2`（库里 ack:false）打开面板复选框仍不勾且隐藏字段回填原 spec；下发报文 `switch/device/sw-preset2/command {... "msg_id":"sw-preset2-…"}`；`ack:false` 落库并保留 `ack_off{match:msg_id}` |
| 3 | 70cm 保存成功、非法写法仍拒 | **通过** | `bands:"70cm,2m"` → 201/`bands:["70cm","2m"]`；`70 centimeters`、`70c` → 400 `invalid-band` |
| 4 | 100% 缩放下端口拖拽命中、落空仍提示 | **通过** | 1:1 缩放下拖 `matrix-drag:out1 → ant-drag:in` 建立 `rf:ant-drag:in~matrix-drag:out1`；起点偏移 7px（端口外）仍靠最近端口兜底建立 `rf:ant-drag2:in~matrix-drag:out2`；落空 toast「松开在另一个方形射频口上才能连线；拖到空白处不会创建。」；`.dev-canvas-wrap` 计算样式 `padding:16px` 双侧生效 |
| 5 | 删除设备：有选择→确认框→成功 toast；无选择→提示 | **通过** | 选中「待删天线」→ 确认框「确定删除设备「待删天线」吗？」→ OK → toast「设备已删除」且设备从快照消失；无选择时面板只剩「选中画布上的设备进行编辑。」，删除按钮不存在，模拟残留按钮点击 → toast「请先在画布上选中要删除的设备。」 |
| 6 | 状态文案不再「等待上报」与「在线·最近上报」并存 | **阻塞** | 见 ISSUE-C3-1。未下发过命令的切换器（`sw-never` 新建、心跳 481ms 前）`status={state:"awaiting", online:true, last_report:…}`，卡片渲染为「等待首次上报 最近上报 03:07:24」；PR14 夹具 `sw-ack/sw-a1/sw-a2/sw-data/sw-root/sw-save/sw-off/sw-hb/sw-dec` 全部同样并存 |
| 7 | 版本位 | **通过** | `index.html`：`main.mjs?v=2.4.40`、`i18n.js?v=2.4.31`、`devices.css?v=2.1.3`；`main.mjs` 内 `spot/settings/op-page?v=2.4.40`、`devices-page?v=2.4.15`，无裸导入；`?v=2.4.15` 的 devices-page 含 `nearestRfPort`、`dev.deleteNone`；`i18n?v=2.4.31` 含「已回执·未回读」「请先在画布上选中要删除的设备」；旧位 URL（2.4.39/2.4.14/2.4.30/2.1.2）返回的是当前实现，取不到旧内容 |
| 8 | 回归（ACK 两形态、心跳推进、route warning、联动/波段、结论栏两态） | **通过** | PR14 API 12 项全 PASS（1a/1b/1c、2a–2d、3a–3e，见 [cand3-pr14-api.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand3-pr14-api.txt)）；PR15 联动/波段浏览器回归见表下；结论栏两态：14020→`20M/已接在本频段天线上`，21470→`--/当前频率不在已知波段内`，0→`--/联动已开启，等待频段判定结果` |

PR15 浏览器回归要点（[cand3-pr15-ui.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand3-pr15-ui.txt)）：开关点击后 `POST {action:"band-link",seat:"S1",enabled:true}` 落库、勾选保持；表外频率 tick 空转（relay 0 次）；14020→20M 命中 `ant-20`（reason `already`）；50150→6M 下发 `ant-6`（继电器 channel 2 pulse）；144300→2M、430000→70CM 判为 `no-antenna`（夹具无该波段天线）；关开关后 `enabled:false` 落库。

## 测试

| 范围 | 结果 |
| --- | --- |
| 专项套件（op-band-link、devices、devices-switch-ack、devices-band-cm、devices-error-codes、device-access、custom-kernel、custom-transport、architecture、i18n-dictionary、op-seat-model、op-first-paint、shared-core、main-i18n、wall-server、device-form-pending、device-field-matrix） | 383 pass / 0 fail（[cand3-suites.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand3-suites.txt)） |
| 全量 `node --test` | 1077 pass / 0 fail（[cand3-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand3-full.txt)） |

## 复验脚本（隔离环境，可复跑）

`verification/e2e-scripts/cand3-api.mjs`（第 1/2/3/8 项，10 条 VERDICT 全 PASS）、`cand3-ui.mjs`（第 1/2/4/5/6/7 项浏览器）、`probe6.mjs`（第 6 项取证）、`broker3.mjs`（ACK-only 与预设主题假设备，端口 18832）。

## 唯一控制台告警

`/api/analysis/paths?hours=2 → 400`（隔离库无分析数据，既有，与本 delta 无关）。

## 建议

1. 修 ISSUE-C3-1（`lib/devices/service.js` `switchStatus` 的 `!state` 分支）后重跑 `cand3-ui.mjs` 的 6a/6b/6c 与 `probe6.mjs` 即可关闭本阻塞项。
2. 观察项（非阻塞）见 issues 文件的 C3-OBS-1/2/3，请在下个 patch 一并处理或确认可接受。
