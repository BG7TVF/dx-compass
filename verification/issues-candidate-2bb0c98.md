# 候选 2bb0c98 问题清单

对象：`release/0.4.28-candidate` @ `2bb0c98`（#14 `16528e9` + #15 `4972f66`）
结论：**阻塞**（2 项需修，1 项次要）

---

## B1（阻塞）band-mismatch 仍输出红色「指令发送失败」

- 对应要求：第 7 项「band-mismatch 黄色且不写「指令发送失败」」
- 复现：
  1. 席位 1 电台在 20m，OP 天线面板点 6m 天线 `ant-6`
  2. 服务端 409：`{"ok":false,"band":"20m","antenna_bands":["6m"],"error":"band-mismatch"}`
  3. 界面 `#opAntSwitchNote` = `指令发送失败 · 该天线不支持 20m，可用 6m`，class 含 `bad`（红）
- 证据：`evidence/cand5-ui2.txt`（7b-2 / 7b-3 FAIL）
- 根因：`public/js/pages/op-page.mjs` 的
  `const blocked = !!result && result.error === 'band-mismatch';` 位于 `if (!ok)` 分支，
  但 `public/shared/core/transport.mjs` 对非 2xx 直接 `throw new HttpError(response, url, body)`，
  控制流落到 `catch`（`op-page.mjs` 3183–3193 行），那里只特判 Timeout/Abort，
  于是固定打印 `op.device.commandFailed`。新增的黄字分支对天线按钮不可达。
- 建议修法：在 `catch` 分支里用 `error.body.error` 复用同一判定（`band-mismatch` →
  `t('op.device.bandBlocked')` + `warn`），或让 4xx 以 `{ok:false, ...body}` 返回而不抛异常。
- 回归关注：设备页 `dev.error.band-mismatch` 走的是同样的 transport，改完两边口径要一致。

## B2（阻塞）联动切换成功后旧红字要挂到 30 秒才消失

- 对应要求：第 3 项「联动切换成功后不残留超时红字」
- 复现：
  1. 停掉继电器 → OP 点 `ant-20`，得到红字 `指令发送失败 · 连接设备或 MQTT 代理失败`
  2. 恢复继电器 → 频率 20m→40m，服务端联动成功
     （`band_link.S1.last = {band:"40m", antenna_id:"ant-40x", reason:"single-band", status:202}`）
  3. 之后 12 秒内红字一直在，直到 30 秒寿命到期才撤
- 证据：`evidence/cand5-ui3.txt`（时间线 t=1.0s…12.3s 全部 `bad`）
- 根因：`noticeSuperseded(info)` 要求 `info.unconfirmed === false`；
  继电器矩阵下发后只写 `unverified`、不写 ports（`lib/devices/commands.js`：
  `const state = semantics.readback ? 'pending' : 'unverified';`），
  `unconfirmed` 恒为 true，所以「又成功切了一轮」不构成作废条件，只能等 30 秒。
- 建议修法：把「提示之后又成功下发过一次」也作为作废条件
  （比较 `band_link.seats[key].last.ts` 或该设备 `last_command_ms` 晚于 `antSwitchNotice.at` 且状态 2xx），
  或在成功后主动清掉同一面板的旧失败提示。

## M1（次要，不阻塞）其余 9 种语言仍写「自动绑定/自动新建席位」

- 对应要求：第 5 项「设备页文案与下拉说明已改，不再写「自动绑定」」
- 现状：`dev.seat.assignAuto` 只更新了 zh / en；de、fr、es、pt、ru、it、ar、ko、ja 仍是
  「自动新建席位」的旧说法（如 de `Ohne Zuordnung (Platz automatisch anlegen)`、
  ja `未割当（シートを自動作成）`）。
- 证据：`evidence/cand5-api.txt` 第 5a 项明细（列出的 11 条里后 9 条是旧文案）。
- 建议：随 B1/B2 一起补齐这 9 种语言，或让这些语言回落到新英文文案。
