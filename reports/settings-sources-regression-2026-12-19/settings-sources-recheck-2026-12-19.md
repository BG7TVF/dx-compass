# 设置 → 数据源 · 修复复测报告

- 测试对象：`http://103.82.54.63:5758`
- 部署版本：`style.css?v=3.0.7`、`i18n.js?v=2.4.20`、`main.mjs?v=2.4.13`
- 测试时间：2026-12-19 18:30–18:42（Asia/Shanghai）
- 测试方式：HTTP API（登录 Cookie）＋ 无头 Chrome/CDP 真实 DOM 交互；i18n 用部署字典静态比对
- 代码改动：无；未提交、未推送
- 结论：**3 个修复项均通过，回归关键项通过；无阻塞问题。** 另有 2 条待确认/观察项，见文末

## 修复项复测

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 400 校验失败不再落库 | 通过 | Club Log、eQSL 均为 400，请求前后 `/api/sync/status` 完全一致，`enabled=false` |
| 2 | 清 HamQTH 不影响 QRZ；未配置不显示已登录 | 通过 | 假 QRZ 保存后 `configured=true`、`username=bg7tvf-test`；清 HamQTH 后仍保留；清 QRZ 后恢复空值 |
| 3 | de/fr/ja 不再出现 `Missing credentials`/`Clear credentials` | 通过 | 三种语言的按钮、徽标、计数、平台说明均为对应语言；无英文回落 |

### 1. 400 不落库（Club Log / eQSL）

对每个平台先复位为关闭，再发送 `enabled=true` 且必填为空的请求：

```json
{"ok":false,"error":"required-missing","fields":["callsign"]}
```

- 两次均返回 HTTP 400。
- `/api/sync/status` 与请求前逐字段比较：`targets`、`secrets`、`global`、`readiness`、`blocked` 全部一致；立即读取和 1 秒后读取均无差异。
- 请求后 `enabled=false`，`readiness.reason=disabled`。
- 追加「已有值不被覆盖」验证：先以关闭状态保存 Club Log `callsign=BG7TVF`、eQSL `callsign=BG7TVF / qthnick=TEST`，再发送缺必填的启用请求；两次均 400，前后状态完全一致，原有值保留且 `enabled` 仍为 false。
- 关闭状态空凭据保存：HTTP 200，保存前后状态一致（无额外变化）。

说明：服务器 `var/sync.json` 无 SSH/文件访问权限，无法直接读取磁盘文件；以上以 `/api/sync/status` 的持久化读取结果（两次独立请求、跨秒一致）作为等价验证。

### 2. 凭据隔离与「已登录」显示

- 初始：`configured=false`、`session=false`，页面显示「未配置 / Nicht konfiguriert」，**未显示「已登录」**。
- 保存临时 QRZ：`bg7tvf-test / Fake-Test-2026!` → `configured=true`、`username=bg7tvf-test`；异步登录失败后状态显示「登录失败」，未显示「已登录」。
- 保存临时 HamQTH → 清除 HamQTH：
  - 确认弹窗正常；
  - 清除后 `hamqthConfigured=false`；
  - QRZ 仍为 `configured=true`、`username=bg7tvf-test`，用户名保留。
- 再清除 QRZ：`configured=false`、`username=""`、`session=false`，页面显示「未配置」。

结论：清 HamQTH 不再影响 QRZ；配置缺失时不会误显示「已登录」。

### 3. de/fr/ja i18n

部署字典 `i18n.js?v=2.4.20` 中 `sync.*` 键 128 个，de/fr/ja 均无缺失；`sync.needCreds`、`sync.clear` 已本地化：

| 语言 | 缺凭据徽标 | 清除按钮 |
|---|---|---|
| de | `Zugangsdaten fehlen` | `Zugangsdaten löschen` |
| fr | `Identifiants manquants` | `Effacer les identifiants` |
| ja | `認証情報がありません` | `認証情報を削除` |

页面抽查（真实 DOM）：

- 德语：`Online-Logs`、`Sync-Takt & Station`、`Deaktiviert`、`Experimentell`、`Zertifikat bereit`、`Nicht gespeichert`、`Ausstehend 0 / OK 0`、`API-Dokumentation`，平台说明全部德语；无 `Missing credentials`、无 `Clear credentials`。
- 法语：`Journaux en ligne`、`Désactivé`、`Expérimental`、`Non enregistré`、`En attente 0`，按钮 `Effacer les identifiants`。
- 日语：`オンラインログ`、`無効`、`実験的`、`未保存`、`待機 0`，按钮 `認証情報を削除`。
- 德语页无中文回落（CJK 检测 false）；日语页 CJK 为正常日文汉字。

证据：`evidence-r2/de-i18n-fixed.png`

## 回归关键项

| 检查项 | 结果 | 说明 |
|---|---|---|
| 关闭状态空凭据保存 | 通过 | HTTP 200，状态无变化 |
| 启用缺必填返回 400 | 通过 | Club Log/eQSL 均 400 `required-missing` |
| QRZ 报错清洗 | 通过 | 显示「账号或 API Key 被拒」，无 `STATUS=`/`REASON=` |
| 修改输入后旧错误消失 | 通过 | 测试结果节点隐藏并清空 |
| HTTP 405 文案 | 通过 | 「接口地址不支持该方法，请核对地址/端点 · HTTP 405」 |
| LoTW 必填拦截 | 通过 | 启用后保存被本地拦截 `cqz`/`ituz`，`/api/sync/config` 请求数 0 |
| LoTW 字段与小字 | 通过 | 证书、CQ、ITU；无 `set-desc` 小字 |
| 「未保存」状态 | 通过 | 输入后出现，改回原值后消失 |
| Wavelog 高级折叠 | 通过 | 默认折叠，展开后显示「载荷格式」；德语为 `Nutzlast` |
| 保存不跳顶（上轮） | 未重复触发 | 本轮保存路径未改动；上轮已验证 `scrollTop` 不变 |

## 清理与环境状态

- 六个平台最终均为 `enabled=false`、空值（Wavelog `format=adif`）。
- 临时 QRZ 与 HamQTH 凭据均已清空：`configured=false`、`hamqthConfigured=false`。
- 语言已恢复 `zh`。
- 浏览器会话与 API 会话均已退出：`/api/auth/status` 为 `authenticated=false`。
- 无代码改动、无提交；仅新增本报告与截图。
- 说明：假 QRZ 登录失败在服务端留下 `loginBlocked=true` / `loginError="Username/password incorrect"` / 已过期的 `loginRetryAt`。凭据已清空，页面按「未配置」显示，不显示「已登录」；该错误元数据不影响当前凭据状态，但如需完全归零需服务端重启或提供清理入口。

## 待确认 / 观察

1. **服务端必填校验只覆盖普通字段，不覆盖 secret**：Club Log 在 `callsign` 有值、`apikey` 为空时，`POST /api/sync/config` 仍返回 200 并写入 `enabled=true`，`readiness.reason=credentials`。前端「保存此平台设置」会本地拦截，上传也不会执行；但直接调用 API 可产生「已启用但无口令」的状态。若验收要求 API 层也返回 400，需要补充 secret 必填校验。
2. **QRZ 保存后状态徽标有短暂延迟**：保存假 QRZ 后，异步登录结果返回前的一小段时间内，卡片状态仍显示「未配置」；登录失败结果返回后变为「登录失败」。未出现「已登录」误显示，不影响本轮要求。
