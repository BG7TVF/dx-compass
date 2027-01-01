# dx-compass 候选 `c0a4647` 复测结论（第 13 轮：部署核对 + 换口计时）

- 版本：`release/0.4.28-candidate` @ `c0a4647`（含 `b4bf6f8` route 逐跳回读诊断、型号链路催读）
- 环境：同一隔离环境；死设备 `switch-2` 原样保留（仍每 2 秒 `custom poll: switch-2=transport-timeout`，累计 1442 条）
- 约束：未接触 103.82.54.63，未合并、未发版

---

## 0. 先纠一个我自己的错（影响前两轮结论）

`0c16cb7` 与 `3c3c279` 两轮我贴出的"仍 29–30 秒 / probe 恒 null"，**是在没换成功的旧进程上测的**。原因：我一直用 `pkill -f "node-red -s settings.js"` 停服务，但实际进程名是 `node-red`（子进程由 `sh -c node-red -s settings.js` 拉起），pkill 没匹配到；监听 5758 的仍是 04:37:42 启动的旧进程。

所以那两轮的数据作废，probe 恒 null 也不是"走了型号链路"，而是**根本没跑到新代码**。本轮已改为按 `ss -ltnp` 拿 pid 再 kill。

---

## 1. 部署核对（本轮）

| 核对项 | 结果 |
|---|---|
| `git rev-parse HEAD` | `c0a4647`（分支 `rc0428b`） |
| `grep -rn "readback_probe" lib/ public/ flow.json` | 10 处命中（`lib/devices/commands.js:340/1347/1398`、`lib/devices/service.js:581` 等） |
| `waitModelReadback` | `lib/devices/commands.js:315` 定义、`1379` 调用 |
| 服务进程 | `pid=19552`，启动时间 **05:27:15**（确认是重启后的新进程） |
| 浏览器强刷 | `Page.reload{ignoreCache:true}` 后加载 `/js/pages/op-page.mjs?v=2.4.47` |
| 快照字段 | `switches["switch-1"].readback_probe` 有值（不再是 null，也不再缺键） |

## 2. 202 里的 `steps[].readback_probe`（原文）

```json
{"ok":true,"command_id":"cmd-mydi914r-1","target_antenna_id":"antenna-4",
 "steps":[{"device_id":"switch-1","port":"in","outlet":"ant4","status":202,"verified":false,
   "readback_probe":{"probes":2,"since":1798838924593,"last_at":1798838924593,
     "last_at_iso":"2027-01-01T21:28:44.593Z","last_error":null,"cached":false,
     "last_values":{"state":"idle","out_count":5,"position":4,"ports":{"in":"ant4"},
       "switching":false,"rf_detected":false,"tx_active":false,"temperature":31.5},
     "last_ms":4,"source":"custom","hit":true,"window_ms":8000}}],
 "preempted":[],"readback_probe":{…同上…}}
```

**`source` = `custom`**。另外 `GET /api/devices` 里 `switch-1.access_method` 本身就是 `custom`——所以**不需要改接入方式**，这台一直就是"自定义 + MQTT + 预设 dx-json-switch"那条路。上一轮"走型号/继电器链路"的推断不成立，根因是我没重启（见第 0 节）。

## 3. 换口计时（`c0a4647`，设备 ACK 300 ms、心跳 5 秒、`switch-2` 死设备在位）

| # | 方向 | 点击 | verified | 绿色 | 判定 |
|---|---|---|---|---|---|
| 1 | ant4→ant3 | 21:28:59.497 | **0.36s** | 0.53s | 通过 |
| 2 | ant3→ant4 | 21:29:43.917 | **0.34s** | 0.50s | 通过 |
| 3 | ant4→ant3 | 21:30:31.069 | **0.36s** | ≈0.5s | 通过 |
| 4 | ant3→ant4 | 21:31:14.941 | **0.37s** | ≈0.5s | 通过 |
| 5 | ant4→ant3 | 21:31:58.250 | **4.55s** | ≈4.7s | 抖动（超 1s） |
| 6 | ant3→ant4 | 21:32:11.263 | **0.36s** | ≈0.5s | 通过 |

5/6 命中"verified ≤1 秒、绿色 ≤1.5 秒"的期望；1/6 落到 ~4.5 秒（≈ 等下一拍心跳）。

### 抖动样本（第 5 次）时间线

```
21:31:58.250 点击 ANT-20/15/10
21:31:58.268 设备收到命令 ports={in:ant3}
21:31:58.569 设备上报 pos=3   ← +0.32s
21:31:58.569 设备上报 ACK 帧  ← 与回读帧同一毫秒
21:32:02.686 设备心跳 pos=3
21:32:02.794 应用 verified     ← +4.55s（采纳的是这一帧）
```

回读帧与 ACK 帧落在同一毫秒时，应用把这一帧当成"命令之前的旧帧"丢掉，转而等下一拍心跳。这解释了为什么绝大多数是 0.35 秒、偶发一次 ~4.5 秒（上一版我也遇到过 5.33 秒的同型现象）。

## 4. 死设备

`switch-2` 全程未动，超时告警仍每 2 秒一条（日志累计 1442 条），本版在其在位的情况下正常设备已能 0.35 秒确认。

## 5. 结论

- 部署核对：全部符合（HEAD `c0a4647`、探针命中、新进程、强刷后 `op-page?v=2.4.47`）
- `source`：`custom`（无需改配置）
- 换口：**基本通过**，6 次里 5 次 ≤0.5 秒；剩 1 次 4.55 秒的抖动，成因是"回读帧与 ACK 同毫秒到达时被判为旧帧"
- 建议：把这种情况（回读帧时间戳 ≥ 命令发出时间）也接受，或对"同毫秒伴生帧"放宽 100–200 ms，抖动即可消除，之后可以准备现场部署
