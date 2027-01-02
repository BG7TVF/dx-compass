# 候选 3105822 问题清单

对象：`release/0.4.28-candidate` @ `3105822`（#14 `577b897` + #15 `2f0728b`）
结论：**阻塞**（3 项需修，均为反馈时序/文案一致性；功能主链路已通过）

---

## B1（阻塞）正常设备 confirmed 2.6 秒、绿色 5.6 秒才出现

- 要求：点击后 1–2 秒内 `verified` + 绿色「已切换到 …」，并验证 `waitSwitchReadback` 等 ACK 期间命中即返回。
- 实测（`evidence/cand11.txt`）：
  ```
  夹具 radio-f(席位7) → sw-f(轮询口位 ant1) → ant-f1/ant-f2
  verifiedAt = 2643ms    greenAt = 5572ms    greenText = 已切换到 F 20m
  ```
- 根因假设：回读 ~2.6 秒到达，但 OP 的补刷只有命令后 350ms / 700ms 两次，绿色依赖 3 秒快照轮询里的「未回读 → 已确认」跳变。
- 建议：`waitSwitchReadback` 命中时向界面发一次 `deviceCommand` 广播或补刷；绿色判定在跳变当轮立即渲染。

## B2（阻塞）天线区与电台卡同刻文案不一致

- 要求：电台卡与天线区括号文案一致（都带回读位置）。
- 实测：
  ```
  天线区  op-bottom-note        : 指令已发送
  电台卡  op-station-note warn  : 已回执·未回读：设备确认收到命令，口位还没有回读
  ```
- 影响：同一事实两种说法；且「回读位置仍为 X」只在「无 ACK」时出现，带 ACK 的口位不一致仍显示「已回执·未回读」。
- 建议：有未确认走线时天线区优先显示 pending/未回执句（「指令已发送」只作 toast）；`acked && 口位不一致` 也走 `unackedMismatch`。

## B3（阻塞）band-mismatch 原因只保留约 3 秒

- 要求（回归项）：band-mismatch 黄色。
- 实测（`evidence/bm.txt`）：0–2.4s 为 `该波段没有可用天线，未下发 · 该天线不支持 20m，可用 6m`（黄），3.0s 起变为 `已发送，设备未回执（命令可能已执行）`。
- 根因：`noticeSuperseded` 遍历全部切换器，任一心跳/回读前进即作废旧提示（此前 B1 未收敛）。
- 建议：把作废范围限定到本次操作的通路设备（`route_ids`）或 `band_link.last.ts`。

## 观察（不阻塞）

- `switches.state` 在离线时仍为 `unverified`（面板写「切换状态 未回读 · 回读已过期」），`online=false` 与 `status.state=offline` 已一致，无自相矛盾。
- 假设备一律回 ACK，`回读位置仍为 X` 的端到端场景本环境无法构造，仅有代码与单测证据。
