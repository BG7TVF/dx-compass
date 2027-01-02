# 候选 7db3235 复验报告（B1 收尾：createDefaults 认实例）— 通过

- 结论：**通过**。两条命令都不加 `--test-force-exit` 自然退出，汇总完整，`cancelled 0`，`after()` 护栏无残留。可以合并 PR #16、打 `v0.4.28`。
- 对象：`origin/release/0.4.28-release` → `7db3235`；`1adadbd..7db3235` = 2 文件 +25/−6（`lib/devices/custom/registry.js` 五协议「实例优先 → 工厂次之 → 默认实现」、`tests/devices.test.js` 新增重置后实例保持断言 + 护栏双查）
- 环境：工作区直接跑测试（Node 22.23.4，无假设备/broker/隔离实例参与）
- 边界：未触碰测试服 103.82.54.63，未合并、未打 tag、未发版

## 一、点名复跑

| 命令 | 退出 | 用时 | 汇总 |
| --- | --- | --- | --- |
| `node --test tests/devices.test.js` | **0** | 26s | `tests 130 / pass 130 / fail 0 / cancelled 0 / skipped 0` |
| `npm test` | **0** | 32s | `tests 1110 / pass 1110 / fail 0 / cancelled 0 / skipped 0 / todo 0` |

- 两次运行均无 `not ok`（`cand21-devices.txt` / `cand21-natural.txt` 里 `not ok` 计数为 0），进程自行退出，不再需要 `--test-force-exit`。
- `after()` 护栏（`tests/devices.test.js:73`，过滤 `TCPConnectWrap` / `TCPSocketWrap`）在两次运行中都为空断言通过。

## 二、修复生效验证

直接调注册表，验证「实例优先」在重置后不会被丢掉：

```
resetForTests({mqtt: offline, tcp: offlineTcp})
  mqtt 实例保持: true
  tcp 实例保持: true
```

即此前「`resetForTests({mqtt: offlineMqtt()})` 静默回落真实适配器」的根因已消除；`custom` 这条路径不再建真 socket，`amp-link` / `switch-link` 的工厂注入保持原样（生产回落分支未改）。

另：本轮之前「机器网络失败快慢决定护栏是否通过」的环境依赖也一并消失——测试不再发起任何真实连接。

## 三、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand21-devices.txt` | 单文件：`130/130`、`cancelled 0`、`EXIT=0`、26s |
| `evidence/cand21-natural.txt` | 全量：`1110/1110`、`cancelled 0`、`EXIT=0`、32s |

## 四、发版判断

- 硬门槛（`npm test` 自然退出 + `cancelled 0` + 汇总完整）**已达成**，B1 关闭。
- 前几轮已通过并保持：版本位 2.4.51（main/op-page）/ 2.4.50（i18n）/ 1.6.13（op.css，旧缓存 URL 返回当前字节）、成功文案「已切换到 {ant}（设备已回执）」+ 回退句、P2 现算文案 481ms 内同档、band-mismatch 黄色不被顶掉、静默设备无绿、同主题多帧缓存与 `since` 语义。
- 结论：可以合并 PR #16 并打 `v0.4.28`（tag 与 `package.json` 0.4.28 一致）。
