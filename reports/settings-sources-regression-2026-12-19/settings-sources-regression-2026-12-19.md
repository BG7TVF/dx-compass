# 设置 → 数据源 · 定向回归报告

- 测试对象：`http://103.82.54.63:5758`
- 部署版本：`style.css?v=3.0.7`、`i18n.js?v=2.4.19`、`main.mjs?v=2.4.13`
- 实施分支：`trae/agent-1c033371f622e272`（改动未提交，以测试服部署为准）
- 测试时间：2026-12-19 18:07–18:24（Asia/Shanghai，页面 UTC 10:07–10:24）
- 账号：`admin`（登录字段 `username`）
- 测试方式：HTTP API（curl + 登录 Cookie）＋ 无头 Chrome 通过 CDP 读取真实 DOM/交互；i18n 键集用同一份部署字典做静态比对
- 代码改动：无；未提交、未推送；测试结束后已退出登录

## 结论

**未通过，存在 2 个高优先级问题，建议阻塞本次交付。**

- 高：`POST /api/sync/config` 返回 400 `required-missing` 时，仍把 `enabled`/字段值写入配置（保存失败但已生效）。
- 高：清除 HamQTH 凭据会连带清空 QRZ 凭据（本次测试中 QRZ 的 `bg7tvf` 凭据已被该缺陷清空）。
- 中：德语数据源页仍有英文回落（`Missing credentials`、`Clear credentials`），fr/ja 相同。

## 逐项结果

| # | 检查项 | 结果 | 说明 |
|---|---|---|---|
| 1 | 关闭状态允许空凭据保存；启用缺必填 400；测试/上传校验 | **部分通过** | 200/400 状态码与 `required-missing` 正确；测试返回 `code=config`，`/api/sync/status` 的 `readiness.reason=credentials`；但 400 请求仍落库（问题 1） |
| 2 | QRZ 401/403 不显示原始参数；改输入后旧错误消失 | 通过 | 测试结果显示「账号或 API Key 被拒」，不含 `STATUS=`/`REASON=`；输入后错误立即隐藏并清空 |
| 3 | HTTP 405 文案 | 通过 | 显示「接口地址不支持该方法，请核对地址/端点 · HTTP 405」；改输入后错误消失 |
| 4 | 德语数据源页全德语，fr/ja 抽查 | **未通过** | 平台说明、区块标题、徽标、计数、API docs、Wavelog 说明均为德语；但缺凭据徽标与清除按钮为英文（问题 3）。fr/ja 同样 |
| 5 | 右上角「保存设置」；必填提示一处；改回原值「未保存」消失 | **部分通过** | 文案为「保存设置」；必填仅在字段标签旁出现一次（每个必填字段各一处），无重复错误文本；改回原值后「未保存」消失。但主保存按钮实际在表单底部右侧，不在右上角 |
| 6 | LoTW 仅证书、CQ、ITU，无小字说明 | 通过 | 字段为「呼号证书（.p12）/CQ 分区/ITU 分区」，`set-desc` 数量 0 |
| 7 | 关键项回归 | **部分通过** | LoTW 拦截、保存前校验、开关徽标、保存不跳顶、S1/S4 去除、Wavelog 折叠、全局参数中文均通过；HamQTH/QRZ 清除凭据因串清失败 |
| 8 | 报告与清理 | 通过 | 已退出登录；HamQTH 测试凭据已清空；六个平台均恢复为未启用/空值；未提交代码 |

## 问题清单

### 问题 1（高）：400 `required-missing` 仍持久化配置

**复现（Club Log，eQSL 同样复现）：**

1. 复位为关闭、空值：`POST /api/sync/config {"targets":{"clublog":{"enabled":false,"values":{"callsign":""}}}}` → 200，状态 `enabled=false`。
2. 尝试启用但缺必填：`POST /api/sync/config {"targets":{"clublog":{"enabled":true,"values":{"callsign":""}}}}` → 400：

```json
{"ok":false,"error":"required-missing","fields":["callsign"]}
```

3. 再读状态：`clublog.enabled=true`（`readiness` 为 `{"ready":false,"reason":"credentials","detail":"Callsign"}`）。

**期望：** 400 时整次写入不生效，`enabled` 保持 `false`。

**影响：** 页面先提示「有必填项未填写」，但刷新后开关已变为启用；平台处于「已启用但无凭据」状态，后续上传只能被 readiness 拦住，配置状态与用户操作不一致。

**备注：** 用 `/api/sync/action {"action":"run","provider":"clublog"}` 触发时返回 `queued` 包含全部六个平台（`provider` 参数未起过滤作用），但 `pending=0` 且 readiness 为 `credentials`，未发生实际外发。

### 问题 2（高）：清除 HamQTH 凭据会连带清空 QRZ 凭据

**测试前：**

```json
{"configured":true,"username":"bg7tvf","session":true,"sessionExpire":"Sun Oct 17 14:42:53 2027","hamqthConfigured":false}
```

**操作：** 数据源页 HamQTH 卡片保存测试账号后，点「清除凭据」并确认（前端发送 `POST /api/qrz/config {"hamqthUser":"","hamqthPass":""}`）。

**测试后：**

```json
{"configured":false,"username":"","session":true,"hamqthConfigured":false,"hamqthUsername":"","hamqthSession":false}
```

**期望：** 只清空 HamQTH，QRZ 的 `configured/username/password` 不受影响。

**影响：** QRZ 持久凭据丢失；因会话仍在，呼号查询区仍显示「已登录」，但用户名为空，重启或会话过期后 QRZ 将不可用。**本次未恢复 QRZ 凭据**：口令不可得，且按任务要求不做 auth 恢复；需要人工重新录入。

**补充：** QRZ 卡片的「清除凭据」确认弹窗可正常打开（文案「确定清除 QRZ.com 的凭据？…」）；由于 QRZ 已被连带清空，为避免再次改动，点击取消，未再次执行清除。

**证据：** `evidence/qrz-after-hamqth-clear.png`

### 问题 3（中）：de/fr/ja 数据源页英文回落

德语页面可见英文：

- 缺凭据徽标：`Missing credentials`（应为德语，如 `Zugangsdaten fehlen`）
- 平台按钮：`Clear credentials`（应为德语，如 `Zugangsdaten löschen`）

同一份部署字典中 `sync.needCreds`、`sync.clear` 的 de/fr/ja 值与英文完全相同；其余数据源键（平台说明、字段标签、计数、Wavelog 高级说明等）均已本地化。fr/ja 存在相同两处。

**证据：** `evidence/de-source-missing-credentials.png`

## 通过项明细

- **API 校验**
  - 关闭 + 空字段：`200`，配置保持关闭。
  - 启用 + 缺必填：`400 {"ok":false,"error":"required-missing","fields":[...]}`。
  - `POST /api/sync/test` 空凭据：`code=config`、`field=callsign`；无效 QRZ Key：`code=auth`、`detail=""`；405：`code=method`。
  - 上传 readiness：启用但无凭据时为 `reason=credentials`，未上传。
- **错误处理**
  - QRZ 401/403 显示「账号或 API Key 被拒」，DOM 中无 `STATUS=`/`REASON=`。
  - 修改输入后测试结果节点 `hidden=true` 且文本清空。
  - HTTP 405 显示「接口地址不支持该方法，请核对地址/端点 · HTTP 405」。
- **i18n**
  - 德语：标题「ONLINE-LOGS」、区块「SYNC-TAKT & STATION」、按钮「Diese Plattform speichern/Test/Jetzt hochladen…」、徽标「Deaktiviert/Experimentell/Zertifikat bereit/Nicht gespeichert」、计数「Ausstehend 0 / OK 0」、API「API-Dokumentation」均德语。
  - 五个有说明的平台（Club Log、QRZ、eQSL、HRDLog、Wavelog）说明均德语；LoTW 按设计无小字说明；Wavelog 高级项「Erweiterte Optionen / Nutzlast / roher ADIF-Body…」德语。
  - fr/ja 抽查：`saveCfg`、`syncTitle`、`saveGlobal`、字段标签、平台说明均对应语言；无中文回落（德语页 CJK 检测为 false）。
- **交互**
  - 开关切换即时更新徽标：`未启用 → 缺凭据 → 未启用`，未发保存请求。
  - 输入后「未保存」出现；改回原值后消失。
  - Club Log 缺两项时：2 个字段红框、2 个标签「必填」、状态提示 1 条，`/api/sync/config` 请求数为 0。
  - LoTW 启用但 CQ/ITU 为空：拦截 `cqz`、`ituz`，请求数 0；LoTW 无任何小字说明。
  - 保存后滚动位置保持：`scrollTop 3281 → 3281`（Wavelog 卡片保存）。
  - 呼号查询区无 `S1`/`S4` 文本。
  - Wavelog 高级项默认折叠，展开后显示「载荷格式 / ADIF / DX-Compass JSON / 表单文件」。
  - 全局参数 11 项标签全部中文。
- **清理**
  - 六个平台最终均为 `enabled=false`、空值（Wavelog `format=adif`）。
  - HamQTH：`hamqthConfigured=false`、用户名/口令为空。
  - `POST /api/auth/logout` 返回 200，`/api/auth/status` 为 `authenticated=false`；浏览器会话同样已退出。
  - 工作区无代码改动，未提交；仅新增本报告与证据图片。

## 待确认

1. 主保存按钮文案为「保存设置」，但位于设置表单底部右侧，不在右上角；若验收要求位置也在右上角，则该项不通过。
2. 405 文案在标准句子后附带 `· HTTP 405` 细节；若要求严格只显示固定句子，需要去掉 detail。

## 证据文件

- `evidence/de-source-missing-credentials.png`：德语页 Club Log 卡片，可见 `Missing credentials` 与 `Clear credentials`。
- `evidence/qrz-after-hamqth-clear.png`：清除 HamQTH 后，QRZ 显示「已登录」但用户名/口令为空。
- `evidence/de-wavelog-advanced.png`：德语 Wavelog 高级折叠展开后的德语说明。
