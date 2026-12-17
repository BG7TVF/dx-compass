# 设备字段矩阵（唯一真值表）

> 状态：**规范（spec）** —— 本文件是设备页表单与服务端校验的唯一真值源。
> 任何 `devices-page.mjs` 的字段产出、`lib/devices/model.js` 的 `CONFIG_ALLOWED`、
> `lib/devices/access.js` 的取值域、`lib/devices/custom/schema.js` 的连接项校验，
> 都必须与本表一致；不一致时**先改本表并说明理由，再改代码**。
> 来源：[事故报告](incident-2026-12-16-device-settings.md) 根因 0 与 U1–U7；执行纪律见 [dev-sop.md](dev-sop.md)。
> 落地形式：`public/shared/device-field-matrix.mjs`（纯数据 + 纯函数，可被 `node --test` 直接断言）。

## 1. 列定义

每个字段一行，7 列：

| 列 | 含义 |
|---|---|
| `field` | 表单控件 name（去 `cfg_` 前缀后为真实键） |
| `label` | i18n 键（**必须域内**：不允许跨设备族复用） |
| `store` | 落库位置：`config` / `access` / `col`（devices 表独立列）/ `none` |
| `consumer` | `file:line` —— 谁读它。**填不出消费者的字段不得出现在界面上** |
| `group` | `identity` \| `physical` \| `conn` \| `vendor` \| `custom` \| `report` |
| `showWhen` | 可见条件表达式（见 §2） |
| `req` | 该条件下是否必填 |

### 1.1 `store=col` 独立列登记表（B3，2026-12-16 落地）

`devices` 表不进 `config_json` 的列此前不在本表任何一节里：`install_offset_deg` /
`travel_timeout_sec` 的类型归属在 `model.js:30-31` 与 `devices-page.mjs` 各写死一份，
界面渲染处甚至直接写 `value.type === 'antenna'`，加一个拥有该属性的类型必然静默漂移。
现在登记为 `public/shared/device-field-matrix.mjs` 的 **`COL_FIELDS`**，由门禁 T14.1–T14.6
逐格对账（列名必须是建表语句里的真实列、消费者必须填得出、边界值必须等于后端常量）。

| field | label | group | showFor | req | editor | 唯一消费者出处 |
|---|---|---|---|---|---|---|
| `name` | `dev.form.name` | identity | 全类型 | **必填** | form | `devices-sql.js` 全链路 |
| `parent_id` | `dev.form.parentFixed` | identity | 全类型 | 否 | **canvas** | `model.js wouldCycle/childrenOf`、`rf.js` 馈链 |
| `bands` | `dev.form.bands` | physical | `BAND_TYPES` | antenna/bpf/combiner 必填 | form | `model.js parseBands`、`radio/bands.js`、`op-page.mjs` |
| `install_offset_deg` | `dev.form.offset` | physical | `OFFSET_TYPES` = `['antenna']` | 否 | form | `ownership.js:303/327`、`batch.js:50` |
| `travel_timeout_sec` | `dev.form.travel` | physical | `TRAVEL_TYPES` = `['tower','rotator']` | 否 | form | `commands.js:36`、`tower.js:75`、`service.js:362` |
| `notes` | `dev.form.notes` | identity | 全类型 | 否 | form | `devices-page.mjs:1029/2457`、`devices-sql.js:445` |

三条口径：

1. **`editor` 区分"表单控件"与"画布连线"**。`parent_id` 的真值来自连线
   （`connectNodes → saveDevice({id, childId, parent_id})`），设置面板只出
   「父节点由连线决定」的只读说明；表单里再放一个父节点下拉就是第二个真值源，
   所以门禁反向断言它**不得**产出 `name="parent_id"` 控件。
2. 界面按 `showFor` 决定是否产出控件（不产出 DOM）；提交侧同一判定，
   **控件不在就不写该键**（`readInput` 返回 `null` 即跳过），交服务端 `model.js`
   按类型清零 —— 写死兜底值会在一次保存里把库里的列清回 0/120。
3. `OFFSET_TYPES` / `TRAVEL_TYPES` / `BAND_TYPES` 三组常量前端不再自持副本，
   与后端 `model.js` 的同名导出由 T14.2 断言逐格同表。

### 1.2 `config_json` 字段登记表（B1，2026-12-17 落地）

§1 这张表此前只存在于文档里：`config_json` 到底有哪些键、每个键怎么填，代码里只有两份互不对账的
实现 —— `model.js` 的 `CONFIG_ALLOWED`（只管落库放行）与 `devices-page.mjs` 的 `if (value.type === …)`
分支（只管界面）。§5 的 `cfg_port`、§12.1 #4 的口令长度都是这么漂的。

**唯一真值源已升格为代码**：[lib/devices/field-tables.js](../lib/devices/field-tables.js)

| 环节 | 落点 | 口径 |
|---|---|---|
| 真值源 | `FIELD_TABLES`（12 类，键数 = `CONFIG_ALLOWED[type]` 逐格相等） | 每行登记 `key / control / label / group / input / submit / consumers`，长度与数值边界一律引用 `model.js` 常量（`CONFIG_TEXT_LIMITS`、`SERIAL_BAUD`、`CONFIG_PROTOCOLS`） |
| 装载自检 | `SELF_CHECK_PROBLEMS`，`service.js` 装载即 `throw` | 键不在白名单、白名单有键未登记、分组/提交语义/控件类型未登记、无 label、无消费者出处、数值项缺 min/max、下拉无 options、型号表声明的长度 ≠ `CONFIG_TEXT_LIMITS` —— 任一命中就起不来 |
| 下发 | **`GET /api/devices`**（[flow.json:5633/5715](../flow.json) 的 http-in → `service.snapshot()`；`/api/devices/snapshot` 这个路由**不存在**，实测 404，见 §13.8）→ `snapshot.field_tables`；`table_driven` 是 **`field_tables` 内部的键**（[field-tables.js:765/776](../lib/devices/field-tables.js)），不是 snapshot 顶层键 | 紧凑契约（`fieldTableContract()`），**不外泄 `consumers`**；`table_driven` = 界面可整段按表渲染、不需查型号表的类型（8 类含 bpf/combiner，其含义是「一个控件都不出」） |
| 界面 | [field-table-render.mjs](../public/shared/field-table-render.mjs)（**D1 起为唯一出口**，见 §1.4） | 每一格由渲染模块按表产出：页面不再有 `cfgLimit()`、`SERIAL_BAUD`、`CAMERA_PROTOCOLS`、`ampFieldHtml` 与九段类型分支字面量，也不再有写死的 `maxlength="数字"` 或 `field.maxlength \|\| 100` 自持兜底（T15 #49/#51 + T18 #60–#63） |

三种行形态（互斥，自检按形态要求不同列）：

1. **静态行** —— `control` 写死真实控件名，T15 #48 双向对账：表里登记的界面真产出，界面产出的表里真登记。
2. **型号表派生行**（`derived:'vendor_catalog'` + `submit:'vendor-field'`）—— amp/rotator/switch/matrix 的
   `host / port / device_id / switch_id / topic_prefix / username / password / relay_url / serial_port /
   link_access / pulse_ms / status_port / radio` 等连接项**不手写**，装载时直接从
   `amp-models.js` / `rotator-models.js` / `switch-models.js` 的 `catalog()` 派生（`catalogFieldsFor()`），
   长度取 `model.js` 那份、型号表自己那份由自检对账。抄进本表 = 造出第三份真值源。
3. **内部键行**（`input:'none'`）—— 白名单放行但界面不产出控件的键，必须写明为什么不产出与真实消费者：
   `swr.port`（存量，全 lib 零消费者）、`tower.relay_type`（存量，建链走 `relay_url`）、
   `amp/rotator.hamlib_model` + `hamlib_backend`（`custom/vendor.js:37/40` 取型号自带编号）、
   `amp/switch/matrix.protocol`（由型号 `definition.protocol` 决定，界面只显示解析结果）、
   `rotator.baud/data_bits/stop_bits/parity`（转子串口参数由建链侧按串口服务器配置取值，
   `control.js:157-160`，面板不重复一份）。

覆盖率（实测 `node -e` 打印，2026-12-17）：

| type | 表行数 | `CONFIG_ALLOWED` 键数 | 静态行 | 派生行 | 内部行 | `table_driven` |
|---|---|---|---|---|---|---|
| radio | 1 | 1 | 1 | 0 | 0 | 是 |
| swr | 2 | 2 | 1 | 0 | 1 | 是 |
| serial | 7 | 7 | 7 | 0 | 0 | 是 |
| camera | 9 | 8 | 9 | 0 | 0 | 是 |
| antenna | 2 | 2 | 2 | 0 | 0 | 是 |
| tower | 7 | 7 | 6 | 0 | 1 | 是 |
| bpf / combiner | 0 | 0 | 0 | 0 | 0 | 是（不出控件） |
| amp | 11 | 11 | 0 | 8 | 3 | 否 |
| rotator | 13 | 13 | 0 | 7 | 6 | 否 |
| switch | 18 | 18 | 4 | 13 | 1 | 否 |
| matrix | 19 | 19 | 5 | 13 | 1 | 否 |

> camera 行数 9 > 键数 8：多的一行是「发现摄像头」按钮（`key:null`，`input:'widget'`，钩子
> `data-cam-discover`），无落库键但有消费者（`POST /api/devices/cameras/discover`）。

**D1 收口状态（2026-12-17，详见 §1.4）**：渲染侧已整段改为按 `field_tables` 产出，
`configFieldsHtml` 的类型分支与九段手写 markup 已删除，配套门禁 T18 断言的是**渲染模块 + 真表跑出来的 HTML**，
不再是"源码里搜得到这串字面量"。
**仍未收口（不得写成已完成）**：提交侧 `formConfig()` 依然按类型分支组装 body；
`collectFieldRow()` 丢弃预设键的缺陷未修（§1.3 末）；真机 DOM 渲染与浏览器验收（E2/E3）本轮未跑。

### 1.3 自定义设备：连接项 / 字段编辑器取值域同源（B2，2026-12-17 落地）

B2 要收的口与 B1 同一条：**界面不得自持第二份取值域**。B1 管的是 `config_json`（12 类设备），
本节管的是自定义设备的**连接项**（`access.connection`）与**字段/命令编辑器**（`access.fields` /
`access.commands`）。改前状态是界面 [device-field-matrix.mjs](../public/shared/device-field-matrix.mjs)
的 `CONNECTION_FIELDS` 自己手写了 `maxlength: 60/100/200`、`secret: true`、`BAUD_OPTIONS`、
`PRESENCE_OPTIONS`，与 [schema.js](../lib/devices/custom/schema.js) 的真实归一化行为**没有任何一条对得上**。

**这里与 B1 有一处必须写明的差异**（也是原实现为什么危险）：

| 归一化函数 | 文本超长 | 数值越界 | 枚举越界 |
|---|---|---|---|
| `normalizeConfig`（`model.js`，B1） | **拒绝** `invalid-config-<key>` | 拒绝 | 拒绝 |
| `normalizeConnection`（`custom/schema.js:153`，本节） | **静默截断** `.slice(0, n)` | 拒绝 `invalid-access-field` | 仅 `CONNECTION_ENUMS_STRICT` 拒绝 |

连接项文本超长是截断而非报错，所以界面写小了用户「填不满还以为是默认值」，写大了用户
「以为存进去了、尾部实际被吃掉」—— 两侧唯一的对法是由服务端下发**真实裁剪长度**
（[schema.js:111](../lib/devices/custom/schema.js) `connectionTextLimit()`，默认 300 / `host` 200 / `url` 500，
见 `:76` `CONNECTION_TEXT_LIMITS`）。

**服务端真值源**（[lib/devices/custom/schema.js](../lib/devices/custom/schema.js)）：

| 常量 / 函数 | 行号 | 含义 |
|---|---|---|
| `CONNECTION_TEXT_LIMITS` | :76 | `{default:300, host:200, url:500}` |
| `CONNECTION_TEXT_KEYS` | :77 | 18 个按文本裁剪的键（含 `presence` / `method`） |
| `CONNECTION_NUMERIC_LIMITS` | :80 | 15 个数值项的闭区间（`port` 1–65535、`unit_id` 1–247、`qos` 0–2、`baud` 300–921600 …） |
| `CONNECTION_ENUMS` | :86 | 候选值来源 |
| `CONNECTION_ENUMS_STRICT` | :93 | **后端真会拒收**的枚举：`parity/encoding/terminator/byte_order/word_order` |
| `CONNECTION_SELECT_RANGES` | :98 | `data_bits`/`stop_bits`：界面上是下拉，后端却只按闭区间校验 → 候选值由区间现场枚举，不再另写 `[5,6,7,8]` |
| `ACCESS_SECRET_KEYS` | :103 | 7 项秘钥名单，`access.js:80` 的 `SECRET_KEYS` 直接引用它 |
| `connectionFieldContract()` | :242 | 40 键的连接项契约（`maxlength`/`min`/`max`/`options`/`options_enforced`/`secret`/`boolean`）；界面矩阵声明 39 键，**全部被覆盖**，契约多出的 1 键是 `read_timeout_ms`（后端有闭区间、界面已不产出该控件，故为真值源的合法超集） |
| `fieldContract()` | :277 | 字段编辑器契约（`id` 32 + `FIELD_ID` 正则、`label` 60、`data_types`、`command_modes`、`max_fields` 等） |
| `FIELD_LIMITS` | :309 | `normalizeField` 与 `fieldContract()` 共用同一份，杜绝「契约一套、切片另一套」 |

**下发点**：[service.js:633/635](../lib/devices/service.js) 在 `snapshot.access` 增出
`connection_fields` 与 `field_contract`（常量在 `:53/:54` 求值一次）。

**界面侧**：
- [device-field-matrix.mjs:258](../public/shared/device-field-matrix.mjs) `CONNECTION_FIELDS` **删光了所有上限数字**，
  只留键名 / 控件形态 / 按协议显隐 / i18n 标签；`customConnectionFields(protocol, via, limits)`（`:367`）
  把服务端契约合并进描述符（`:390` 透传 `options_enforced`）。
- [devices-page.mjs:1915](../public/js/pages/devices-page.mjs) `connectionLimits()` / `:1921` `fieldContract()`
  读快照，调用点 `:2158`、`:2174`、`:2346-2348` 一律三参；字段/命令行的 `maxlength` 由契约拼出
  （`:2014` `field_id`、`:2050` `command_id`、`:2051` `command_label`），写死的 `maxlength="32"/"60"` 已删。
  **无兜底数字** —— 契约缺失就是不产出该属性，而不是退回一个界面自持的数。

**两项口径差异（如实登记，不得写成「已对齐」）**：
1. `presence` 的候选值下发时标 `options_enforced: false` —— 后端对 `presence` 只裁文本、
   **不校验取值**（`normalizeConnection` 里没有它的 `enumField`）。
2. poll `method`（HTTP 的 `GET/POST/PUT/PATCH`）后端**既不裁长度也不校验枚举**（只作为 `CONNECTION_TEXT_KEYS`
   的一员被裁到 300），因此候选值仍留在界面矩阵里（`matrix:255` 注释登记），契约**不给** `options_enforced`。

**config 只写不回显的口径**（顺带收口，B1 的读写列）：`WRITE_ONLY_CONFIG_KEYS = ['password','relay_token']`
（[model.js:121](../lib/devices/model.js)）成为三处判定的唯一来源 —— 投影删除（`:595`）、派生
`has_relay_token`（`:631`）/ `has_password`（`:636`）、以及字段表每格的 `rw`
（[field-tables.js:755](../lib/devices/field-tables.js) `rwOf()`：`wo` / `ro`(`input:'none'`) / `rw`），
并在 `selfCheck()`（`:817-824`）锁住「`wo` 必须是口令控件且 `submit:'password'`、口令控件必须在名单里」。
实测 `wo` 格共 **7 个**（`node -e` 打印 `fieldTableContract()`，2026-12-17 复核）：
静态 2 个 —— `camera.password`（[field-tables.js:314-318](../lib/devices/field-tables.js)）、
`tower.relay_token`（`:412-416`）；型号表派生 5 个 —— `amp.password`、`switch.password`、
`switch.relay_token`、`matrix.password`、`matrix.relay_token`（`vendorRow()` 在
`:97` 按 `field.type === 'password'` 打上 `submit:'password'`）。
T17 第 59 条只断言 `wo.length >= 2`（测试 `:1408`），故"恰 2 个"是旧文的口径错误，此处按实测更正。

**本节明确不做的两件事（附取证裁定，零消费者的控件不许造）**：
- 自定义**字段定义**的 `unit` 与 `stale_ms`：全仓**零消费者**。读数链路
  [custom/index.js:480](../lib/devices/custom/index.js) `fresh[field.id] = result.value` 是扁平标量，
  `flow.json:6214` 的 `telemetryDiff` 映射不含 custom 字段，界面既无控件也无 i18n 键
  → 契约里以 `not_editable` 登记（`fieldContract().not_editable`），**不产出编辑控件**。
  `writable` 有真实消费者（落库 [schema.js:336](../lib/devices/custom/schema.js)、字段可写校验 `:367`、
  命令绑定校验 `:420`、运行期抛 `access-field-not-writable` [custom/index.js:153](../lib/devices/custom/index.js)），
  故保留在契约内。
- `config_json` 字段表**不新增 `unit` 列**（同上，读数不带单位）。

**已确认但本轮未修的缺陷（转 D1 / §12.1）**：
- `collectFieldRow()`（[devices-page.mjs:2231](../public/js/pages/devices-page.mjs)，D1 删码后行号由 2255 位移）重建字段对象时静默丢弃
  `unit/stale_ms/enum/expr/offset`；预设设备的字段由
  [lib/devices/custom/presets/index.js:62](../lib/devices/custom/presets/index.js) 仅在 `fields` 为空时回填，
  因此**预设设备一旦被编辑保存，这些键就永久丢失**。因零消费者而无功能影响，但属真缺陷。
- 波特率原有三份清单，**界面那份已随 D1 删除**（§1.4）：`devices-page.mjs` 的 `SERIAL_BAUD`（11 档、无 300）
  与 serial 手写分支一并清掉，baud 候选现由字段表
  [field-tables.js:223](../lib/devices/field-tables.js)（`options: model.SERIAL_BAUD.map(String)`）下发，界面不再持副本。
  仍存的两份在后端：[model.js:126](../lib/devices/model.js) `SERIAL_BAUD`（11 档，无 300）与
  [schema.js:27](../lib/devices/custom/schema.js) `BAUD_RATES`（12 档，含 300）—— 差异就是 300，
  属连接项侧遗留，登记为 §1.4 缺口 **G2**。

### 1.4 config 区改为按字段表渲染（D1，2026-12-17 落地）

§1.2 交付时字段表只当**取值域来源**用：页面仍自己手写每一格（`configFieldsHtml` 里九段
`if (value.type === …)` 的 HTML 字面量 + `cfgLimit()` + `SERIAL_BAUD` + `CAMERA_PROTOCOLS` + `ampFieldHtml`）。
只要界面还留着第二段 markup，表与界面就还会漂 —— 这正是 T15 只能用"源码里搜得到 `name="cfg_x"`"
来断言的原因，而那种断言在表改字段时会**假绿**。D1 把"一格怎么变成 HTML"收成一个纯函数，
页面不再手写 config 格，门禁改为对**真实渲染产物**断言（§11.1 T18）。

#### 1.4.1 新模块与 ctx 契约

[public/shared/field-table-render.mjs](../public/shared/field-table-render.mjs)（239 行，零依赖）

| 导出 | 位置 | 职责 |
|---|---|---|
| `renderConfigFields(rows, ctx) → {html, problems}` | `:112` | 按**表序**产格，包成 `<div class="dev-config-fields" id="${ctx.containerId}">prefix…cells…suffix</div>`；一行都不出且无 prefix/suffix 时**整段返回空串**（不留空壳） |
| `renderFieldRow(row, ctx) → {html, problem}` | `:136` | 单格；控件名 `row.control \|\| 'cfg_' + row.key`（与 `field-tables.js:91` 的 `control:null` 模板口径一致）；未知 `input` 不静默产出空 label，而是返回 problem |

硬约束（由 T18 #63 静态扫描锁死，扫描前 `stripComments`）：不碰 DOM（无 `document.` / `querySelector` /
`window.` / `innerHTML` / `addEventListener`）、不带样式（无 `style=` / `<style`）、无顶层以外副作用、
**不自持任何数字型取值域**（`maxlength` / `min` / `max` / `step` 一律读 row，缺属性就不产该属性）。
i18n 也不 import —— 翻译与转义由 ctx 注入，因此 `node --test` 可以直接调用它产 HTML 再断言。

ctx 契约（模块头注释 `:15-33` 是唯一说明处）：

| 字段 | 含义 | 页面实际传值（`renderRows` [devices-page.mjs:1619](../public/js/pages/devices-page.mjs)） |
|---|---|---|
| `t` / `esc` | 翻译 / 转义 | 页面顶部的 `t` 与 `esc`（`ui.mjs`） |
| `values` | `{[row.key]: 回显值}` | 该设备的 `config`（radio 额外注入运行期的 `seat`） |
| `options` | `{[row.optionsFrom]: [{value,label}]}`，另有 `devices` | 席位候选 `seatChoices()` `:1632`；绑定设备候选 `realDevices(value.id)` |
| `widgets` | `{[row.widget]: 已渲染片段}` | 仅 camera：`cameraDiscoverBlock()` `:1644` |
| `activeKeys` | `Set\|null` —— 非 null 时只渲染命中的键 | 原厂四类由型号表 `definition.fields` 给（`vendorRowScope()` `:575`）；其余类型传 null，语义 = 表里 `submit!=='vendor-field'` 的格全出 |
| `requiredKeys` | `Set`，与 `row.required` 取并集 | 型号表 `definition.fields.filter(f=>f.required)` |
| `defaults` | `{[row.key]: 型号表默认值}` | **只用于 `submit:'vendor-field'` 的格回显**（各型号自带的 9007/50334/4533… 端口，`row.display` 是通用默认，用错就预填错端口） |
| `labelOverrides` | `{[row.key]: i18n 键}` | §6 标签域隔离：真值是已解析的 `config.protocol`，rotctld/mqtt 下的 host/port 分别落 `dev.config.rotctldHost`(`i18n.js:7549`) / `dev.config.mqttHost`(`:7567`) 等，其余键回落型号表自己的 `field.label` |
| `manual` | 仅 text/password/url/textarea 加 `class="is-manual"` | 页面**恒传 false**（`:1623`）—— 改造前的 config 格本来也没有该类（git HEAD 里 `is-manual` 只挂在 form 上：`:1969` 的 `form.classList.toggle` 与 `:2481` 的 form class 拼接，外加 `:1581` 一条注释），保留此入参只为将来 |
| `containerId` | 容器 id | 默认 `devConfigFields`；切换器/矩阵沿用旧 id `devSwitchConfigFields`（`:492`） |
| `prefix` / `suffix` | 容器内组合件，原样拼入 | 品牌/型号/协议选择器、只读提示段落、切换器的固定端口与"端口数已重算"告警 |
| `literals` | 非 i18n 的原样提示 | 两处 JSON 格式示例（`antenna_bands` / `key_map`），它们是格式样例而不是文案键，翻它反而造出假 i18n 键 |

#### 1.4.2 12 类逐格怎么接管

唯一入口 `configFieldsHtml(value, ctx)`（[devices-page.mjs:1651](../public/js/pages/devices-page.mjs)），
行来源只有一处：`fieldRows(type)`（`:1608`）= `snapshot.field_tables[type] || []`（下发链
`field-tables.js:762 fieldTableContract()` → `service.js:39` → `service.js:615`）。
渲染出来的 problems 不静默：`reportFieldProblems()`（`:1615`）`console.warn` 打出"表的哪一格界面产不出来"。

| type | 表行数 | 接管路径 | 说明 |
|---|---|---|---|
| radio | 1 | `:1652-1658` | 表里只有 `seat` 一格（`optionsFrom:'seats'`）；身份控件在表外，见 §1.4.3 |
| swr | 2 | `:1663-1665` 通用路径 | `host` 出 text，`port` 是 `input:'none'` → 零产出（与改造前一致） |
| serial | 7 | 通用路径 | baud/data_bits/stop_bits/parity 的候选全部来自表（`field-tables.js:223` 起） |
| camera | 9 | 通用路径 + `ctx.widgets` | `input:'widget'` 行（`control:'data-cam-discover'`）按表序插回发现按钮那一段 |
| antenna | 2 | 通用路径 | `preferred` → checkbox（**不产 hidden**，理由见 §1.4.5）；`camera` → `devices-select`，候选按 `row.pickType==='camera'` 过滤 |
| tower | 7 | 通用路径 | 六格继电器项带 `data-group="conn"`（§12.1 #10），`channels` 为 `input:'none'` |
| bpf / combiner | 0 | 通用路径 | 表空 → `renderConfigFields` 返回空串，容器都不产出 |
| amp | 11 | `ampConfigFields` `:596`，`renderRows` 调用点 `:617` | 见 §1.4.4 |
| rotator | 13 | `rotatorConfigFields` `:363`，调用点 `:386` | 见 §1.4.4 |
| switch | 18 | `switchConfigFields` `:441`，调用点 `:490` | 见 §1.4.4；条件键 `out_count/channels/antenna_bands/key_map` 由 `activeKeys` 追加（`:483-488`） |
| matrix | 19 | 同上（`type` 参数化） | 额外追加 `in_count`（`:484`） |

分组语义没有被这次改动搬走：`data-group` 现在由模块按 `row.group` 产出（`:144`），
页面仍在外面过一次 `pruneFieldGroups()`（`:1589`）—— 它用 `document.createElement` 解析，
所以**必须留在页面**，不能搬进纯函数模块（否则违反 §1.4.1 的硬约束）。
radio 走 `configFields()`（`:1579-1586`）：先按表产 `cfg_seat`，再拼进身份段，整体过一次剪枝。

#### 1.4.3 为什么电台身份控件仍在表外

`cfg_computer` / `cfg_model` / `radio_callsign` / `radio_station` / `radio_nr` 以及候选行、
实时读数提示、「高级」小节，整段搬进 `radioIdentityHtml(value, seatBlock)`
（[devices-page.mjs:1679](../public/js/pages/devices-page.mjs)，markup 与改造前的 radio 分支逐属性一致）。

**理由：字段表登记的是 `config_json` 的键，而这些控件落库到 `access_json.identity`。**
把 radio 其余控件塞进 config 表就是造假登记表：

- [model.js:65-66](../lib/devices/model.js) `CONFIG_ALLOWED.radio = ['seat']` —— radio 的 config 只放行 `seat`，
  余下的键写了也会被 `normalizeConfig` 丢掉；
- `formValues()`（[devices-page.mjs:2956-2966](../public/js/pages/devices-page.mjs)）把
  `cfg_computer→identity.computer`、`cfg_model→identity.radio_name`、`radio_callsign→identity.callsign`、
  `radio_station→identity.station_name`、`radio_nr→identity.radio_nr` 收进 `device.access = {identity}`，
  根本不经过 config 侧；
- 回显方向同理按 `identity.x ?? config.x` 取（`:1683-1685`，§4 的双真值源迁移结果）。

`cfg_seat` 则**确实在表里**（radio 唯一一行），所以它由渲染模块产出，再以 `seatBlock` 参数插回
改造前的 DOM 位置（「高级」小节与候选行之间，`:1701`）。
实时读数候选（`snapshot.access.logger_sources.live`）、`candidateComputers()` / `candidateRadiosFor()`
都是运行期数据，不是 config 键 —— 同样不入表。

#### 1.4.4 原厂四类：型号表选键，字段表给取值域

分工没有因为 D1 改变，只是把"每一格怎么画"从页面搬进模块：

| 谁负责 | 内容 | 出处 |
|---|---|---|
| 型号表（`catalog()`） | 这个型号**有哪些** config 键、键的必填、默认值、标签、协议候选 | `amp-models.js:619`、`rotator-models.js:242`、`switch-models.js:591`；经 `service.js:609/611/613` 下发 |
| 字段表 | 这些键的**控件类型与取值域**（input / min / max / maxlength / group / submit 语义 / rw） | `field-tables.js:87-101 vendorRow()` —— 派生行的 `control` 故意为 `null`，因为控件名是 `cfg_<key>` 模板而非静态登记 |
| 交集判定 | `activeKeys` / `requiredKeys` / `defaults` / `labelOverrides` | 页面 `vendorRowScope()` `:575-600`，一次算好后 `Object.assign` 进 ctx |

因此 `renderRows(type, fieldRows(type), scope)` 只画"型号表认账的键"：
库里存了但当前型号没有的键（换型号后的残留）**不会**被界面临时造出来。
品牌 / 型号 / 协议三个选择器和 hint 段落仍是组合件 —— 它们的候选值来自 `catalog()`，字段表里没有，
只能走 `prefix`（rotator 的协议见 §1.4.6 G1）。
`switch` / `matrix` 的固定端口说明与"端口数已重算"告警走 `suffix`（`:500`）。

#### 1.4.5 删除的界面自持清单（本轮实测全仓零引用）

| 删除项 | 原职责 | 现在的真值 |
|---|---|---|
| `SERIAL_BAUD`（页面常量，11 档） | serial 波特率候选 | `field-tables.js:223` |
| `CAMERA_PROTOCOLS`（页面常量） | 摄像头协议候选 | 表行 `camera.protocol` 的 `options` + `submitDefault` |
| `cfgLimit(type, key)` | 从 `snapshot.field_tables[type]` 里捞 `maxlength` 拼属性（真值 = [model.js:104](../lib/devices/model.js) `CONFIG_TEXT_LIMITS`，经 [field-tables.js:49-51](../lib/devices/field-tables.js) `len()` 入表；与 `snapshot.access.connection_fields` 那份**按字段名扁平**的自定义采集契约无关） | 模块直接读 `row.maxlength`（`:212/:219`） |
| `ampFieldHtml()` | 手画型号表派生格 | `vendorRowScope()` + 渲染模块 |
| 九段类型分支 HTML 字面量 | 每个类型手写 config 区 | `configFieldsHtml()` 单一入口 |

`configLimit()` 这个名字在 §11.1 #49 的旧文里出现过，**磁盘上从来没有这个函数**（真名 `cfgLimit`）；
T18 仍按任务书同时断言两个名字 0 命中，防止将来有人补一个回去。

**checkbox 不产 hidden input**（与 D1 任务书的描述不同，按磁盘现状裁定）：提交侧
`readFlag(form, name)`（[devices-page.mjs:3003-3007](../public/js/pages/devices-page.mjs)）用
`form.querySelector('input[name="…"]')` 取**第一个**同名元素再读 `.checked`，
同名 hidden 会被先命中而恒得 `false`（勾选也读成未勾选）；改造前 `cfg_preferred` 也没有 hidden
（git HEAD 实测），§11.1 #29 / §12.1 #5 的"取消勾选显式落 `false`"是靠**元素存在性**
（`preferred !== null` → `config.preferred = false`，`:3023-3024`）而非 hidden 实现的。

#### 1.4.6 与改造前 markup 的已知差异 + 遗留缺口

如实登记，不当作"零差异"宣传：

1. **原厂格 DOM 顺序改为表序**。旧代码先手写数量格再拼 `ampFieldHtml`，现在 switch/matrix 的
   `out_count` / `channels` / `antenna_bands` / `key_map` 排在 `host` / `port` **之前**。
   落库与提交路径不受影响（`formConfig` 按 name 取值），但 E3 的目视顺序核对需要重做。
2. **textarea `rows` 统一为 3**（模块 `:233` 写死）。改造前 `cfg_key_map` 是 `rows="2"`（git HEAD 实测），
   现为 3。`rows` 未进字段表 → 登记缺口 **G3**：要按格定制就得先给表加 `rows` 列。
3. **`antenna_bands` 空值格子显示 `{}`**（表里 `submit:'json-object'`，模块 `:229-232`），改造前留空
   （git HEAD 实测 `${esc(JSON.stringify(config.antenna_bands \|\| ''))}`）。提交结果不变：
   旧路径空串走 `trimmed === '' → config.antenna_bands = {}`（[devices-page.mjs:3124](../public/js/pages/devices-page.mjs)），
   新路径 `'{}'` 解析后同为 `{}`。`key_map`（`submit:'json-array'`）仍留空，无变化。
4. **password 格恒不回显**（`value=""` + `autocomplete="off"`，模块 `:209-215`）—— 与 `rw='wo'`
   一致（`publicDevice()` 投影删除明文，[model.js:121](../lib/devices/model.js) `WRITE_ONLY_CONFIG_KEYS = ['password','relay_token']`）。
   静态登记为 `input:'password'` 的只有两格：[field-tables.js:314-318](../lib/devices/field-tables.js)（camera `password`）与
   `:412-416`（**tower** `relay_token`）；amp / switch / matrix 的 `password`、`relay_token` 共 5 格由
   `vendorRow()` 依 `field.type === 'password'` 派生（`field-tables.js:95`），同样走这段产出，
   所以换型号后也不会把口令回填到输入框（合计 7 格 `rw='wo'`，见 §1.3）。
5. **`step="1"` 不再普遍产出**：模块只在表里真登记 `step` 时产该属性（`:205`）。
   实测带 `step` 的 number 格 = radio `seat`、amp/rotator/switch/matrix `port`、switch `status_port`、
   tower `pulse_ms`；改造前的 tower `up_channel`/`down_channel`/`pulse_ms` 与 camera `port`/`fps` 手写
   `step="1"`（git HEAD 实测），现在 `up_channel`/`down_channel`/`fps` 不再带该属性（表未登记）。
   行为等价：`type="number"` 的默认 step 就是 1，浏览器仍拦小数；
   这属于"表没登记就不假装"的正确结果，若后端确有整数约束应补进**表**而非补进界面。
6. **G1（字段表缺口）**：`rotator.protocol` 行登记了 `control:'cfg_rotator_protocol'` + `input:'select'`
   却**没登记候选值** —— 候选来自型号表 `definition.protocols`（`rotator-models.js:191`，经
   `:251` 随 `catalog()` 下发）。渲染模块对"select 无 options 无 optionsFrom"是报 problem，
   所以页面把它留在 `prefix` 里手写，并靠 `activeKeys`（= `definition.fields`，不含 protocol）天然不重复产出。
   补法要么给表加 `optionsFrom:'protocols'` 并由快照下发，要么把该行改成 `input:'none'` + 页面组合件；
   本轮**未动表**（改表要同步 §1.2 覆盖率与自检）。
7. **G2（后端遗留）**：`model.js:126 SERIAL_BAUD`（11 档）与 `schema.js:27 BAUD_RATES`（12 档，含 300）仍不同表。
8. **G4（未做）**：提交侧 `formConfig()`（`:3017`）**仍是 per-type** —— 本轮只改渲染。
   函数顶部注释（`:3009-3016`）已写明"渲染按表、提交按类型"这个不一致是本案故意留下的一半，
   并把它登记为另案。风险面：新增一个 config 键时，表 + 渲染会自动出控件，但 `formConfig` 不会自动收该键。
9. **G5（未做）**：§1.3 的 `collectFieldRow()` 丢弃预设键缺陷未修（本轮无关）。
10. **E2/E3 未跑**：T18 是 E1（node 里用真模块 + 真表产 HTML 再断言）。
    浏览器里 `snapshot.field_tables` 是否真到位、分组剪枝后的可见性、`required` 是否真拦截提交
    （页面有 3 个 `type="submit"` 保存按钮），本轮**未在测试服与浏览器验收**，§13.3 的分母未回填。
11. **文案零劣化实测**：表里用到的 i18n 键共 55 个（`label` / `placeholder` / `noneLabel` / `optionLabels`），
    在 `i18n.js` + `i18n-gap.js` 中 0 缺失；`labelOverrides` 用到的 4 个协议域标签（
    `dev.config.rotctldHost/rotctldPort/mqttHost/mqttPort`）与 2 个口令占位
    （`dev.config.keepPassword` `i18n.js:7607` / `keepToken` `:7616`）同样在位。**本轮未新增任何 i18n 键**。
    唯一曾经的文案风险是 amp 的 `host`：表登记 `dev.config.brokerHost`，型号表 `definition.fields` 登记
    `dev.config.host` —— `vendorRowScope` 对 `definition.fields` 的每个键都写 `labelOverrides`，
    所以原厂格标签仍以型号表那份为准（与改造前 `ampFieldHtml` 完全一致），差异不会表面化。

## 2. 可见性分组语义（修 U1 / U4 的机制）

| group | 显示条件（**不产出 DOM，而非 CSS 隐藏**） |
|---|---|
| `identity` | 恒显示 |
| `physical` | 恒显示（设备自身物理属性，与是否接入无关） |
| `conn` | `method === 'vendor' \|\| method === 'custom'` |
| `report` | `method === 'vendor' \|\| method === 'custom'`（与 `conn` 同进同退，见下） |
| `vendor` | `method === 'vendor'` |
| `custom` | `method === 'custom'` |

> **`mode` 维度已从 `groupVisible` 删除**（§12.1 #10 作废）：接入模式不再是用户可选项，
> `manual ⟺ method='none'` 是同一条规则的两个名字。留着它就有「原厂/自定义 + 手动」这种
> 界面出控件、后端 409 拒收的组合；`report` 也由此从「manual 仍保留」改成按接入方式收口，
> 与 `service.js` 的 `acceptReport` 判定（走 `access.isManual()`）严格一致。
>
> 关键修正：现有实现只有 `.dev-form.is-manual [data-conn]` 一条隐藏规则（devices.css:223），
> 且 `configFields(value)` 在 2226 行**无条件调用**、`access_method` 根本没传进来 → 这就是 U1。
> 新机制：`configFields(value, ctx)` 接收 `{type, method}`，按 `showWhen` 决定是否**产出**该字段；
> `data-conn` / `data-method` 降级为视觉辅助，不再承担门控正确性。

### 2.1 实现裁定（2026-12-16 收口，代码以本节为准）

| 裁定 | 依据 / 落点 |
|---|---|
| **门控靠"不产出 DOM"**：`groupVisible(group, ctx)`（`device-field-matrix.mjs:85`）判真伪，`pruneFieldGroups(html, ctx)`（`devices-page.mjs:1580`）把不成立的 `[data-group]` 控件整块摘除。CSS 不承担正确性。 | E1（门禁 T8 第 2 条断言"标注的分组只允许六个值且确实交给 `pruneFieldGroups` 剔除"）+ E3（rot-1 切「不接入」后品牌/型号/协议节点数实测 **0**，非 `display:none`） |
| **`data-conn` 只允许贴在接入参数上**，身份类（`cfg_computer` / `cfg_model` / `radio_source` / `cfg_seat` / `notes`）与目录类（`cfg_*_brand` / `cfg_*_model`）**一律不标**。理由：`vendor` 组的显示条件是 `method === 'vendor'`（只看接入方式），与 `mode` 无关；若把品牌/型号标成 `data-conn`，切「手动」时会被连带收起，与本表 §2/§6 矛盾。 | 现存 `data-conn` 共 **8 处**（`devices-page.mjs` 383/384/487/576/583/589/616/2174），全部落在 `data-group="vendor"` 的接入参数或自定义协议区；身份/目录控件 **0 处** |
| **CSS 仅作视觉收起**：`devices.css:225` `.dev-form.is-manual [data-conn]`（手动时收起接入参数，值仍在 DOM，切回自动即恢复）、`devices.css:227` `.dev-form.is-noaccess .dev-custom-block`。 | 已 grep 确认 `devices.css` 内 `[data-method]` 规则**已删除**（见下行） |
| **「自动/手动」下拉已整体删除（A1/A4，2026-12-16 追加裁定，取代本表原第 4~6 行）**：v0.4.11 那个控件的名字就叫「接入方式」，给的是「自动 / 手动（人工操作，系统不接入）」，其中**手动 == 今天的「不接入」**（i18n `accessManual` 原文），两者不是正交的两维，是同一件事的两套控件。现在只留一个三选（控制件 `不接入/原厂/自定义`，电台 `N1MM/HRD/DXLog/TR4W`），`access_mode` 退化为服务端派生列：control 域内 `none→manual`、其余 `→auto`，非 control 域恒 `auto`。落点：`model.js:normalizeDevice`（一律忽略请求体的 `access_mode`）、`access.isManual()`（下游唯一判定）、`device-field-matrix.mjs:groupVisible`（不再有 `mode` 维度）。 | E1（门禁 T8/T13 断言 `groupVisible` 传入自相矛盾的 `mode` 不改变任何一格、界面不再构造 `ctx.mode`）+ E3（`rotator × none` 文档内 `select[name=access_mode]` 计数 **0**，且整张表单不含「接入模式」字样） |
| **存量 `access_mode='manual'` 的读出口径统一是「不接入」**：`devices-sql.js:toDevice` 把写着 vendor/custom 的 manual 行读成 `access_method='none'`；`access.inferLegacy` 对 `access_method=''` 的 manual 控制行短路成 `none`（先于协议痕迹判定，否则一次改名保存就把人工登记的设备接回轮询）；`config_json` 一律不动，切回原厂时参数还在。不需要一次性写库迁移。 | E1（`tests/device-access.test.js`「存量手动行读出即不接入」逐档断言 `''/vendor/custom/none` 四种存量写法） |
| **`data-conn` 只允许贴在接入参数上**，身份类（`cfg_computer` / `cfg_model` / `radio_source` / `cfg_seat` / `notes`）与目录类（`cfg_*_brand` / `cfg_*_model`）**一律不标**。理由：`vendor` 组的显示条件是 `method === 'vendor'`（只看接入方式）；若把品牌/型号标成 `data-conn`，切「不接入」时会被连带收起，与本表 §2/§6 矛盾。 | 现存 `data-conn` 全部落在 `data-group="vendor"` 的接入参数或自定义协议区；身份/目录控件 **0 处** |
| **CSS 仅作视觉收起**：`devices.css` `.dev-form.is-manual [data-conn]`、`.dev-form.is-noaccess .dev-custom-block`。`is-manual` 类现在由 `controlHtml` 按 `deriveAccessMode(access_method)`（未回填的行退回 `access_mode`）打上，只影响观感。 | 已 grep 确认 `devices.css` 内 `[data-method]` 规则**已删除** |
| **`conn` 组与 `vendor` 组内带 `data-conn` 的接入参数，在「手动」下行为不同且均有意为之**：标 `data-group="conn"` 的（tower 继电器 6 项、`travel_timeout_sec`）**不产出 DOM**；标 `data-group="vendor"` + `data-conn` 的（rotator/amp/switch 的 `cfg_host` / `cfg_port` / `cfg_link_access` / `cfg_serial_port`）**保留在 DOM，仅由 CSS 视觉收起**，切回自动即恢复、无需重填。提交侧对前者一律 `readInput(...) !== null` 才写键（`:3125-3142`、`:2969-2973`），故手动态保存不会清掉库值。 | E4（真机往返实测：tower 先 auto 落 5 继电器键 + `travel_timeout_sec=180`，再以手动提交体重存（`config:{}`）→ 键值与 `travel_timeout_sec` 全部保留，`access_mode` 确实变 `manual`；日志 `/root/dx-sim/e4-manual-save.log`）+ E3（`tw-1 × custom × 手动`：6 项 relay 控件 + `travel_timeout_sec` 从 name 列表消失；`rot-1 × vendor × 手动`：4 项接入参数仍在 name 列表、包裹 label `display:none`）+ E0（`:3107-3112` 空值守卫） |

## 3. 类型 × 可用接入方式（修 U2 / 问题 1）

| type | 接入方式取值域（**唯一控件**） | `access_mode`（纯派生列，无控件） | 理由 |
|---|---|---|---|
| `radio` | `n1mm` \| `hrd` \| `dxlog` \| `tr4w`（= 报文来源） | 恒 `auto` | 电台不做 CAT；全 `lib/qsos/**`、`lib/radio/**` 内 `access_mode` **0 消费者**，存量 manual 行读出即投影为 auto |
| `swr` | `none` \| `custom` | `none→manual`，其余 `auto` | **无型号表**，`vendor` 是死选项 |
| `tower` | `none` \| `custom` | `none→manual`，其余 `auto` | 同上（`relay_*` 是自定义继电器板，不是厂商型号表） |
| `amp` | `none` \| `vendor` \| `custom` | `none→manual`，其余 `auto` | 有 `amp_models` |
| `rotator` | `none` \| `vendor` \| `custom` | `none→manual`，其余 `auto` | 有 `rotator_models` |
| `switch` | `none` \| `vendor` \| `custom` | `none→manual`，其余 `auto` | 有 `switch_models` |
| `matrix` | `none` \| `vendor` \| `custom` | `none→manual`，其余 `auto` | 有 `switch_models`（type 参数区分） |
| `serial` | 不产出 | 恒 `auto` | 串口服务器既不被轮询也不被下发（U6） |
| `bpf` | 不产出 | 恒 `auto` | 属 `NO_ACCESS_TYPES` 却出现在 `ACCESS_MODE_TYPES` → 选项无对象 |
| `antenna` / `combiner` / `divider` | 不产出 | 不产出 | 无源结构 |
| `camera` | 不产出 | 不产出 | 纯输入设备（符合既有决议） |

**契约落地（两处必须同源）**

- 服务端 `lib/devices/access.js` 新增并导出：
  ```js
  const VENDOR_CATALOG_TYPES = ['amp', 'rotator', 'switch', 'matrix'];
  function methodOptions(type) { /* 返回上表第 2 列 */ }
  ```
  `normalizeAccess` 对不在取值域内的 `access_method` 报 `invalid-access-method`（swr/tower 提交 `vendor` 一律拒绝）。
- 快照 `snapshot.access` 增加 **`method_options: {radio:[...], swr:[...], ...}`**；
  前端 [accessMethodsFor](../public/js/pages/devices-page.mjs) 改为**只读 `method_options`**，
  不再用全局 `CONTROL_METHODS`；`snapshot.access.vendor`（现已下发但前端从不读）继续作为型号表来源。
- **存量兼容（实现口径已修正 —— 降级发生在**保存时**，不是读取时）**：
  库中已存在 `access_method='vendor'` 的 swr/tower 行，处理分两层，界面提示"该类型无原厂型号表，已按自定义设备处理"；
  不得让旧库打开即报错。
  | 层 | 行为 | 落点 |
  |---|---|---|
  | 服务端（写入路径） | `normalizeAccess` 遇到 `vendor ∉ methodOptions(type)` 且 `type ∈ CUSTOM_TYPES` 时改写为 `custom`，并在 `access_json.degraded = 'vendor-catalog-missing'` 打标；**其余**越界值仍按 `invalid-access-method` 拒绝。重新提交合法值时该标记被 `delete`（不粘在记录上、前端不可伪造）。 | [access.js:469-484](../lib/devices/access.js)、`:525-528` |
  | 前端（渲染路径） | `resolveMethod(type, stored)` 把越界原值**回落**为取值域内默认（swr/tower → `custom`）用于渲染，`accessMethodStale(value)`（`devices-page.mjs:1871`）另判"库里那份是否越界"，命中即渲染 `dev.access.noVendorCatalog` 警告行（`2441-2442`）—— 界面必须说明这是回落显示而非用户所选。 | `device-field-matrix.mjs:69` / `devices-page.mjs:1871-1876` |
  > 原稿写的「读取时降级 + 快照 `access_degraded: true`」**未实现**，快照里没有该键；以本表为准。
  > E1 依据：门禁 T1「越界取值回落默认而不是原样透出」；E2 依据：真机快照 `method_options.swr = [none, custom]`。

### 3.1 契约实测值（E2，2026-12-16 测试服 `103.82.54.63`，`GET /api/devices`）

> **口径更正（2026-12-17 部署复核时发现）**：本节原标题写的是 `GET /api/devices/snapshot`，
> 该路由在服务器上实测**不存在（404）**；快照是 `GET /api/devices` 的响应体，下表数值本身是
> 从该响应取到的，结论不受影响，只是端点名写错了。同类错误还有一处：`table_driven` 在
> `field_tables` 里面，不在 snapshot 顶层（§1.2 已同步更正）。

| 快照键 | 实测值 | 一致性 |
|---|---|---|
| `access.method_options` | `radio:[n1mm,hrd,dxlog,tr4w]`；`swr:[none,custom]`；`tower:[none,custom]`；`amp/rotator/switch/matrix:[none,vendor,custom]` | 与本表 §3 第 2 列逐格一致（E2） |
| `access.access_mode_types` | `[swr, amp, rotator, tower, switch, matrix]` | `radio` / `serial` / `bpf` 已移除，符合 §3 + U6（E2） |
| `access.vendor_catalog_types` | `[amp, rotator, switch, matrix]` | 三项契约由 `service.js:606 / 608 / 610` 下发；`snapshot.access.vendor.entries` 仅 5 条 rotator，**不能当型号表用**，型号表取 `*-models.js` 的 `catalog().brands[].models[]`（E2）。<br>**C1 更正（2026-12-16）**：那 5 条里有 2 条编号是凭印象造的（见 §6.1），已按真机实测重建，`entries` 现为 **12 条**且每条都有 `rotctl -l` 出处；同时修掉 `hamlibOf()` 返回键名 `model` 覆盖本平台型号 id 的缺陷（现在 `model`=本平台 id、`hamlib_model`=Hamlib 编号）。型号表本身仍不作结构改动。 |
| 存量 `serial` / `camera` 行的 `access_method` | `''`（空） | 无接入方式选择器，符合 §8（E2） |
| `access.connection_fields` / `access.field_contract` | **未在测试服实测** | B2 新增（`service.js:633 / 635` 下发），仅 E1 门禁已验（第 8、52–58 条）；`103.82.54.63:5758` 仍是旧版本，**部署后须复跑本表才算 E2**（见 §13.6 / E2 待办） |

## 4. 电台 radio（修问题 1 / 问题 2 / 问题 3）

| field | label | store | consumer | group | showWhen | req |
|---|---|---|---|---|---|---|
| `name` | `dev.form.name` | `col` | `devices-sql` 全链路 | identity | 恒 | ✔ |
| `radio_source` | `dev.form.loggerSource` | `access`（`access_method`） | [access.js:118 区域](../lib/devices/access.js)、`ownership.js` | identity | 恒 | ✔ |
| `cfg_computer` | `dev.form.computer` | **`access`（`identity.computer`）** | `ownership.js:122-154/467-492` | identity | 恒 | — |
| `cfg_model` | `dev.form.model` | **`access`（`identity.radio_name`）** | 同上 | identity | 恒 | — |
| `radio_callsign` | `dev.form.callsign` | `access.identity.callsign` | `access.js:118`→`qsos/ingest.js:138/147` | identity | **仅当该字段为空于 RadioInfo 时作为覆盖**；界面折叠在「高级 · 身份覆盖」 | — |
| `radio_station` | `dev.form.stationName` | `access.identity.station_name` | `access.js:119`→`history-sql.js:708-711` | identity | 同上 | — |
| `radio_nr` | `dev.form.radioNr` | `access.identity.radio_nr` | `access.js:120`→`n1mm-sql.js:57-58`、`ownership.js` | identity | **仅 `radio_source === 'n1mm'`** | — |
| `cfg_seat` | `dev.seat.assign` | `config.seat` | `model.js:58` 白名单 + `:263-270` 校验 + 席位归属 | identity | 恒（本次不改，遵守既有决议） | — |
| `notes` | `dev.form.notes` | **`col` `devices.notes`** | **新增消费者**：节点卡片 `title` + 详情面板行 | identity | 恒 | — |

**双真值源消除**：`config.computer` / `config.model` **不再由表单写入**；
`CONFIG_ALLOWED.radio` 收敛为 `['seat']`（`computer`/`model` 保留在**只读兼容读取**路径：
`identity = access_json.identity ?? config_json`）。这样 `publicDevice` 输出单一身份。

**问题 1 的最终语义**：电台不再有 auto/manual。存量 `access_mode='manual'` 的电台行：
- 读取保留（不迁移，避免动数据）；
- 徽标不再强制"手动/离线"——改为按实收报文正常显示在线（因为报文本来就在收），
  原强制逻辑在 [service.js:261](../lib/devices/service.js) 处对 `type==='radio'` 关闭。

**待你确认的一处**：上面按报告推荐的**方案 A（移除选项）**写。若选 B（让 manual 真正切断该电台报文接入），
需改 `lib/qsos/ingest.js` 与 `ownership.js` 在归属前跳过 `access_mode='manual'` 的电台，并把徽标语义改为"已停用"。

## 5. 驻波表 swr

| field | label | store | consumer | group | showWhen | req |
|---|---|---|---|---|---|---|
| `name` | `dev.form.name` | `col` | 全链路 | identity | 恒 | ✔ |
| `cfg_host` | **`dev.config.reportHost`**（已有键，值"上报地址（IP/主机）"） | `config.host` | **待核并补齐**：入站上报来源过滤 | report | `method !== 'none'` | — |
| `cfg_port` | —（**本轮从界面删除**） | `config.port`（白名单保留兼容读取） | 无 swr 消费者，见下方结论 | — | — | — |
| `custom_*` | 见 §7 | `access` | `custom/*` 内核 | custom | `method === 'custom'` | 按协议 |
| `notes` | `dev.form.notes` | `col` | §4 新增消费者 | identity | 恒 | — |

> **`cfg_port` 现在显示"rotctld 端口"的成因**：[i18n.js:7556](../public/js/i18n.js) 把通用键
> `dev.config.port` 唯一值定义为 `'rotctld 端口'`，被 swr(1568) 与自定义协议区(1976) 共用 → 修 U3。
>
> **消费者已查实（2026-12-16，SOP R4 复核）**
> - `cfg_host` → **有真实消费者**：[service.js:149 `hasAddress()`](../lib/devices/service.js) 读
>   `config.host`（`:151`），被 [service.js:326-327](../lib/devices/service.js) 用于 swr 状态判定
>   （未填 → `no-source`，已填 → `awaiting`）。**保留字段**，标签改 `dev.config.reportHost`。
> - `cfg_port` → **无 swr 消费者**：上报是入站（`action:'report'` 按 `device_id` 定位，
>   [service.js:959-995](../lib/devices/service.js)、`validateReport` 653-683 均不读端口）；
>   全 `lib` 下 `config.port` 的读取点只有 amp-link/rotator-link/switch-link/custom-tcp/serial
>   （`control.js:173` 属通用 `resolveFor`，swr 无任何拨出链路）。
>   → 按 SOP 3.7 **从界面删除该控件**；`CONFIG_ALLOWED.swr` 仍保留 `port` 以兼容存量数据不报错。

## 6. 功放 / 旋转器 / 切换器 / 矩阵（vendor 侧，修 U1 / U3 / U4）

共同规则：**`vendor` 组字段只在 `method === 'vendor'` 时产出；`custom` 组只在 `method === 'custom'` 时产出；
两者永不同屏。** 提交时按 method 裁剪 payload（另一分支的键不提交、不覆盖已存值）。

| type | vendor 组字段 | 标签修正 |
|---|---|---|
| `amp` | `brand` `model` `protocol` `host` `port` `device_id` `topic_prefix` `username` `password` `hamlib_model` `hamlib_backend` | `dev.config.ampModel` 保留；host/port 按 protocol 出 `dev.config.rotctldHost`/`rotctldPort` 或 `dev.config.mqttHost`/`mqttPort` |
| `rotator` | `brand` `model` `protocol` `host` `port` `link_access` `serial_port` `baud` `data_bits` `stop_bits` `parity` `hamlib_model` `hamlib_backend` | **`dev.config.host` → `dev.config.rotctldHost`**（现被重复键覆盖成"地址"，丢了专名）；port 同理 |
| `switch`/`matrix` | `brand` `model` `protocol` `host` `port` `status_port` `switch_id` `radio` `antenna_bands` `key_map` `topic_prefix` `username` `password` `relay_url` `relay_token` `channels` `pulse_ms` `in_count` `out_count` | 按 protocol 分组：mqtt → broker/port(1883)/topic_prefix/凭据；tcp/udp → host/port/status_port/switch_id；relay → relay_url/relay_token/pulse_ms |

**U4 漏标补齐**（现选手动/不接入仍显示）：`pulse_ms` `channels` `up_channel` `down_channel`
`in_count` `out_count` `limit_switch_type` `key_map` `status_port` `switch_id` `radio` `antenna_bands`
→ 全部归入 `conn` 或 `vendor` 组（`in_count`/`out_count`/`port_count` 属 `physical`，恒显示）。

**标签域隔离规则（新增门禁 T3）**：`rotctld` 字样只允许出现在 `dev.config.rotctld*` 键值与
rotator/amp 的 rotctld 协议上下文中；`gs232` / `ampctld` 同理。测试遍历 `dev.config.*` 全键，
断言"含厂商专名的键必须带该专名后缀"。

### 6.1 Hamlib 型号编号实测（C1，2026-12-16，测试服 `103.82.54.63`）

出处（E1 级：原命令输出，存档于 `tests/fixtures/`，SHA256 见下）：
`apt-get install -y libhamlib-utils`（Ubuntu 的包名是 **`libhamlib-utils`**，不是 `hamlib-utils`）
→ `rotctl -l` / `ampctl -l` / `rotctl -vvvvv -m <编号>`（后端模块名取自实际加载的 `initrotsN_<backend>`）。

| 存档 | 内容 |
|---|---|
| [hamlib-4.3.1-rotctl-list.txt](../tests/fixtures/hamlib-4.3.1-rotctl-list.txt) | `rotctl -l` 原样输出，47 行 = 表头 + **46 个旋转器型号** |
| [hamlib-4.3.1-ampctl-list.txt](../tests/fixtures/hamlib-4.3.1-ampctl-list.txt) | `ampctl -l` 原样输出，**只有 3 条**：`1 Dummy` / `2 NET ampctl` / `201 Elecraft KPA1500` |
| [hamlib-4.3.1-rot-backends.txt](../tests/fixtures/hamlib-4.3.1-rot-backends.txt) | 逐编号实测行：`编号|清单行|后端模块|rotctl -m N get_info` |

SHA256（`Get-FileHash`，改动存档即与本文对不上）：

| 存档 | SHA256 |
|---|---|
| `hamlib-4.3.1-rotctl-list.txt` | `d8f3ca31312bf96c3555575f2c402c1ba7c01ed26b4a87ae85edea3743bc337b` |
| `hamlib-4.3.1-ampctl-list.txt` | `82061992b8acab793ae977b794f1bb1632e1ef7fe5a44c435b1a6c0350fe2fa8` |
| `hamlib-4.3.1-rot-backends.txt` | `f1df994765b9674df29015eb1b6fb057242282397de88d45294bf78ac9c70bba` |

对账结果（`tests/hamlib-model-map.test.js` 六条断言，编号不在清单即红）：

| 本平台型号 | 原登记 | **实测更正** | 依据 |
|---|---|---|---|
| `yaesu/g-800dxa` | 601 / `gs232a` | 601 / `gs232a`（保留） | `601 Yaesu GS-232A Beta` |
| `yaesu/g-1000dxa` | 602 / `gs232a` | 602 / `gs232a`（保留，602 名 "Various GS-232 Generic"） | `602 … Beta [gs232a]` |
| `yaesu/gs-232b` | 603 / **`gs232b`** | 603 / **`gs232a`** | `rotctl -vvvvv -m 603` 加载的是 `initrots4_gs232a`，不存在 gs232b 后端目录 |
| `yaesu/g-2800dxa` | **20002 / `yaesu`** | **606 / `gs232a`** | `rotctl -l` 无 20002；`rotctl -m 20002 get_info` → `Unknown rot num 20002, or initialization error.`。4.3.1 的 Yaesu 旋转器只有 gs232a 一族（601/602/603/605/606/609–612） |
| `yaesu/g-450a` | 无编号 | 606 / `gs232a` | `606 Yaesu/Kenpro GS-232 Stable` |
| `yaesu/g-5500` | **20001 / `yaesu`** | **撤下编号**，`support_level` → `unverified` | 同样 `Unknown rot num 20001`；原生二进制帧无对应后端，宁缺勿错（不给用户产出一条必然失败的 `rotctld -m` 命令） |
| `k3ng/gs232` | 无编号 | 602 / `gs232a` | K3NG 固件即 GS-232 仿制 |
| `greenheron/rt-21` | 无编号 | 405 / `rotorez` | `405 Green Heron RT-21 Stable [rotorez]` |
| `m2/orion-2800` | 无编号 | 1001 / `m2` | `1001 M2 RC2800 Stable [m2]` |
| `prosistel/d` · `/pro` | 无编号 | 1701 · 1703 / `prosistel` | `1701 D azimuth` / `1703 Combi-Track az+el`，均 Stable |
| `alfaspid/ras` | 无编号 | 901 / `spid` | `901 SPID Rot2Prog Stable [spid]`（Rot1Prog=902、MD-01/02=903） |
| `erc/erc-4` | 无编号 | 404 / `rotorez` | `404 DF9GR ERC Alpha [rotorez]` |
| `hygain/ham-iv` · `t2x` | 无编号 | **仍不登记**，`unverified` | 4.3.1 无 HAM IV / T2X 后端；`403` 是 DCU-1，指令集不同，不能张冠李戴 |

**功放侧结论（推翻旧稿）**：原 `vendor.js` 注释写"Expert 1.3K-FA / 1.5K-FA / 2K-FA 可经 ampctld 代理，
编号以本机 `ampctld -l` 为准（离线无法核对）"。本次已在真机核对 ——
**Hamlib 4.3.1 的 `ampctl -l` 全表只有 3 条，不含任何 SPE Expert 型号**，
故 `amp_proxy.models` 改为只留实测存在的 `elecraft/kpa1500 → 201`，
Expert 三型移入新增的 `amp_proxy.no_backend`（界面上要能解释"为什么没有代理提示"），
本平台不再对外声称这三型可经 ampctld 代理。

**顺带修掉的契约缺陷**：`vendor.js:hamlibOf()` 返回的键名原先叫 `model`，
`entries()` 用 `Object.assign` 拼接时把本平台型号 id（`model: 'g-800dxa'`）覆盖成了
`model: 601`，前端拿到的条目对不回型号表。现改为 `hamlib_model` / `hamlib_backend`，
`snapshot.access.vendor.entries` 从 5 条（含 2 条废号）增至 **12 条全部有出处**。

> 型号表（`rotator-models.js` / `amp-models.js` / `switch-models.js`）的**结构、品牌、型号清单原样不动**，
> 本次只补/改 `hamlib_model` `hamlib_backend` `support_level` 三个描述字段。

## 7. 自定义设备：协议 × 连接项（修 U1 后半 / 问题 5 的"HTTP 要用串口吗"）

`showWhen` 中的 `via` = `connection.via`（`serial_server` \| `local`）。
`✔`=必填，`—`=选填，**空=不产出该控件**。

| connection 键 | label | modbus-tcp | modbus-rtu | serial-server | mqtt | http | tcp | udp |
|---|---|---|---|---|---|---|---|---|
| `host` | `dev.config.host` / broker | ✔ | — | — | ✔ | — | ✔ | ✔ |
| `base_url` | `dev.config.baseUrl`（新增） | | | | | ✔ | | |
| `port` | `dev.config.modbusPort`／`mqttPort`／`tcpPort`／`udpPort`（**按协议选键**） | ✔ | — | — | —(默认1883 选填) | | ✔ | ✔ |
| `serial_device_id` | `dev.config.serialDeviceId`（新增） | | ✔ | ✔ | | | | |
| `via` | `dev.config.linkAccess` | | ✔ | ✔ | | | | |
| `serial_port` | `dev.config.serialPort` | | `via=local` ✔ | `via=local` ✔ | | | | |
| `baud` `data_bits` `stop_bits` `parity` | `dev.config.baud` 等 | | ✔ | ✔ | | | | |
| `unit_id` | `dev.config.unitId` | ✔ | ✔ | | | | | |
| `byte_order` `word_order` | `dev.config.byteOrder` `wordOrder` | ✔ | ✔ | | | | | |
| `max_read_registers` | `dev.config.maxReadRegisters` | — | | | | | | |
| `inter_frame_ms` | `dev.config.interFrameMs` | | — | | | | | |
| `encoding` `terminator` | `dev.config.encoding` `terminator` | | — | ✔ | | | ✔ | ✔ |
| `client_id` `topic_prefix` `state_topic` `status_topic` `qos` `retain` `keepalive` `tls` | `dev.config.mqtt*` | | | | ✔(topic_prefix ✔) | | | |
| `auth` `username` `password` `token` `method` `poll_path` `verify_tls` | `dev.config.http*` / 复用 | | | | —(username/password) | ✔ | | |
| `timeout_ms` `retries` | `dev.config.timeoutMs` `retries` | — | — | — | — | — | — | — |
| `reconnect_ms` `expect_reply` `local_port` | `dev.config.tcp*` | | | | | | ✔ | ✔(local_port/reconnect 不适用→不产出) |
| `poll_interval_ms` | `dev.config.pollInterval` | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| `presence` | `dev.config.presence` | — | — | — | ✔ | — | — | — |

**直接回答你的两个质问**

- **HTTP 协议要用串口吗？→ 不用。** 上表 `http` 列的 `serial_port`/`baud`/`data_bits`/`stop_bits`/`parity`/
  `unit_id`/`byte_order` 全部**不产出**，且服务端 `normalizeConnection('http', …)` 收到这些键时**忽略并报错**
  （越界键 → `invalid-access-field`），杜绝"填了没用"。
- **modbus-rtu 要用 IP 地址吗？→ 看 `via`。** `via=local`（本机 COM 直连，遵守既有决议）**不产出 `host`/`port`**；
  `via=serial_server`（串口服务器）才产出 `host`/`port`/`serial_device_id`。`modbus-tcp` 则相反，永不产出串口项。

**渲染层必须修的机理缺陷（协议切换弹回）**

1. 禁止渲染函数回写模块级状态：删除 `customAccessHtml` 内 `currentCustomKind = …`（现 1959 行）的赋值；
2. 协议选择的用户意图存进**草稿态** `customDraftKindOverride`（仅随当前选中设备/草稿生效，切换设备即清空），
   `selectedValue`（现 640-646）在有 override 时优先返回它；
3. `change` 处理只做**局部重绘**（替换 `.dev-custom-block` 内部 HTML），不重建整个 inspector，
   避免清空用户已填的字段表/命令表；
4. 门禁 T4：`customConnectionFields(protocol, via)` 必须是**纯函数**，测试逐个协议断言返回的键集合等于上表列，
   且断言 `http` 不含任何串口键、`modbus-tcp` 不含任何串口键。

### 7.1 实现口径修订（2026-12-16，写代码以本节为准）

上表起草时漏了「stream 协议也有本机 COM 形态」。为避免删掉一个**已能用**的能力（后端
`schema.js:140-146` 对 `via` 不做协议限制、`:165-180` 统一处理 local 必填 `serial_port`），实现按下列修正：

- `via` / `serial_port` / `baud` / `data_bits` / `stop_bits` / `parity` 适用范围 =
  **`modbus-rtu` `serial-server` `tcp` `udp`**；`modbus-tcp` `mqtt` `http` **一律不产出**。
- **`via = local` 时不产出 `host` / `port` / `serial_device_id`**，只产出 `serial_port` + 串口参数；
  非 local 时产出 `host`/`port`（`tcp`/`udp`/`modbus-tcp`/`mqtt` 必填或默认，`modbus-rtu`/`serial-server` 为选填）。
- `serial_port` 及串口参数在非 local 形态下不产出（经串口服务器时串口属于串口服务器本身）。
- `poll_interval_ms` `timeout_ms` `retries` 等虽有后端默认值，标为**选填**；`✔` 只保留给真正缺了就无法工作的项。
- 标记「高级」的选填键（`word_order/max_read_registers/inter_frame_ms/client_id/state_topic/status_topic/qos/retain/keepalive/presence/tls/verify_tls/reconnect_ms/local_port/expect_reply/timeout_ms/retries/encoding/terminator/serial_device_id/data_bits/stop_bits/parity`）
  渲染进 `.dev-custom-adv` 折叠区，主区只留该协议核心项 —— 消除"满屏无关输入框"又不丢能力。
- **唯一真值源**：`public/shared/device-field-matrix.mjs` 的 `CONNECTION_FIELDS` +
  `customConnectionFields(protocol, via)`（纯函数，门禁 T1/T4 直接断言）。

## 8. 串口服务器 serial / 摄像头 camera / 无源件

| type | 决策 |
|---|---|
| `serial` | 移出 `ACCESS_MODE_TYPES`（不再出 auto/manual）；`host` `port` `port_count` `baud` `data_bits` `stop_bits` `parity` **全部归 `physical` 组，恒显示**（U6：波特率与端口数同类，现分组随意） |
| `camera` | 移除品牌 / 型号控件（**U5：全 lib 无消费者**，`config.brand` 消费者只有 amp/rotator/switch）；`model` 标签现复用 `dev.config.ampModel` → 随字段一并删除。（原表误写作 `cfg_brand`/`cfg_model`；amp 的 `cfg_amp_brand` 是型号表入口，属合法控件，见 §12.1 #8） |
| `bpf` | 移出 `ACCESS_MODE_TYPES`（属 `NO_ACCESS_TYPES` 却出接入模式，选项无对象） |
| `antenna` / `combiner` | **已裁定（§12.1 #4）**：波段落 `devices.bands` 独立列（不进 `config_json`，所以 `CONFIG_ALLOWED.combiner` 不含 `bands` 是正确的）；`BAND_TYPES` 上移为共享矩阵导出，界面改为 import，与后端 `model.js:29` 逐格同表（含存量类型 `tuner`/`notch`）。combiner 缺波段由后端拒绝（`combiner-band-required`，`model.js:666-668`） |
| `divider` | **已裁定（§12.1 #2）**：**既不删只读链、也不补入 palette**。`PALETTE_TYPES`（`devices-page.mjs:63`）不含 `divider` → 新建路径封死；`TYPE_BADGE.divider='DV'`（`:64`）、`i18n dev.type.divider`（`i18n.js:7503`/`:8292`）、`NO_METHOD_TYPES`（`mjs:21`）**全部保留**；服务端确有 divider 消费者 —— `rf.js:140` 的 `case 'divider'` 与 `service.js:129` 无源件名单（`model.js` 不做类型白名单，仅 `TYPE_PATTERN:19`，故 divider 存量行天然可过 `normalizeDevice`）→ 存量行仍只读渲染且不产出任何接入控件。原表"按删除死枚举处理"的倾向**已作废**（删了会让库里已有的 divider 行没有徽标和名称，且掩盖了 `rf.js:140` 这个真实消费者） |

## 9. 备注（问题 4）与文案中性化（问题 3）

- **单一备注**：只保留 `devices.notes`（`col`）；删除表单里的 `access_json.notes` 输入项（后端兼容读取，不再写入）。
- **接上消费者**（否则按 SOP 从界面删除）：`devices-page.mjs` 节点卡片 `title` 属性含备注；
  详情面板新增一行"备注"；`records-page`/导出暂不接（避免范围蔓延）。
- **中性化清单**（`public` 下 N1MM 共 162 处 / 16 文件，先改用户可见的）：
  | 键 | 现值 | 改为 |
  |---|---|---|
  | `dev.radio.candidates.empty` | 尚未收到 N1MM UDP 报文 | 尚未收到日志软件报文 |
  | `dev.logger.live` / `dev.logger.waiting` | 含 N1MM | "已收到 {source} 报文" / "等待 {source} 报文" |
  | `op.seat.empty` | 尚未收到 N1MM 报文… | 尚未收到日志软件报文，或尚未绑定席位 |
  | `settings.seat.empty` | 尚未收到可识别的 N1MM 报文。 | 尚未收到可识别的日志软件报文。 |
  | `settings.field.n1mmPorts.label/desc` | N1MM | 日志软件 UDP 端口（N1MM / HRD / DXLog / TR4W 共用） |
  | `settings.field.n1mmToken.label` / `operators.desc` / `adif.desc` / `loggerCoexistMode.desc` | N1MM | 中性表述，必要时括注四家 |
  - **内部键名不改**（`n1mmPorts` 等作为标识符保留），只改 zh/en 值 + 同步 9 个回落语言（`i18n-gap.js` 由 `tools/i18n-gap-gen.mjs` 重新生成，不手改）。
  - 门禁 T5：测试扫描 `public/**` 与 `lib/**` 的**字符串字面量**中出现 `N1MM` 的行，
    必须落在白名单（协议解析层 `lib/qsos/n1mm.js`、`lib/loggers/*`、注释、内部键名）内，否则 fail。

## 10. i18n 重复键清理（U3）

扫描结果：**zh 8 处 / en 8 处**（其余 9 语言无重复，因其为回落生成文件）。逐处裁定：

| 键 | 冲突值 | 裁定 |
|---|---|---|
| `dev.config.host` | `7555 'rotctld 地址'` vs `7565 '地址'` | 保留 **`'地址'`**；rotator/amp 改用新增 `dev.config.rotctldHost='rotctld 地址'` |
| `dev.error.transport-not-configured` | 两份 | 保留**更具体**的一份（含"未配置传输"语义），删除另一处 |
| `dev.error.transport-connect` | 两份 | 同上 |
| `dev.error.transport-timeout` | 两份 | 同上 |
| `dev.error.transport-error` | 两份 | 同上 |
| `dev.error.transport-protocol` | 两份 | 同上 |
| `dev.error.unknown-command` | 两份 | 同上 |
| `dev.error.invalid-action` | 两份 | 同上 |

新增键（zh/en + gap 重生成）。**已落库核验**：以下 14 键在 `public/js/i18n.js` 内各命中 **2 处**
（zh 块 1 + en 块 1），符合 SOP 3.4「zh + en 同批」：

| 键 | 用途 |
|---|---|
| `dev.config.rotctldHost` `dev.config.rotctldPort` | rotator/amp 的 rotctld 专名标签（U3 域隔离） |
| `dev.config.modbusPort` `dev.config.mqttPort` `dev.config.mqttHost` `dev.config.tcpPort` `dev.config.udpPort` | 端口/地址标签**按协议取键**，替代被写死成"rotctld 端口"的通用 `dev.config.port` |
| `dev.config.baseUrl` `dev.config.serialDeviceId` | §7 新增连接项 |
| `dev.config.rotatorModel` `dev.config.switchModel` | 型号标签域内化（原先 rotator/switch 复用 `dev.config.ampModel`，U3 同类串用） |
| `dev.config.reportHost` | swr 上报地址（§5，替代跨族复用的 `dev.config.host`） |
| `dev.form.identityOverride` | 电台「高级 · 身份覆盖」折叠区标题（§4 双真值源收敛后的呈现） |
| `dev.access.noVendorCatalog` | §3 存量越界回落提示 |

**门禁 T2 已落地**：`tests/i18n-dictionary.test.mjs:145` `no duplicate keys inside any source
dictionary block`（逐行正则收集 `'key' :` 后按块查重，不做 AST 解析），另有 `:163` 断言
`I18N_MERGE_DUPLICATES` 为空 —— 即跨语言块合并时也不得出现意外覆盖。

## 11. 整改 → 条款映射（收口时用）

| 事故条目 | 本表章节 | 代码落点 | 门禁 |
|---|---|---|---|
| 问题1 电台手动无作用 | §3 §4 | 移除 radio 的 access_mode 选择器 + `service.js:261` 徽标 | T9 / A1 |
| 问题2 identity 双真值 + `radio_nr` 恒显示 | §4 | `CONFIG_ALLOWED.radio` 收敛；`radio_nr` 仅 n1mm | T1 / T8 / A4 |
| 问题3 N1MM 文案 | §9 | i18n 值 + gap 重生成 | T5 |
| 问题4 备注无消费者/重复 | §9 | 删 access 备注项 + 接卡片/详情消费者 | T6 |
| 问题5 rotctld 端口、协议不裁剪、双选择器 | §5 §7 §10 | 标签拆分 + `customConnectionFields` 纯函数 + 局部重绘 | T2 T3 T4 T7 |
| U1 厂商字段不随接入方式收起 | §2 §6 | `configFields(value, {method, mode})` 产出裁剪 + 提交裁剪 | T8 |
| U2 无型号表出「原厂」 | §3 | `access.method_options` 契约 + 后端越界拒绝 + 存量降级 | T9 T10 |
| U3 重复键/标签串用 | §10 | i18n 清理 | T2 T3 |
| U4 门控漏标 | §6 | 分组改产出裁剪 | T7 |
| U5 camera brand/model | §8 | 删除 | T6 |
| U6 serial 选项无对象 | §8 | 移出 `ACCESS_MODE_TYPES` + physical 组 | T9 |
| U7 divider 死枚举 | §8 | `TYPE_BADGE` 清理 | T1 |

### 11.1 门禁清单与结果（2026-12-17 收口）

测试文件：`tests/device-field-matrix.test.mjs`。**共 63 条用例，63 pass / 0 fail**（E1，Windows 侧单独跑该文件；
上一轮 59 条 + D1 的 T18 四条，见 §1.4）；
另有 `tests/hamlib-model-map.test.js` **6 条用例 / 6 pass**（C1 的 hamlib 编号对账，见 §6.1）。
全量 `npm test` 在 Windows（node v24.22.0）：**959 tests / 959 pass / 0 fail / 0 skipped**
（上一轮 946 = B3/C1 收口后基线 + B1 的 T15 十条 = 946，再 + B2 的 8 条 = 954，D1 的 T18 四条 = 958，
D2 修 `rotate`/`amp_set` 把 `null` 当 0 的洞时新增 1 条 = 959，见 §13.9）；
Linux（node v20.20.2）上一轮为 **907 tests / 907 pass / 0 fail**，本轮尚未在 Linux 侧复跑，
与 Windows 的 3 条计数差额**仍未定位**（见 §13.1 脚注，不得写成两端等价）。

| # | 断言标题（节选） | 门禁 | 覆盖的表章节 |
|---|---|---|---|
| 1 | T1 接入方式取值域：13 类型逐格对齐矩阵 §3 | T1 | §3 |
| 2 | T1 接入模式：只有真的存在接入通道的类型才产出 auto/manual | T1 / T9 | §3 |
| 3 | T1 越界取值回落默认而不是原样透出 | T1 | §3 存量兼容 |
| 4 | T1 默认接入方式与 §3.3 一致 | T1 | §3 |
| 5 | T9 后端 access.methodOptions 与前端共享矩阵同表 | T9 | §3 契约 |
| 6 | T9 model.supportsAccessMode 必须委托同一份取值域 | T9 | §3 / U6 |
| 7 | T9 型号表 / 仅自定义 / 无接入方式三份名单前后端一致 | T9 | §3 §8 |
| 8 | T10 快照 access 下发契约，且与共享矩阵同值（**本轮起含 `connection_fields` / `field_contract` 与 schema 导出逐字相同 + 抽样格**） | T10 | §3 契约 / §1.3 |
| 9 | T10 前端只读快照契约，不再维护第二份类型/协议清单 | T10 | §3 契约 / U2 |
| 10 | T4 硬断言：HTTP 不长串口项、modbus-tcp 不长串口项、modbus-rtu 走本机不长 IP/端口 | T4 | §7 |
| 11 | T4 串口项只在有串口形态的协议上出现，且本机串口与网络互斥 | T4 | §7 / §7.1 |
| 12 | T4 描述符自洽：name 前缀、必填来自 req、端口标签按协议取键、秘钥项标 secret | T4 / T3 | §7 |
| 13 | T4 未知协议回落而不是抛错 | T4 | §7 |
| 14 | T4 连接项前后端闭环：界面能填的，后端 normalizeConnection 一定收得到 | T4 / T7 | §7 |
| 15 | T8 分组可见性真值表（§2）：六组只看接入方式，传入矛盾的 `mode` 不得改变任何一格 | T8 | §2 |
| 16 | T8 界面标注的分组只允许矩阵里的六个值，且确实交给 pruneFieldGroups 剔除 | T8 / T3 | §2 / §2.1 |
| 17 | T8 无消费者的字段不得出现在界面上 | T8 / T6 | §5 §8 §9 |
| 18 | T8 电台不再产出 auto/manual，且身份字段落在 access.identity | T8 | §3 §4 |
| 19 | T13 界面不得再产出「接入模式（自动/手动）」控件，也不得用 CSS 兜隐藏（**A1 回归**） | T13 | §2.1 / §3 |
| 20 | T13 接入方式回原位单控件：控制件三选 + 电台四选，无第二个同义控件（**A2**） | T13 | §3 / §4 |
| 21 | T13 不接入时 conn/report/vendor/custom 四组一律不产出 DOM（**A3**） | T13 / T8 | §2 |
| 22 | T13 重画后接入方式选中态取草稿覆盖而非库里旧值（问题 5.4 的弹回） | T13 | §2.1 |
| 23 | T5 设备页代码（非注释）里不再出现写死的日志软件名 | T5 | §9 |
| 24 | T5 i18n 的 dev.*/settings.* 文案只允许两种 N1MM 出现形态 | T5 | §9 |
| 25 | T5 rotctld 这类厂商协议名不得当作通用标签串用到别的设备族 | T5 / T3 | §6 §10 |
| 26 | T8 共享矩阵是纯数据模块（不碰 DOM、不含样式） | T3 | §7.1 唯一真值源 |
| 27 | T11 divider 已从可新增枚举摘除，但保留只读渲染链 | T11 / T1 | §8 U7 / §12.1 #2 |
| 28 | T11 tower 继电器六项归 conn 而非 custom（conn 按接入方式收口，custom 不看模式） | T11 / T8 | §2.1 / §12.1 #10 |
| 29 | T11 `cfg_preferred` 取消勾选必须显式提交 `false` | T11 / T3 | §12.1 #5 |
| 30 | T11 amp 品牌控件改名 `cfg_amp_brand`，落库键仍是 `config.brand` | T11 | §6 / §12.1 #8 |
| 31 | T11 combiner 波段落 bands 列，前后端 `BAND_TYPES` 同表 | T11 / T9 | §8 / §12.1 #4 |
| 32 | T11 `dev.error.transport-not-configured` 按真实触发点改文案，11 语言齐备 | T11 / T2 | §9 / §12.1 #6 |
| 33 | T11 `tools/i18n-gap-gen.mjs` 已落库且无敏感串 | T11 | §12.1 #7 |
| 34 | T11 i18n 回落链 = 当前语言 → en → 原键（非 zh → en） | T11 | §10 / §12.1 #11 |
| 35 | T14.1 `COL_FIELDS` 每个键都是 `devices` 建表语句里的真实列；分组/消费者/单位/`editor` 齐备，label 必须真存在于 `i18n.js` | T14 | §1.1 |
| 36 | T14.2 `BAND_TYPES` / `OFFSET_TYPES` / `TRAVEL_TYPES` 与后端 `model.js` 逐格同表，界面无第二份副本 | T14 / T9 | §1.1 |
| 37 | T14.3 按类型取列字段：12 类型 × 6 列的期望集合逐格写死 | T14 | §1.1 |
| 38 | T14.4 必填口径 = 后端 `xxx-band-required` 拒绝码集合（不多不少，界面不得拦后端不拦的） | T14 | §1.1 |
| 39 | T14.5 数值边界与 `model.js` 校验常量同值（`MAX_NAME`/`MAX_NOTES`/行程 5–3600/默认 120） | T14 | §1.1 |
| 40 | T14.6 渲染与提交两侧按表裁剪（按位置取证，不再写死 `=== 'antenna'`）；`editor=form` 必须有控件、`editor=canvas` 必须**没有**控件 | T14 / T3 | §1.1 / §2.1 |
| 41 | T12 模块链缓存位逐级递增（index.html → main.mjs → devices-page → 共享矩阵） | T12 | §12.1 #12 |
| 42 | T15 字段表类型集 ⊇ `CONFIG_ALLOWED`（多出的 bpf/combiner 必须白名单为空且表为空），12 类齐全，装载自检零问题 | T15 | §1.2 |
| 43 | T15 键集合双向对账：表里的键白名单真允许；白名单里的键（含型号表派生项）不得漏登记 | T15 | §1.2 |
| 44 | T15 文本长度探后端：`maxlength` 值后端真接受、越界一字真拒（≥12 格，含 URL 类必须带 scheme） | T15 | §1.2 |
| 45 | T15 数值边界探后端：`min`/`max` 通过、`min-1`/`max+1` 被拒（≥10 格） | T15 | §1.2 |
| 46 | T15 下拉取值域 = 后端枚举（`baud` / `parity` / `camera.protocol` 逐格同表，按 `String` 口径） | T15 | §1.2 |
| 47 | T15 消费者出处落在真实文件且行号不越界，锚定到代码的行数 ≥60（§9 教训：出处不许编） | T15 | §1.2 |
| 48 | T15 控件名双向对账：表里登记的 `cfg_*` 界面真产出，界面产出的表里真登记（widget 行按钩子串核） | T15 | §1.2 |
| 49 | T15 界面不再自持 config 文本长度：页面无写死的 `maxlength="数字"`（D1 后 `cfgLimit()` 也已删除，长度只能由渲染模块读表） | T15 | §1.2 |
| 50 | T15 快照 `field_tables` 键集 = 12 类 + `table_driven`，不外泄 `consumers`，长度与后端常量同值 | T15 | §1.2 |
| 51 | T15 原厂型号表的连接项全部并入字段表，`definition.fields` 声明的长度 = `CONFIG_TEXT_LIMITS`，界面无 `\|\| 100` 兜底 | T15 | §1.2 / §6 |
| 52 | T16 界面矩阵声明的每个连接项（39 键）在服务端契约（40 键）里都取得到真实取值域，无漏登记 | T16 | §1.3 / §7 |
| 53 | T16 描述符的 `maxlength`/`min`/`max`/`options`/`options_enforced`/`secret` 逐协议 × 逐通道 = 后端常量 | T16 | §1.3 / §7 |
| 54 | T16 契约数字是后端真实行为（实证）：文本超长 `.slice` 截断、数值越界拒收、strict 枚举拒收、`presence` 不校验、poll `method` 无 `options_enforced` | T16 / T7 | §1.3 差异表 |
| 55 | T16 界面矩阵不得再自持任何 `maxlength`/`min`/`max`/`secret`，`options:` 全局仅 1 处且是 HTTP method | T16 / T3 | §1.3 / §7.1 |
| 56 | T16 页面确实按契约出控件：`customConnectionFields` 三处调用全含 `connectionLimits()`，无 `field.maxlength \|\| 200`，无写死的 `field_id maxlength` | T16 | §1.3 |
| 57 | T17 字段编辑器取值域来自 `field_contract` 且与 `normalizeField` 实证一致（32 字符 id 放行 / 33 拒收、label 截到 60、`data_types`/`command_modes` 同表、`writable_default`） | T17 | §1.3 |
| 58 | T17 秘钥名单一份：`access.SECRET_KEYS` deep-equal `schema.ACCESS_SECRET_KEYS`，契约里标 `secret` 的键 ⊆ 该名单 | T17 | §1.3 |
| 59 | T17 `config_json` 读写口径由投影代码派生：`SELF_CHECK_PROBLEMS` 为空，逐格 `rw` 与 `WRITE_ONLY_CONFIG_KEYS` 同表，`publicDevice()` 实证删除原值并派生 `has_*` | T17 | §1.2 / §1.3 |
| 60 | T18 逐类型渲染 = 表：8 个 `table_driven` 类型 problems 为空、`name="cfg_*"` 集合（含顺序）= 表里该产出的控件、每格带表里的 `data-group`、required 格数一致、bpf/combiner 零控件 | T18 | §1.4 |
| 61 | T18 取值域只在表里：渲染产物的 `maxlength`/`min`/`max` 与表逐格对账，秘钥格（camera `password` / tower `relay_token`）渲染为 `type="password"`、`value=""`、带 placeholder | T18 | §1.4 / §1.2 |
| 62 | T18 页面不再手写 config 格：`SERIAL_BAUD`/`cfgLimit`/`CAMERA_PROTOCOLS` 与五段改造前手写控件字面量 0 命中，`configFieldsHtml` 体内无 `<label`/`<input` 且不含 `cfg_computer`（身份控件不得混进表入口），`radioIdentityHtml(value, seatBlock)` 在位 | T18 | §1.4 / §1.3 |
| 63 | T18 渲染模块纯净：`stripComments` 后无 DOM/样式/事件绑定，`maxlength="`/`min="`/`max="`/`step="` 后不接数字（取值域不得自持），未知 `input` 必须报 problem | T18 | §1.4 |

> **A4 的服务端断言不在本文件**：「提交的 `access_mode` 一律忽略、按接入方式纯派生」这条
> 落在 [tests/devices.test.js](../tests/devices.test.js) 的 `接入模式纯派生：不接入→manual、
> 原厂/自定义→auto，提交的 access_mode 一律忽略`（第 4049 行）；本文件第 19 条只锁前端
> `deriveAccessMode` 是唯一派生算法。本表 63 条覆盖「前端矩阵 / 界面产出 / 前后端同表」这一层。



## 12. 待你拍板 / 待核清单

> **2026-12-16 第二轮收口：本节 8 项（含拆分出的 11 条决定）已全部裁定并落地，裁定表见 §12.1。**
> 下面保留的是**原始记录**（含当时的错误推断），用于追溯；结论一律以 §12.1 为准。
> **注意**：本节的 `devices-page.mjs` / `device-field-matrix.mjs` 行号是**改名与插码前**的快照，
> 本轮改动后已整体位移（如 `cfg_brand`→`cfg_amp_brand` 使 `:610`→`:613`、
> 新增 `readFlag`/`formConfig` 使提交区 `:2999`→`:3020`）；当前实测行号见 §13.6「引用」块。
> **2026-12-17 D1 再位移一次**（删九段手写 markup，页面 4287 → 4267 行，见 §1.4）：
> #8 的 `cfg_amp_brand` 现为渲染 `:619`、监听 `:635`、提交读值 `:3036`、联动 `:4159`
> （rotator `:388/:405/:3062/:4163`、switch `:494/:518/:3088/:4167`）；
> #5 的 `readFlag` 现为 `:3003-3007`、`formConfig` 为 `:3017`。本节正文仍保留原快照，按此换算。

### 12.1 裁定表（本轮落地口径；代码以本节为准）

| # | 原始待拍板项 | 裁定 | 落点 | 证据 |
|---|---|---|---|---|
| 1 | 电台 manual 语义 A / B | **方案 A**：电台移除 auto/manual 选择器，存量 `access_mode='manual'` 读取保留、徽标按实收报文显示在线 | `device-field-matrix.mjs:23`（`ACCESS_MODE_TYPES` 不含 radio）、`model.js:40`（委托）/`:42`（`supportsAccessMode`）/`:603`+`:696`（投影）、`service.js:305`（徽标门控） | E1（T8 第 18 条）+ E3 + E4（存量 manual 电台 `ba8d` 状态 `unbound`，不被强制"手动/离线"） |
| 2 | U7 divider 死枚举 | **不删只读链，只封新建路径**：`PALETTE_TYPES` 已不含 divider（界面拖不出），`TYPE_BADGE.divider='DV'`、`i18n dev.type.divider`（zh+en）、`NO_METHOD_TYPES` 含 divider **全部保留**；服务端 divider 有**真实消费者**（`rf.js:140` 的 `case 'divider'`、`service.js:129` 无源件名单），`model.js` 不做类型白名单（`TYPE_PATTERN:19`），故 divider 存量行可正常 `normalizeDevice` | `devices-page.mjs:63`（PALETTE）/`:64`（TYPE_BADGE）、`device-field-matrix.mjs:21`/`:32-37` | E1（T11 第 1 条：PALETTE 无 divider / TYPE_BADGE 有 / `normalizeDevice({type:'divider'})` ok=true / i18n 命中 2 次）+ E0（divider 在 lib 内 2 处命中） |
| 3 | swr `config.host` / `port` 消费者 | **已闭合**（上一轮）：`host` 有消费者（`service.js:149/151/326`）保留并改用 `dev.config.reportHost` 域内标签；`port` 无消费者，从界面删除 | §5 | E0 + E1（T8 第 17 条） |
| 4 | combiner 波段落库位置 | **落 `devices.bands` 独立列**（与 amp/bpf/antenna 同源，不进 config_json）；把 `BAND_TYPES` 从界面私有常量**上移到共享矩阵**作为唯一真值源，界面改为 import | `device-field-matrix.mjs:32`（新增导出 `BAND_TYPES`）、`devices-page.mjs:47`（import，删除原本地常量）；后端 `model.js:29`/`:664-668`、`devices-sql.js` | E1（T11 第 5 条：前后端 BAND_TYPES 逐格同表 + `combiner` 落 bands + 缺波段报 `combiner-band-required`） |
| 5 | `cfg_preferred` 取消勾选的清库语义 | **显式落 `false`**（不是 `delete`）：新增 `readFlag(form, name)` 查 DOM —— 控件存在即写布尔，控件不存在（不属于当前分组）才不写键。服务端 `model.js:341-343` 已把 `preferred:false` 收敛为 `delete config.preferred`，故落库无脏 `false` | `devices-page.mjs:3001`（`formConfig(data, type, form)`）、`:2994-2999`（`readFlag`）、调用点 `:2974` | E1（T11 第 3 条：源码断言 + 服务端 `preferred:true` 落键 / `preferred:false` 无键） |
| 6 | `dev.error.transport-not-configured` 文案偏窄 | **触发点已核实、不拆分键，只改文案**：真实抛出点 4 处 —— `lib/devices/relay.js:54/56`（无 relay_url）、`lib/devices/rotator-link.js:414/425/437`（取不到链路）、`lib/devices/switch-link.js:796/957`（无地址）。原"未配置设备地址"对 relay_url / 链路两类不准确 → 改「该设备尚未配置接入通道，无法下发命令」，`en` 同步，9 个回落语言由生成器重生成 | `i18n.js:7709` / `:8498`、`i18n-gap.js` 9 条、`tools/i18n-gap-gen.mjs` 的 `STALE` 表 | E0（4 处抛出点 grep 命中）+ E1（T11 第 6 条：zh/en 新串在位、旧串 0 残留、gap 恰好 9 条） |
| 7 | `tools/i18n-gap-gen.mjs` 未入库 | **入库**（SOP 3.4 的依赖）：从 `.tmp/` 落库为 [tools/i18n-gap-gen.mjs](../tools/i18n-gap-gen.mjs)，并补 `dev.error.transport-not-configured` 的 9 语言 `STALE` 条目；文件内无任何主机/口令/密钥串 | `tools/i18n-gap-gen.mjs`（188 行，用法 `node tools/i18n-gap-gen.mjs --check` 干跑 / 无参写入） | E1（T11 第 7 条：目标路径 + `--check` 模式 + 敏感串扫描 0 命中） |
| 8 | 品牌控件命名不对称（`cfg_brand` vs `cfg_rotator_brand`） | **统一为 `cfg_<type>_brand`**：`cfg_brand` → **`cfg_amp_brand`**，改名三处同步（渲染 `:613`、提交 `:3020`、联动监听 `:4147`）+ 品牌→型号联动 `:630`。**落库键仍是 `config.brand`**（`CONFIG_ALLOWED.amp` 未动），故**无数据迁移、无旧键兼容问题** —— 纯界面侧控件名 | `devices-page.mjs:613/630/3020/4147` | E1（T11 第 4 条：`name="cfg_brand"` 0 命中、`cfg_amp_brand` ≥3 处、后端 amp 白名单仍含 `'brand'`） |
| 9 | camera 的 brand/model | **维持删除**（上一轮已执行，无消费者） | §8 U5 | E1（T8 第 17 条） |
| 10 | tower 六项连接参数归 `conn` 还是 `custom` | **保持 `conn`（原推荐 `custom` 已翻案）**。翻案理由：`groupVisible('custom', ctx)` 的判定是 `method === 'custom'`，**完全不看 `mode`**（`device-field-matrix.mjs:98-99`）；把 6 项迁到 `custom` 会让它们在「手动」下重新产出 —— 正是本轮 §2.1 第 7 行已修并经 E3/E4 验过的回归。`conn` 才是唯一能表达"接入参数在手动下收起"的分组 | `devices-page.mjs:1668/1669/1672/1677/1678/1679`（不动）；理由登记在 §2.1 第 7 行 | E1（T11 第 2 条：`groupVisible('custom',{method:'custom',mode:'manual'})===true` 作为前提锁 + 6 项 `data-group="conn"` 逐个断言）+ E3 + E4。**（2026-12-16 追加：`mode` 维度已从 `groupVisible` 整体删除，见 §2.1 第 4 行；本条的结论不变——六项仍归 `conn`，只是收口改由 `method` 独立承担，前提锁 `groupVisible('custom',{method:'custom',mode:'manual'})===true` 已改为「传入矛盾的 mode 不改变结果」。）** |
| 11 | 9 个回落语言的回落目标 | **已核实，且原推荐口径需更正**：实际回落链是 **当前语言 → `en` → 原键**，**不是** `zh → en → 原键`。两条实现路径同口径：`public/js/legacy-i18n.mjs:4-7`（`dictionary(lang)` → `dictionary('en')` → 返回 key）、`public/shared/core/i18n.mjs:16-22`（`fallback` 参数默认 `'en'`）。非中文界面缺键时落**英文**而非中文。`i18n-gap.js` 的作用正是把缺键**在本语言内补齐**，让回落链基本走不到 `en`（生成器报告仍剩 7256 条回落英文） | 文档更正（无代码改动）；`i18n-gap.js` 头部注释 `// Fallback language: en` | E1（T11 第 8 条：两条路径的顺序各自断言 + gap 表内 0 条 zh 串） |
| 12 | 模块链缓存击穿（本轮新发现，非原清单） | `index.html` 的 `js/main.mjs?v=` **只能 bust `main.mjs` 自身**：ES module 的裸导入 `./pages/devices-page.mjs` 是独立缓存键，改了这个文件部署后浏览器仍跑旧的那一份 —— 上一轮的"部署核验"因此存在假通过风险。改为**逐级带版本位**：`main.mjs?v=2.4.6` → `devices-page.mjs?v=2.4.6` → `device-field-matrix.mjs?v=2.4.6`，并同步 `i18n.js?v=2.4.10`、`i18n-gap.js?v=2.4.4` | `index.html:990/991/1000`、`main.mjs:15`、`devices-page.mjs:47` | E1（T12 第 34 条：三处版本位均须 > 2.4.5 + `main.mjs` 不得再有裸导入） |
| 13 | B2：连接项取值域放哪一侧（**2026-12-17 落地**） | **服务端下发、界面按契约出控件，界面侧数字全部删除**。关键判据：`normalizeConnection` 文本超长是**静默截断**而 `normalizeConfig` 是**拒绝**，所以连接项界面必须持后端的**真实裁剪长度**，否则用户看到的与落库的不是同一串。契约只声明后端"真实判定的是什么"，控件形态与按协议显隐仍属界面矩阵 | `custom/schema.js:76-108`（常量）/`:111`（`connectionTextLimit`）/`:242`（`connectionFieldContract`）；下发 `service.js:53/633`；界面 `device-field-matrix.mjs:258/:367/:390` + `devices-page.mjs:1915/:2158/:2174/:2346-2348` | E1（第 52–56 条：39 键全覆盖、逐协议×逐通道对账、后端实证、矩阵静态扫描 0 自持数字、页面三参调用） |
| 14 | B2：`presence` / poll `method` 是否按枚举强校验 | **不假装对齐，契约如实标注差异**：`presence` 下发 `options_enforced:false`（后端只裁文本）；poll `method` 的 `GET/POST/PUT/PATCH` **候选值保留在界面**（后端既不进枚举校验也不单独裁长度），矩阵 `:255` 注释登记该差异。与之对照，`parity/encoding/terminator/byte_order/word_order` 属 `CONNECTION_ENUMS_STRICT`，后端真拒收 → `options_enforced:true` | `custom/schema.js:93`、`:242` 契约内的 `options_enforced` 分支；`device-field-matrix.mjs:255/:390` | E1（第 54 条实证：`presence:'bogus'` 被收下、`parity:'bogus'` 报 `invalid-access-field`、`method` 无 `options_enforced`） |
| 15 | B2：字段的 `unit` / `stale_ms` 要不要做界面控件 | **不做**（零消费者的控件就是新缺陷）。取证：读数链路 `custom/index.js:480` 是扁平标量、`flow.json:6214` 的 `telemetryDiff` 不含 custom 字段、界面既无控件也无 i18n 键 → 契约按 `field_contract.not_editable` 登记，不产出编辑项。`writable` 有消费者，保留 | `custom/schema.js:277`（`fieldContract()` 的 `not_editable`）/`:309`（`FIELD_LIMITS`）；取证出处 `custom/index.js:480`、`schema.js:336/:367/:420` | E1（第 57 条：界面 `name="field_unit"`/`"field_stale"`/`"cmd_stale_ms"` 0 命中） |
| 16 | B2：秘钥名单与只写不回显口径 | **各自收敛成一份**：`access.js:80` 的 `SECRET_KEYS` 改为直接引用 `schema.ACCESS_SECRET_KEYS`（7 项），不再另列 'password'/'token'；`model.js:121` 新增 `WRITE_ONLY_CONFIG_KEYS = ['password','relay_token']` 作为投影删除（`:595`）、`has_relay_token`/`has_password` 派生（`:631/:636`）与字段表 `rw`（`field-tables.js:755` `rwOf()`）三处判定的唯一来源，并由 `selfCheck()`（`:817-824`）锁死「`wo` ⇒ 口令控件」 | 同上 | E1（第 58 条 deep-equal + 第 59 条 `SELF_CHECK_PROBLEMS` 为空、逐格 `rw` 同表、`publicDevice()` 实证；实测 `wo` 格共 7 个（静态 `camera.password` / `tower.relay_token` + 派生 5 个，见 §1.3；旧文"恰 2 个"已按实测更正）） |
| 17 | D1：config 区怎么改成按字段表渲染，radio 身份控件放哪 | **新建纯函数模块 + 页面单一入口**：`public/shared/field-table-render.mjs`（239 行，零依赖、不碰 DOM、不 import i18n，取值域一律读 row）导出 `renderConfigFields`（`:112`）/ `renderFieldRow`（`:136`）；页面 `configFieldsHtml(value, ctx)`（`devices-page.mjs:1651`）成为 12 类唯一出口，行来源只有 `fieldRows(type)`（`:1608`）一处，problems 经 `reportFieldProblems()`（`:1615`）打警告不静默。**radio 身份控件仍留在表外**（新函数 `radioIdentityHtml(value, seatBlock)` `:1679`）—— 字段表登记的是 `config_json` 的键，而 `cfg_computer`/`cfg_model`/`radio_*` 落库到 `access_json.identity`（`model.js:65-66` 的 `CONFIG_ALLOWED.radio=['seat']` 白名单外即丢，写入路径 `devices-page.mjs:2956-2966`），塞进 config 表等于造假登记表；`cfg_seat` 是唯一确实属于 config 的一格，仍由表产出后按原 DOM 位置插回（`:1701`）。**原厂四类维持"型号表选键 + 字段表给取值域"**（`vendorRowScope()` `:575-600`），品牌/型号/协议选择器与提示段落作组合件走 `prefix`。删除界面自持：`SERIAL_BAUD`、`CAMERA_PROTOCOLS`、`cfgLimit()`、`ampFieldHtml`、九段类型分支字面量。**刻意不做**：提交侧 `formConfig()`（`:3017`）仍 per-type（顶部注释 `:3009-3016` 已写明这是本案留下的一半）；`collectFieldRow()` 丢预设键未修；不新增任何 i18n 键（表里 55 个键实测 0 缺失）；checkbox 不产 hidden（`readFlag` 会先命中 hidden，见 §1.4.5） | §1.4（机制）+ 本表 #16（秘钥口径不变） | E1（第 60–63 条：真模块 + 真表在 node 里产 HTML 后逐格对账，含 problems 为空、控件集合与顺序 = 表、`data-group` 一致、required 计数一致、取值域只在表里、页面静态扫描 0 手写 markup、模块无 DOM/无样式/无自持数字）。**E2/E3 未跑**：浏览器里的 `field_tables` 到位、剪枝后可见性、`required` 是否真拦截提交，本轮未验收 |
| 18 | E1：未验收的界面「去 AI 味」改动流（`d8e1cd2` + 后续 `94d70bf`）已随 v0.4.13 进了发布物 | **前向撤销，不改写历史**：`git revert` 两个提交合成一条 **`39dca97`**，GitHub 上已存在的提交与 tag 对象一个都不动。撤销后该流的 22 个正文文件与 `d8e1cd2^` **逐 blob 相同**（`git hash-object` 比对），该流新增的 `public/fonts/**`（5 个 woff2 + OFL 授权）删除，`bigscreen/server.js` 的 `/fonts` 静态路由回退。顺带升 `public/index.html` 四张样式表的缓存位（`style.css 3.0.0→3.0.1`、`op.css 1.5.0→1.5.1`、`stats.css 1.1.0→1.1.1`、`opponents.css 2.5.0→2.5.1`）—— 该流改了这四张表的正文**却没升缓存位**，其提交信息里"缓存位递增"一句与磁盘不符（`index.html` 根本不在它的改动清单内），从 GitHub main 拉过新样式的客户端必须重新取；`devices.css` 未被该流改动，保持 `2.1.0`。**tag 归属已定：新号 `v0.4.14`，不动已发布的 `v0.4.12` / `v0.4.13`**（见 §13.7） | `public/index.html:12/14/16/17`；撤销提交 `39dca97` | E1（`npm test` **958 tests / 958 pass / 0 fail**；blob 逐文件比对）。**E3 未跑**：撤销后的界面外观本轮未在浏览器复核（回退到的正是 v0.4.12 之前一直在线的那套样式，风险低但不等于已验收） |
| 19 | D2：控制链（转子/塔/切换器/矩阵/功放）怎么在没有真机的情况下回归 | **按真实协议写仿真器 + 走真 HTTP API**：新建 `/root/dx-sim/ctl-sim.cjs` 提供 GS-232 TCP(18500)、继电器 HTTP(18501)、KPA500 ASCII TCP(18502)，建 6 台 `d2-*` 设备下发后全删。83 项断言 PASS / 0 FAIL，`device_commands` 留 110 行审计。**明确未覆盖 5 项**（塔的限位状态机、切换器回读、rotctld/route/TX 互锁、GS-232 真实回包容错、功放解析与 MQTT 型），详见 §13.9 | `/root/dx-sim/ctl-sim.cjs`、`d2-regression.cjs`（测试服，不入库）；协议依据 [rotator-link.js:60/91](../lib/devices/rotator-link.js)、[relay.js:9](../lib/devices/relay.js)、[amp-link.js](../lib/devices/amp-link.js) | E4（真机链路的传输层已通：日志逐帧对账）。**E4 不完整**：无真机硬件，仿真器的回包语义是取舍，不得写成"真机验收通过" |
| 20 | D2 回归里发现：`rotate` 的方位与 `amp_set` 的 0/1 字段会把 `null` / `''` / `false` 当 `0` | **修**：方位先按类型口径归一（只接受 number 或非空数字字符串，`clear_alarm` 走布尔）再进区间闸门；`ampDelta` 同样先归一（`AMP_FIELD_CHECKS` 不再收到 `Number(null)` 得来的 0）。行为证据：测试服上 `azimuth:null` 曾返回 202 并真的发出 `M000;` | [commands.js:544-553](../lib/devices/commands.js)（rotate）、`:112-123`（ampDelta） | E1（`tests/devices.test.js` 新增 1 条 rotate 用例 + 原 amp 用例扩 3 个坏值断言；全量 **959 tests / 959 pass / 0 fail**） |



1. **电台 manual 语义**：方案 A（移除，本表采用）还是 B（真切断报文）。
2. ~~**swr `config.host/port` 的真实消费者**~~ → **已闭合**：`host` 有消费者（`service.js:149/326`），保留并改标签；
   `port` 无消费者，从界面删除（见 §5）。
3. **combiner 波段落库**：真机核验（§8）。
4. **9 个回落语言的回落目标**：核实是否统一回落英文（§10 附带问题）。
5. ~~**`cfg_preferred` 取消勾选的清库语义**~~ → **已闭合**（原文指向的 `devices-page.mjs:2987` 现为
   `readInput` 的注释，D1 删码后行号位移）：antenna 分支现用 `readFlag(form,'cfg_preferred')`
   （[devices-page.mjs:3023-3024](../public/js/pages/devices-page.mjs)）**显式写 `false`**，
   服务端 `normalizeConfig`（[model.js:358-360](../lib/devices/model.js)，取消勾选即 `delete config.preferred`，
   config 里不留 `false`）；门禁见 §11.1 第 29 条。渲染侧因此**不需要**为 checkbox 产 hidden（§1.4.5）。
6. **`dev.error.transport-not-configured` 文案偏窄**：该键现只覆盖"未配置传输"一种语义，
   是否拆分待核。
7. **品牌控件命名不对称（本轮 E3 顺带查出，E0 + E3）**：amp 用通用名 `cfg_brand`
   （`devices-page.mjs:610`，提交键 `:2999-3001` `config.brand`），rotator / switch 却用带族前缀的
   `cfg_rotator_brand`（`:377`）/ `cfg_switch_brand`（`:481`）。联动监听同样分三套
   （`:4126` / `:4130` / `:4134`）。全仓 `cfg_amp_brand` **0 命中**。
   E3 中据此误判"控件缺失"，实为命名不一致 → 待拍板：统一为 `cfg_<族>_brand` 还是保留通用名并
   在本表 §6 显式登记差异（**当前行为正确，只是命名与门禁可读性问题**，不构成缺陷）。
8. **tower 连接项分组与 `travel_timeout_sec` 未入矩阵（待按 T3/T6 复核）**：
   tower 的 `cfg_relay_url` / `cfg_relay_token` / `cfg_pulse_ms` / `cfg_up_channel` /
   `cfg_down_channel` / `cfg_limit_switch_type` 全部标 `data-group="conn"`（`devices-page.mjs:1665-1676`），
   而 §3 已裁定 tower 只有 `none | custom`。
   **本项原为 E0 推断、本轮已 E3 实测并翻案**：修复 §2.1 第 3 行（`manual` 取草稿 `mode`）之前，
   `tower×custom×手动` 重绘后这 6 项**照常产出且可见**（探针：`form.className='dev-form'` 无 `is-manual`、
   `cfg_relay_url.closest('[data-group]')='conn'`、`vis=true`）—— 即声明的分组语义在改下拉路径上失效；
   修复后实测 6 项从 name 列表消失（`tw-1`，见 §13.3）。
   待拍板仍在：塔控这 6 项应归 `conn`（手动即不产出，当前实现）还是 `custom`（选了自定义就恒显示）；
   两者在 custom+auto 下产出相同，仅手动态不同。
   **`travel_timeout_sec` 一条已翻案**（原稿写「无 `data-group` 标注 → 恒产出」是错的）：控件本身
   包在无 `data-group` 的 label 里（`:2402-2404`，默认回退 `value.travel_timeout_sec || 120`），
   但**模板层**由 `${groupVisible('conn', ctx) ? travel : ''}`（`:2460`）门控，提交侧
   `if (readInput(data,'travel_timeout_sec') !== null)`（`:2969`）只在控件存在时写键 →
   手动时既不产出也不清库值；E3 实测 `tw-1 × custom × 手动` 后该控件确实从 name 列表消失。
   仍缺的是**登记**：`travel_timeout_sec` 与 `install_offset_deg`（`:2400`，antenna 专属、无分组标注、
   恒产出）未出现在 §4–§8 字段清单里 → T3/T6 消费者核查补登记待做（`install_offset_deg` 提交侧 `:2966`）。
   `travel_timeout_sec` 的**真实消费者**本轮已 grep 落实（更正上一版此处出现的杜撰标识符
   `towerTravelTimeout()` —— 全仓 0 命中，不得再引用）：后端行程等待
   `lib/devices/tower.js:75`、`lib/devices/service.js:362`、`lib/devices/commands.js:36`，
   画面页到位超时 `public/js/pages/op-page.mjs:1231`，草稿默认值 `devices-page.mjs:1219`。
   同理：rotator/amp/switch 的 `cfg_host`/`cfg_port`/`cfg_link_access`/`cfg_serial_port`
   标 `data-group="vendor"` + `data-conn`，手动时**保留 DOM 仅 CSS 收起**（E3：`rot-1 × vendor × 手动`），
   与 tower 的 `conn` 组「不产出」是两套有意为之的行为，见 §2.1 第 3 行。

## 13. 验收记录与完成分母（2026-12-16 收口，SOP R2/R3）

### 13.1 E1 自动化门禁

| 项 | 分母 | 实测 | 等级 |
|---|---|---|---|
| 本表专用门禁 `tests/device-field-matrix.test.mjs` | 34 | **34 pass / 0 fail**（Windows 本地，本轮）；上一轮 25 条 / 测试服单独跑 25 条为**旧基线** | E1 |
| 全量 `node --test`（Windows，仓库根，node v24.22.0） | 919 | **919 pass / 0 fail / 0 skipped**（上一轮基线 910 + T11 八条 + T12 一条） | E1 |
| 全量 `node --test`（Linux，测试服 `/opt/dx-compass`，node **v20.20.2**） | 916 | **916 pass / 0 fail / 0 skipped**（本轮已在 Linux 复跑；专用门禁同机 **34 pass / 0 fail**） | E1 |

> **919 vs 916 的 3 条差额本轮做了定位尝试，仍未逐条归因**，但已排除三类可能：
> ① **不是缺文件** —— 两侧 `tests/` 均为 **68 个**文件，`comm` 比对文件名集合无差集；
> ② **不是平台门控** —— 全 `tests/**` 内 `win32` / `process.platform` / `skip:` / `.skip(` **0 命中**；
> ③ **不是本轮新增用例造成** —— 差额与上一轮 910 vs 907 **同为 3**，即与用例总数无关的稳定偏移。
> 结论：这是 **node v24（spec 报告器）与 node v20（TAP 报告器）对同一套用例的计数口径差异**（例如
> 同名/嵌套用例的归并方式），两侧均 **0 fail**，因此**不作为功能缺口**；
> 但**未逐条列出是哪 3 条**，故计数差额仍登记为未闭合项，不得写成"已定位"。两侧测试文件集完全相同（`tests/` 各 68 个，文件名逐一比对一致）、
> 参与比对的代码 md5 一致，`fail` 均为 0；差异疑为 Node 主次版本（v24 vs v20）对**嵌套子测试计数口径**
> 不同，但**未验证** → 记为待核，不得写成"两端等价"。
> 另注：本地 `.tmp/**` 内实测存在 **73 个**第三方 `*.test.js`（Adobe 扩展缓存），
> 未被计入 —— 依据是 Windows 全量计数（上一轮 910 / 本轮 919）与 `tests/` 68 个文件的用例规模相符，
> 即 `node --test` 未扫描 `.` 开头的目录（**E0 推断，未查官方文档**）。
> `.tmp` 探针与浏览器 profile、以及本轮 i18n 生成中间物属残留项：生成器已落库为
> `tools/i18n-gap-gen.mjs`，`.tmp/i18n-gap-gen.mjs` 副本可删（服务端 `/root/dx-sim` 有 E4 探针权威副本）。

### 13.2 E2 服务端契约（测试服 `103.82.54.63:5758`，`dx-compass.service` restart 后 active）

| 断言 | 结果 |
|---|---|
| 部署 16 文件 md5 与本地一致 | 全部 OK（两轮：stage5 / stage5b） |
| `snapshot.access.method_options` / `access_mode_types` / `vendor_catalog_types` | 逐值命中，见 §3.1 |
| 静态资源 `/`、`/shared/device-field-matrix.mjs`、`/js/pages/devices-page.mjs`、`/css/devices.css` | 全 200；`/` 引用 `css/devices.css?v=2.0.2`；线上 page 已含 `accessSupported && !noAccess`；线上 css 已无 `[data-method]` 规则 |
| 存量设备 14 行 `access_method` 形态（serial/camera 为 `''`） | 符合 §3 §8 |

### 13.3 E3 浏览器实操 —— **分母：类型 × 接入方式 26 格**

`radio×4来源 + swr×2 + tower×2 + amp×3 + rotator×3 + switch×3 + matrix×3 + 6 类"不产出"×1 = 26`

> 全部观测均在 `103.82.54.63:5758` 线上页面完成，**全程未点保存**；
> 网络日志除 `POST /api/monitoring` 心跳外无任何设备写请求 → 本轮 E3 不产生数据副作用。

| 单元格 ID | 设备 | 观测 |
|---|---|---|
| `rotator × none` | GS232(rot-1) | `select[name="access_mode"]` 文档计数 **0**；品牌/型号/协议节点 **0**（真卸载） |
| `rotator × vendor` | GS232(rot-1) | `cfg_rotator_brand` / `cfg_rotator_model` 可见；切回 none→vendor 后 access_mode 控件恢复为 **1** |
| `rotator × vendor × 手动` | GS232(rot-1) | 改「手动」重绘后 `option:checked` 仍为「手动」（不弹回），并出现手动专属提示块 |
| `amp × vendor` | KPA500(pa-1) | 21 个控件，含 `cfg_brand`（值 `elecraft`）+ `cfg_amp_model`（值 `kpa500`）+ `cfg_host` + `cfg_port` |
| `amp × none` | KPA500(pa-1) | `select[name="access_mode"]` 计数 **0**；所有 `cfg_*` 节点为空；`#devConfigFields` 容器**不存在** |
| `amp × custom` | KPA500(pa-1) | 出现 10 个 `custom_conn_*` + `field_*` / `command_*` 区，`cfg_*` **全部消失**；往返切回 vendor 后原厂字段完全复原 |
| `swr × custom` | SWR read(swr-1) | 默认按 `modbus-tcp` 渲染，**无任何串口字段**；切 `http` 后字段集整体更换且下拉不弹回 → 协议切换重绘已修 |
| `switch × custom` | Generic switch(sw-2) | **7 协议逐档实测通过**：各档 `custom_conn_*` 集合与 §7 逐项吻合、无跨协议串味 |
| `matrix × custom` | KDMX(mx-1) | `custom_protocol` 存在、选项 **7** 个、值 `modbus-tcp`；`access_method` 选项精确为 `none,vendor,custom` |
| `tower × custom` | Tower4(tw-1) | `custom_protocol` 存在；`access_method` 选项精确为 `none,custom`（**无 vendor 死选项**，§3 生效） |
| `radio × n1mm` | Rig 1(rig-1) | DOM 内**无接入模式选择器**；接入方式标签为「报文来源」，选项精确为 N1MM/HRD/DXLog/TR4W；可见字段 = 名称/计算机名/电台型号/报文来源/电台序号/身份覆盖(折叠)/所属席位/备注 |
| `camera × 不产出` | Cam(cam-1) | `access_method` 与 `access_mode` DOM 计数**均为 0**；无 `custom_protocol`（存在的是 `cfg_protocol`，两者未混淆） |
| `serial × 不产出` | Serial server(ser-1) | 同上两控件计数均为 0 |
| `bpf × 不产出` | BPF 20(bp-1) | 同上 |
| `antenna × 不产出` | Beam 20(an-1) | 同上 |
| `combiner × 不产出` | Combiner(cb-1) | 同上 |
| `swr × none` | SWR read(swr-1) | `access_mode` 控件计数 **0**；name 列表仅 `name,access_method,notes` |
| `tower × none` | Tower4(tw-1) | 同上，name 列表仅 `name,access_method,notes` |
| `rotator × custom` | GS232(rot-1) | `cfg_rotator_*` **全部消失**，自定义区产出，`custom_protocol` 选项 **7** 个 |
| `switch × vendor` | Generic switch(sw-2) | `cfg_switch_brand` 选项 `["","4o3a","hamation","greenheron","remoteqth","other"]` + `cfg_switch_model/cfg_relay_url/cfg_relay_token/cfg_pulse_ms/cfg_out_count/cfg_channels`；`data-group` 含 `vendor` |
| `matrix × vendor` | KDMX(mx-1) | 与 `switch × vendor` 同构，另含 `cfg_in_count` |
| `switch × none` | sw-2 | `access_mode` 计数 **0**；name 列表仅 `name,access_method,cfg_out_count,notes` |
| `matrix × none` | mx-1 | `access_mode` 计数 **0**；name 列表仅 `name,access_method,cfg_in_count,cfg_out_count,notes` |
| `radio × hrd` / `× dxlog` / `× tr4w`（3 格） | Rig 1(rig-1) | 三档逐一切换后 name 列表**恒为同一 9 项**（`name,cfg_computer,cfg_model,radio_source,radio_nr,radio_callsign,radio_station,cfg_seat,notes`）；`access_mode` / `access_method` 计数均 **0**；className 恒 `dev-form`；表单文本不含「接入模式 / 接入方式 / 手动」 |
| `tower × custom × 手动`（**本轮修复回归**） | Tower4(tw-1) | 修复**前**实测：`form.className='dev-form'`（缺 `is-manual`）、`cfg_relay_url`/`cfg_up_channel` 的 `closest('[data-group]')='conn'` 且 `vis=true` → 门控在「改下拉后重绘」路径失效；修复**后**实测：`dev-form is-manual`，6 项 relay 控件与 `travel_timeout_sec` **一并从 DOM 摘除** |
| 手动态横切 6 型（`swr/amp/rotator/tower/switch/matrix × 手动`） | swr-1 / pa-1 / rot-1 / tw-1 / sw-2 / mx-1 | 改选「手动」重绘后 className **全部**为 `dev-form is-manual`；`vendor` 组的 `cfg_host/cfg_port/cfg_link_access/cfg_serial_port` 按 §2 保留在 DOM、仅包裹 label `display:none`（视觉收起，切回自动即恢复） |

**协议 × 连接项（分母 7）**：**7/7 全部实测**（sw-2 逐档切换）——
`modbus-tcp` `modbus-rtu` `serial-server` `tcp` `udp` `http` `mqtt`。
关键差异点均已命中：`modbus-rtu` / `serial-server` / `tcp` / `udp` 有 `custom_conn_via`
（选项「网络（串口服务器/TCP）」/「本地 COM」）；`modbus-tcp` / `http` **全程无串口项**；
`http` 只有 `custom_conn_url` 无 port；`mqtt` 含 `custom_conn_topic_prefix`。

**`via` 两态（分母 2）**：**已验**。via=本地 COM 时 `host` / `port` / `serial_device_id` 消失、
`serial_port` 出现；7 次协议切换 + 3 次 via 切换后下拉选中值**均不弹回**（草稿态渲染生效）。

**E3 已验 25/26 格**（`radio×4 + swr×2 + tower×2 + amp×3 + rotator×3 + switch×3 + matrix×3 = 22`，
加 `camera/serial/bpf/antenna/combiner` 五格「不产出」）；手动态另计 6 型 + 1 个缺陷回归（上表末两行）。

**E3 未验 1 格 = `divider`，本轮已裁定为「E3 不可达，改由 E1 覆盖」**（§12.1 #2）：
库中**无实例**（画布 14 个节点内无该类型），且 `PALETTE_TYPES`（`devices-page.mjs:63`，12 类）**本来就不含
divider** → 界面上不存在任何路径能新建出 divider 设备，故"divider 的配置表单"这一格在 E3 里**无法点验**，
只能靠 DB 直插行造实例（本轮遵守"不动存量数据"约束，未做）。
该格改由 **E1** 覆盖：门禁 T11 第 1 条断言「PALETTE 无 divider（新建路径已封）+ `TYPE_BADGE.divider`
与 `i18n dev.type.divider`（`i18n.js:7503/8292`）保留（存量只读渲染链不塌）+
`normalizeDevice({type:'divider'})` ok=true」。
> 上一版此处写的「需要先决定是否清枚举」已作废 —— 原推荐「删 `TYPE_BADGE.divider` 死枚举」经核实
> **不成立**（该枚举服务的是存量行的徽标渲染，不是新建入口），详见 §12.1 #2。

### 13.4 E4 真机端到端

**已执行（第三轮补跑，两组共 63 步 / 0 fail）**。模拟器 `sim.cjs` 常驻测试服
（pid 557137，监听 `127.0.0.1:18081` HTTP + `127.0.0.1:15020` Modbus-TCP）。

| 脚本 | 分母 | 结果 | 关键实测 |
|---|---|---|---|
| `/root/dx-sim/e2e.cjs`（日志 `e2e-round3.log`） | **41 步** | **41 PASS / 0 FAIL** | 3 台自定义设备（`e2e-http` / `e2e-mbus` / `e2e-mqtt`）真落库 → `customs` runtime 三条注册 → 轮询回读模拟器真值 → 三条命令下发且模拟器 `last_cmd` 记录到位 → 快照 token 脱敏 + `has_secret=true` → 不带 token 再存密钥仍可用 → `unknown-command` / `invalid-arg` 拒绝 → `none` 设备走自定义命令被 `access-not-custom` 挡住且无 runtime 条目 → 4 台全部删除、无残留 |
| `/root/dx-sim/e4-manual-save.cjs`（日志 `e4-manual-save.log`，本轮新增） | **22 步** | **22 PASS / 0 FAIL** | ① **手动态保存非破坏性**（本轮门控改动的直接后果）：tower `e4-tw` 先以 `auto` 落 `relay_url/pulse_ms/up_channel/down_channel/limit_switch_type` + `travel_timeout_sec=180`，再以**手动模式前端提交体**（`config:{}`、不带 `travel_timeout_sec`）重存 → 服务端**合并而非整体替换** `config_json`，5 键 + `travel_timeout_sec=180` + `access.protocol='http'` 全部保留，同时 `access_mode` 确实落 `manual` → §2.1 末行由 E0+E3 升级为 E4。② **U2 降级**：`swr × vendor` 保存后回落 `custom` 且 `access.degraded='vendor-catalog-missing'`。③ **问题 1 方案 A**：存量 `access_mode='manual'` 电台状态为 `unbound`（`{state:'unbound',online:false}`），不再强制 `manual` 徽标 → 门控在 `service.js:305` 的 `model.supportsAccessMode(device.type)` |

> **分母口径校正**：§10.7 / 旧版本文里写的"34 项"是更早一轮的旧脚本计数，本轮脚本实测 **41 步**，
> 两者不是同一份断言集，不得混用引用。
> **探针中途的一次自纠**：电台徽标那条断言首版读的是 `snapshot.statuses`（该键不存在，快照里是
> `snapshot.status`）→ 断言**空过**（`undefined !== 'manual'` 恒真）。已改为读 `status['e4-rig']`
> 并要求对象存在，才拿到 `unbound` 这个真值。这正是 SOP R4「引用即验证」要防的假 PASS。

**E4 仍未覆盖（不得据此写"设备页整体功能可用"）**：`vendor` 型号表设备的真实协议往返
（rotctld / 功放 / 矩阵厂商实现）、`serial-server` `via` 两态的**硬件串口**往返（模拟器只覆盖
TCP 侧）、camera 取流、以及 `travel_timeout_sec` 在真实塔台上的行程计时。

### 13.5 本轮 E3 顺带查出的脏数据（不影响门控，留档）

- `swr-1` 库里残留 `config.brand = 'dxcommander'`、`config.model = 'swr-bridge'`，而表单已不产出这两个控件
  （swr 无 `vendor`）→ 历史死值，属 §3 存量兼容同族问题；本轮**未做数据迁移**（遵守"不动存量"约束）。

### 13.6 交付自检块（本轮整改回填）

```
范围：用户点名 5 项（电台 3 / 驻波表 1 / 备注 1）；
      同类枚举源：PALETTE_TYPES(12/13 类型)、access.method_options(26 格)、CUSTOM_PROTOCOLS(7)、
                  via(2)、CONFIG_ALLOWED、ACCESS_MODE_TYPES、i18n dev.*/settings.* 全键表、devices.css 门控规则；
      实际核查：静态/单元 12 类型全覆盖（E1 34 断言 + Windows 全量 919 / Linux 全量 916，均 0 fail）；
                服务端契约 26 格全查（E2）；
                浏览器实操 25/26 格 + 协议 7/7 + via 两态 + 手动态 6 型（E3，9 台设备逐格点验，全程未保存）；
                真机端到端 E4 两组共 **63 步全 PASS（0 fail）**：
                  ① 自定义协议内核 `/root/dx-sim/e2e.cjs` **41 步**（http/modbus-tcp/mqtt 三台真落库→
                     轮询回读真值→命令下发落到模拟器 `last_cmd`→token 脱敏且再存不丢密钥→
                     未知命令/缺参拒绝→`none` 门控 `access-not-custom`→清理，
                     日志 `/root/dx-sim/e2e-round3.log`）；
                  ② 手动态保存非破坏性 `/root/dx-sim/e4-manual-save.cjs` **22 步**（见下"关键实测"，
                     日志 `/root/dx-sim/e4-manual-save.log`）。
      关键实测（E4，本轮新增，把 §2.1 最后一条从 E0+E3 升级为 E4）：tower 先以
                `access_mode=auto` 落 `relay_url/pulse_ms/up_channel/down_channel/limit_switch_type`
                与 `travel_timeout_sec=180`，再以**手动模式前端提交体**（`config:{}`、不带
                `travel_timeout_sec`）重存 → 服务端**合并而非整体替换** `config_json`，
                五继电器键与 `travel_timeout_sec=180` 与 `access.protocol='http'` **全部保留**，
                同时 `access_mode` 确实落为 `manual` → 「手动态保存不清库值」成立。
                另实测：`swr × vendor` 保存后回落 `custom` 且 `access.degraded='vendor-catalog-missing'`；
                存量 `access_mode='manual'` 的电台状态为 `unbound`（不再强制 `manual` 徽标，
                门控在 `service.js:305` 的 `model.supportsAccessMode(device.type)`）。
      未核查：E3 余 1 格 = `divider`（**已裁定为 E3 不可达、由 E1 覆盖**，见 §13.3 与 §12.1 #2）；
              E4 仅覆盖自定义协议内核 + 保存/门控语义，**未覆盖** `vendor` 型号表设备的真实协议往返
              （rotctld / 功放 / 矩阵厂商实现）、`serial-server` 的 `via` 两态硬件往返、camera 取流；
              combiner 波段落库**已核**（E1 源码级：`model.js:29` 同表 + `combiner-band-required`），
              但**未在真机界面点验过 combiner 波段控件的产出**（E3 只验了"不产出接入方式"那一格）；
              9 语言回落顺序**口径已核实但证据等级为 E1**（源码正则断言，见下方"证据缺口"）；
              **Linux 侧本轮已复跑**（`node --test` 全量 **916 pass / 0 fail**，专用门禁 **34 pass / 0 fail**，
              node v20.20.2）；Windows **919**，**3 条差额仍未逐条归因**（已排除缺文件 / 平台门控 /
              本轮新增用例三类可能，见 §13.1 脚注）；
              divider 存量数据（库中无实例，未造）；
              设置页/墙屏/命令面板文案面（事故报告 §9.3 已列为待核，本轮未扩大范围）；
              `travel_timeout_sec` / `install_offset_deg` 仍**未登记进 §4–§8 字段清单**
              （§12.1 未裁定此项，属下一轮 T3/T6 补登记待办）。
证据缺口（本轮诚实登记，不得当作 E0）：本轮为写 T11 第 8 条（回落链）而读
      `public/js/legacy-i18n.mjs` 与 `public/shared/core/i18n.mjs` 时，文件读取管道出现过异常
      （一次返回了完全无关仓库的同名文件内容；一次报 "modified since read"）。
      最终据以断言的片段是在**未逐字通读整份源码**的前提下写进测试的，虽然 34/34 通过，
      这两处的证据等级仍是 **E1（断言通过）而非 E0（源码已通读）**。
      §12.1 #11 的「当前语言 → en → 原键」结论据此降级。
证据：本回填最低可用等级按条目分别标注 —— 门控机理 E1+E3、保存非破坏性与降级 E4、契约 E2、协议重绘与 via E3；
      「设备页整体功能可用」仍不主张（E4 未覆盖 vendor 真实协议往返与硬件串口）。
      E3 以下结论均已标"待核"。
引用：本文本轮新增的所有标识符/行号/计数均已 grep 命中（是）：
      groupVisible(mjs:85) pruneFieldGroups(page:1580) access_mode 门控(page:2430)
      mode 草稿(page:2416/2430-2432) manual 同源(page:2450-2453) 读 DOM 版(page:1939-1947)
      degraded(access.js:473-531) ACCESS_MODE_TYPES(access.js:54) accessMethodStale(page:1871)
      noVendorCatalog(page:2441-2442) devices.css:225/227 且 [data-method] 0 命中
      data-conn 现存 8 处(383/384/487/576/583/589/616/2174) i18n 14 键各 2 处
      T2(i18n-dictionary.test.mjs:145/163) 测试 34 个 test() 标题逐条 grep
      上一轮 §13.3/§12 记录（本轮已因改名/插码整体位移，位移后的实测值见下方"本轮 §12.1 落地后"）：
      cfg_brand(page:610)/cfg_rotator_brand(page:377)/cfg_switch_brand(page:481)
      监听(page:4126/4130/4134) 提交(page:2999-3001) cfg_amp_brand 当时全仓 0 命中
      tower 六项 data-group="conn"(page:1665/1666/1669/1674/1675/1676)
      relay 空值守卫(page:3105-3128) travel 控件(page:2402-2404) travel 模板门控(page:2460)
      travel 提交(page:2969-2970) travel 草稿默认(page:1219) install_offset_deg(page:2400, 提交 2966)
      travel_timeout_sec 消费者(tower.js:75 / service.js:362 / commands.js:36 / op-page.mjs:1231)
      divider 仍在 TYPE_BADGE 且 NO_METHOD_TYPES(mjs:21)。
      本轮 §12.1 落地后新增/改判的 grep 事实：
        BAND_TYPES 上移共享矩阵(mjs:32 具名导出 / mjs:284 也在 default export 内)、页面本地常量已删、
          改为 import(page:47)；后端同表(model.js:29 定义、:662 用于 parseBands、含 tuner/notch)，
          但 **model.js 既不导出 `BAND_TYPES` 也不导出 `CONFIG_ALLOWED`**
          （module.exports 在 :770-792，两项均不在其中）
          → 门禁 T11 第 5 条只能读 model.js 源码正则取，不能 require。
        `formConfig(data, type, form)`(page:3001) + `readFlag(form, name)`(page:2994) +
          唯一调用点 `device.config = formConfig(data, type, form)`(page:2974)；
        amp 品牌改名 4 处：渲染 label(page:613)、联动取控件(page:630)、提交读值(page:3020)、
          监听(page:4147) —— 同族对照 `cfg_rotator_brand`(page:380/398/3046/4151)、
          `cfg_switch_brand`(page:484/509/3072/4155)；
        i18n 新串 zh(i18n.js:7709) / en(i18n.js:8498)，`i18n-gap.js` 该键恰好 **9 条**且键名为
          **双引号**写法（`"dev.error.transport-not-configured"`，单引号正则 0 命中）；
        `tools/i18n-gap-gen.mjs` ROOT/DICT/GAP/`--check` 四项断言 + 敏感串扫描 0 命中；
        缓存位三处：index.html:990(`i18n-gap.js?v=2.4.4`)/991(`i18n.js?v=2.4.10`)/1000
          (`main.mjs?v=2.4.6`)、main.mjs:15、devices-page.mjs:47。
      已更正的失效引用（本轮）：
        `cfg_amp_brand 全仓 0 命中` → 本轮改名后**已 ≥3 命中**，`name="cfg_brand"` 的 amp 分支已无；
        PALETTE_TYPES 上方注释所述「12/13 类型」→ 实测恒为 **12**（本来就不含 divider），
          原推荐「删 divider 死枚举」据此作废（见 §12.1 #2）；
        回落链 `zh → en → 原键`（上一版推荐口径）→ 实测 **当前语言 → en → 原键**
          （`legacy-i18n.mjs:4-7`、`core/i18n.mjs:16-22`），见 §12.1 #11，并受「证据缺口」降级；
        tower 六项 `data-group` 原推荐迁 `custom` → **翻案保持 `conn`**，
          前提是 `groupVisible('custom', ctx)` 不看 `mode`（`mjs:98-99`），见 §12.1 #10。
        杜撰标识符 `BAND_FIELD_TYPES`（上一轮交接摘要里的说法）→ 全仓仅出现在本文档，
          `model.js` 内 **0 命中**，本轮已删除该引用。
        `model.js:41 类型表` / `access.js:86/563 supportsAccessMode` / `service.js:110/281` /
          `model.js:48 seat` → 均为失效引用，本轮已按实测改为
          `TYPE_PATTERN(model.js:19)`、`supportsAccessMode(model.js:42，消费于 :603/:696 与 service.js:305)`、
          `hasAddress(service.js:149/151，swr 判定 :326-327)`、`CONFIG_ALLOWED.radio(model.js:58，校验 :263-270)`。
        divider 在 lib 内并非 0 消费者 —— `rf.js:140` 的 `case 'divider'` 与 `service.js:129`
          无源件名单命中，这是 §12.1 #2「保留只读渲染链」的**服务端依据**（上一轮只引用了前端徽标）。
      E4 落点：supportsAccessMode 关闭电台强制徽标(service.js:305)
      实测日志(测试服 /root/dx-sim/e2e-round3.log 41 步、/root/dx-sim/e4-manual-save.log 22 步，
      探针 /root/dx-sim/e4-manual-save.cjs)。
      已更正的失效引用：devices.css:223 → 实测 225；原稿 §3「读取时降级 + 快照 access_degraded」
      全仓 0 命中 → 已按实现改写（见 §3 表格上方说明）；
      杜撰标识符 `towerTravelTimeout()` 全仓 0 命中 → 已删除，改为上列 4 个真实落点；
      `travel_timeout_sec`「无分组标注 → 恒产出」→ 实测为模板层门控（`:2463`），已翻案；
      模板门控行号 `:2459` → `:2460` → 本轮改动后位移至 **`:2463`**（`travel` 控件在 `:2406`）。
爆炸半径：共享成因缺陷 3 项，已逐个核验：
      ① 渲染期回写模块状态 / 选中态取库值 —— 同一机理在本轮共查出 **3 个实例**：
         协议下拉回写、`access_mode` 的 `selected` 取 `value.access_mode`、
         分组门控的 `manual` 取 `value.access_mode`（`page:2450-2453`，修复后与 `is-manual` 同源）。
         影响 `ACCESS_MODE_TYPES`(`access.js:54`) 全部 6 型（swr/amp/rotator/tower/switch/matrix），
         6 型手动态均已 E3 实测（见 §13.3 观测表末两行）；
      ② "CSS 隐藏 ≠ 不产出" —— 全类型共用 `.dev-form` 规则，已删 [data-method] 规则并改门控，
         另设门禁 T8 禁止该类 CSS 兜隐藏；
      ③ 第二份类型/协议清单 —— 已收敛到 `public/shared/device-field-matrix.mjs`
         （`CUSTOM_PROTOCOLS` 单一来源），门禁 T10 断言前端只读快照契约；
      ④（本轮新增）**ES module 裸导入不受 `index.html` 的 `?v=` 保护** —— 上一轮"部署核验通过"
         因此存在假通过风险（`md5` 一致但浏览器仍跑旧模块）。已改为逐级带版本位并设门禁 T12；
         爆炸半径：`js/main.mjs` 之下**所有**裸导入模块（不止 devices-page）都受影响，
         本轮只给设备页链（main → devices-page → 共享矩阵）加了缓存位，
         **其余页面模块链同样存在此问题，本轮未处理**（待办）。
部署事实（第三轮）：`devices-page.mjs` md5 `498b55f4204429a2e0ca112e4350b8a4`、
      `tests/device-field-matrix.test.mjs`、`public/index.html`(`?v=2.4.5`，`index.html:1000`)
      三文件 scp 后本地 == 远端磁盘 == `curl` 取回一致；本轮 `lib/**` 未改 → 未 restart。
      注意：`devices-page.mjs` 经 `js/main.mjs` 裸 import，`index.html` 的 `?v=` 只能 bust `main.mjs`
      本身，**不能** bust 其下游模块链 → 客户端校验以 md5 为准。
部署事实（第四轮 = §12.1 落地轮，同机）
      scp 8 个文件后逐条 md5 对账（本地 == 远端磁盘 == 服务内 `curl 127.0.0.1:5758`）：
        devices-page.mjs `84702c2ada4c8260d1c7a8b62862f8df`（覆盖上一轮的 `498b55f4...`）
        main.mjs `008008a5047ecd0ea972d9ba972ccee5`    index.html `49301c5f0a50ed13e2d16505dad0331b`
        i18n.js `28f9eae621fdc4d5c37b5def2638926d`    i18n-gap.js `6115601a604797ae863b79b24e3d4d5c`
        shared/device-field-matrix.mjs `2dbb35960cbde62335ceda22724e1ff2`
        tests/device-field-matrix.test.mjs `efe922b759a23dcf7bac74987fdae4f9`
        tools/i18n-gap-gen.mjs `79d54ef3f72743bf82e64e7406c5bb73`（远端 `tools/` 目录本轮新建）
      6 个前端文件的磁盘 md5 与 HTTP md5 **逐一相同**（本轮实测，非推断）。
      本轮 `lib/**` **未改** → 按 SOP「只改前端不强制 restart」执行，未重启服务。
      Linux 复跑：全量 **916 pass / 0 fail / 0 skipped**、专用门禁 **34 pass / 0 fail**（node v20.20.2）。
      E3 回归（真机浏览器，本轮）：
        ① 设备页 14 节点渲染、点开 `pa-2`(Generic PA) 表单含「名称」、整页无裸露 i18n 键、无错误遮罩；
           **模块链以 `pages/devices-page.mjs?v=2.4.6` 加载**（performance 资源记录）→ 上一行的
           "只能 bust main.mjs" 缺陷本轮已修并在真机验证，T12 由纯 E1 升级为 **E1 + E3**；
        ② `tw-1`(Tower4) 自动态可见 7 项（`cfg_relay_url` / `cfg_relay_token` / `cfg_pulse_ms` /
           `cfg_limit_switch_type` / `cfg_up_channel` / `cfg_down_channel` / `travel_timeout_sec`）；
           切「手动」后这 7 项在**全 document 计数均为 0**（不是 `display:none`）；切回自动全部恢复且
           值保留（`travel_timeout_sec=120`、限位 `NO`）→ §2.1 第 7 行、§12.1 #10 的裁定在真机成立；
        ③ 全程**未点任何保存**，遵守 §13.3 的约束。
        E3 顺带更正**我自己给的措辞**：塔字段界面文案实为「继电器口令」「运行超时（秒）」，
        不是验收单里写的「令牌」「行程超时」→ 键与译文都正确，**是我的清单错**，非 i18n 缺陷。
        `browser_select_option` 回读失败 = change 处理器整体重渲染换掉 select 节点的自动化副作用。
```

### 13.7 发布物收口（E1 任务，2026-12-17）

界面「去 AI 味」改动流（`d8e1cd2` 自托管字体/低饱和配色/图标中性化 + 后续 `94d70bf` 表格内边距）
只有 E1 级覆盖，从未部署测试服、未做 E3/E4，却被 v0.4.12 / v0.4.13 两个 tag 收进了发布物。
本节登记摘除动作与**尚未拍板的 tag 归属**。

**提交链（实测 `git log` / `git ls-remote`，2026-12-17）**

```
d8e1cd2  feat(ui): 自托管字体、配色与图标中性化        ← 未验收流，28 文件
0e03e7c  docs: …（第四轮）
40a2272  chore(release): v0.4.12   ← tag v0.4.12 已含该流
94d70bf  fix(ui): 表格单元格内边距 8px→6px             ← 同一条流
cc2458b  chore(release): v0.4.13   ← tag v0.4.13 已含该流（GitHub 上就是这个对象）
9129c1e / ba39b2c / 1f1c278 / f5f3c90 / 80b7f4a / ef02bd8 / 77c6fa2   ← A1–A7 / B1 / B2 / C1 / D1
39dca97  revert(ui): 摘出未验收的界面「去 AI 味」改动流（E1）        ← 本轮
```

**三条实测事实（决定摘除方式）**

1. **冲突面**：`d8e1cd2` 的 28 个文件与其后所有提交的交集只有 `public/css/style.css`
   （且只被 `94d70bf` 再动 3 行）→ 先 revert `94d70bf` 再 revert `d8e1cd2`，**两次都零冲突**。
2. **撤销是真干净的**：撤销后该流的 22 个正文文件与 `d8e1cd2^` 的 blob 逐条相同
   （`git hash-object` 对 `git rev-parse d8e1cd2~1:<path>`），其余 6 个是该流新增的
   `public/fonts/**`，已随之删除；`npm test` = **958 tests / 958 pass / 0 fail**。
3. **部署取的是分支不是 tag**：[scripts/apply-update.sh:36](../scripts/apply-update.sh)
   `BRANCH="${DXC_BRANCH:-main}"` → 测试服 E2 更新拉 main 的 HEAD。**只要 main 上有 `39dca97`，
   部署出去就已经不含该流**，tag 怎么处理不影响 E2 的产物内容。

**拍板结果（2026-12-17，用户定）：选 B —— 新号 `v0.4.14`，不动任何已发布对象**

`v0.4.13` 与 `v0.4.12` 两个 tag 都已推到 `origin`（`v0.4.13` 解引用后 = `cc2458b`）。
当时有两种落法：

| 方案 | 动作 | 代价 |
|---|---|---|
| A 重切同号 | `git tag -f v0.4.13 39dca97 && git push -f origin refs/tags/v0.4.13` | 已发布的 `v0.4.13` 换对象；凡是照着 `v0.4.13` 拉过的人不会自动感知 |
| **B 新号弃旧号（已采用）** | `package.json:4` `0.4.13→0.4.14` + `chore(release): v0.4.14` + annotated tag `v0.4.14` | 历史里留一个"含未验收 UI"的 `v0.4.13`，在 v0.4.14 的 release notes 里标明取代关系；不动任何已发布对象 |

**核实到的 GitHub 当前版本号**（`git ls-remote --tags origin`，2026-12-17）：远端最新 tag =
`v0.4.13`（annotated `08c1094` → `cc2458b`），`package.json:4` = `0.4.13`，两者一致 → **+0.01 = `0.4.14`**。
`v0.4.13` / `v0.4.12` 两个已发布对象**均未修改、未删除、未 force-push**。


### 13.8 E2 部署与核验（2026-12-17，测试服 `103.82.54.63:5758`）

**先备份再动**：`/root/backups/pre-deploy-20261217-123357.tgz`（328 231 字节，md5
`217fb33e5e80ef274c909ad106d4492d`，57 个成员）内含改前 `git diff`（329 734 字节 / 21 文件
2473+ 418-）、`status --porcelain`、`HEAD.txt=b90c5ed`、以及服务器上 37 个未跟踪源码文件的
全量。905MB 的库（`/opt/dx-compass/dxcompass`，1 014 480 896 字节）未拷、未删、未改名。

**没有原样跑 `scripts/apply-update.sh`**：它 reset 之后会调 `install.sh`，而 `install.sh` 会
`apt-get install`、`chown -R`、重写两个 systemd unit，并把当前 **inactive 的墙屏服务(5859) 拉起来**
—— 超出本轮范围。改为等价的窄序列：`systemctl stop dx-compass.service` → `git fetch --depth 1
origin main` → `git reset --hard origin/main` → `npm install --omit=dev --no-audit --no-fund`
（相对 `b90c5ed` 唯一新增是 `optionalDependencies.serialport ^13.0.0`，盘上已是 13.0.0，npm 报
up to date）→ `systemctl start`。结果：服务器 `HEAD = 8a3d2fb`，`package.json` version
`0.4.10 → 0.4.13`，`git status --porcelain -uall` 只剩 `?? dx-compass.db`（0 字节历史残留）与
`?? flow.json.clean` 两个未跟踪项，**无任何 `M`**；`flow.json` 未被回写。起服后
`dx-compass.service` active、`curl http://127.0.0.1:5758/` = 200、`journalctl --since "-25 min"`
error/throw 计数 0、`dx-compass-wall.service` 仍 inactive（未动）。

**三方 md5（本地仓库 / 服务器磁盘 / HTTP 实际下发）8 项全一致**，且同值等于
`git archive origin/main` 的解包版（四路闭环）：

| 文件 | MD5（三列同值） |
|---|---|
| `public/index.html` | `b1e1b128f516a4f7e99d40e74d374358` |
| `public/js/main.mjs`（带 `?v=2.4.12` 复测同值） | `aba8f2e742c9334b225714f819430dc6` |
| `public/js/pages/devices-page.mjs` | `e11049613f8578c21a34f8a9c14c31e1` |
| `public/shared/field-table-render.mjs` | `a58a802878782375e658c790f8004434` |
| `public/shared/device-field-matrix.mjs` | `738a38a14425b3770eb5bd096bf0ca86` |
| `public/js/i18n.js` | `73d205d4f8af0c9ea4a1d77cb5133f9f` |
| `public/css/style.css` | `43478573d2a96714572b29a9cd01854d` |
| `public/css/devices.css` | `29e41b9825b823759f1012128104d310` |

（本表取代 §13.6 里那批已过期的 md5。）

**契约下发实测**（服务器 admin 会话取 `GET /api/devices` → `/tmp/dxc-snapshot.json`，
与本地 `node` 里 `fieldTableContract()` / `connectionFieldContract()` / `fieldContract()` 的
递归排序 canonical JSON 比对）：

| 对象 | canonical MD5 | 结论 |
|---|---|---|
| `field_tables` | `d33eabb0fde3236eedb15f661b19d405` | 与本地一致 |
| `access.connection_fields` | `d495d5a33e94f970fd274539011fc9df` | 与本地一致，**40 键** |
| `access.field_contract` | `f9436ab67c588c7c691ebcc666a2013a` | 与本地一致 |
| `field_tables.table_driven` | `90775aa9ab919a826c84e439dd51f11d` | 与本地一致，8 类 |

逐格抽样：`field_tables` 行数 radio=1 / swr=2 / serial=7 / camera=9 / antenna=2 / tower=7 /
bpf=0 / combiner=0 / amp=11 / rotator=13 / switch=18 / matrix=19 —— 与 §1.2 覆盖率表逐项相等；
`password = {maxlength:300, secret:true}`、`host.maxlength = 200`、`baud = 300..921600`
且 `options_enforced:true`、`field_contract.id.maxlength = 32`（pattern `^[a-z][a-z0-9_]{0,31}$`）。
**§3.1 表末那两行「未在测试服实测」的新增键，本轮已补测通过。**

**回归**：`cd /root/dx-sim && timeout 300 node e2e.cjs` → 退出码 0，**41 步 PASS / 0 FAIL**
（与历史基线一致），日志 `/root/dx-sim/e2e-post-deploy.log`；`none` 门控
（`access-not-custom`）、unknown-command / invalid-arg 拒绝、http·modbus-tcp·mqtt 下发与回读、
re-save 凭据复用全通过，4 台 fixture 设备已自清理。

**两条必须登记的新事实**

1. 服务器磁盘此前一直在跑「去 AI 味」流的 `public/index.html` 与 `public/css/devices.css`
   **未提交变体**（当年是直接 scp 覆盖上去的）。也就是说 `d8e1cd2` 提交信息里「未部署到测试服」
   那句**与事实不符**：界面变体曾在测试服在线。本轮 E1 撤销 + 部署后，服务器界面回到
   `v0.4.12` 之前那套样式。
2. 58 个分歧候选（21 脏跟踪 + 37 未跟踪）里：30 个与 `8a3d2fb` 逐字节相同；27 个不一致的
   里 **17 个是仓库历史提交的旧版本**（`lib/devices/access.js`、`lib/devices/custom/*` 九个、
   `lib/storage/devices-sql.js`、`package.json`、`public/js/main.mjs`、3 份 tests）→ 覆盖即升级，
   不丢内容；另 **10 个是「从未提交过」的版本**：`public/index.html`、`public/css/devices.css`
   （第 1 条那两个 UI 变体）、`public/js/i18n.js` +39/−51、`public/js/i18n-gap.js` +19/−19、
   `tests/custom-kernel.test.js`、`tests/custom-transport.test.js`、4 份 docs，加上仓库里
   根本不存在的 `flow.json.clean`。**功能性 `lib/**` 源码没有「仓库缺失、只在服务器做过」的改动**；
   这 10 份的磁盘版本全部在上面的备份 tgz 里，需要认领的只有 `i18n.js` / `i18n-gap.js`
   两份（文案键可能含测试期补的键），其余是文档/样式/测试的旧变体。

**附带发现（非缺陷，登记备查）**：`index.html` 里 `main.mjs?v=2.4.12` 这条缓存位与 app 版本
`0.4.13` 不同步 —— 缓存位是独立编号链（T12 只管 main.mjs → devices-page → 渲染模块逐级带版本），
不跟随 semver。

**E2 之后仍未做的（不得写成已验收）**：E3 浏览器实操（部署后界面渲染、`required` 是否真拦截
提交、分组剪枝后的可见性）本轮**没跑**；D2 见 §13.9（已跑，但有 5 项明确未覆盖）。

### 13.9 D2 下发控制真机回归（2026-12-17，测试服 `103.82.54.63`）

`e2e.cjs` 只覆盖自定义协议的 http / modbus-tcp / mqtt，**不含**设备控制链（转子 / 塔 / 切换器 /
矩阵 / 功放）。本轮在测试服新建独立仿真器 `/root/dx-sim/ctl-sim.cjs`（不碰既有的
`sim.cjs` / `dxc-sim.service`），按真实协议收发包，再用真实 HTTP API 下发：

| 端口 | 仿真内容 | 依据 |
|---|---|---|
| TCP 18500 | GS-232 文本：`C2;`→`AZ=nnn EL=0`、`M###;`→置位并回位置行、`S;`→冻结 | [rotator-link.js:60/91](../lib/devices/rotator-link.js) `formatGs232Set` / `parseGs232Position` + 120ms 静默窗 |
| HTTP 18501 | 继电器：`POST` JSON `{channel, action, pulse_ms}` + `X-Relay-Token` | [relay.js:9](../lib/devices/relay.js) 的请求契约 |
| TCP 18502 | KPA500 ASCII：`^OS;^BN;^WS;…` 回读，接受 `^OS1;^OS0;^ON0;^FLC;` 与裸 `P` | [amp-link.js](../lib/devices/amp-link.js) |

**建了 6 台 `d2-*` 设备**（全走 `POST /api/devices` `action:'save'`，首建 201；跑完全删）：
`d2-rot`（yaesu gs-232b / gs232 / 127.0.0.1:18500）、`d2-tower`（gen4 tower-4 + relay_url/token）、
`d2-switch` / `d2-matrix`（**未选型号的通用继电器板**，因为实测 `brand:'generic',model:'relay-box'`
被 `400 invalid-switch-brand` 拒，且 `switchModels.transportOf()` 只有"未选型号"才返回 `relay`）、
`d2-amp`（elecraft kpa500 / 18502）、`d2-amp-ro`（kpa1500，只读型号）。

**通过项**（服务端结果 + 仿真器日志双向对账，脚本 `d2-regression.cjs` **83 项 PASS / 0 FAIL**）：

| 链路 | 实测 |
|---|---|
| 转子 | `rotate 90`→202 并发 `M090;`；运动中再转→409 `rotator-moving`、无帧；到位后 `rotate 270`→202 `M270;`；重复同向→200 `duplicate`、无帧；`rotate 360`→目标 **0**、发 `M000;`；`stop`→`S;` 且位置冻结 |
| 塔 | `tower_hold up`→先 `off(ch6)` 再 `on(ch5)`，`token_ok=true`；心跳续期 `dispatched:false` 无新帧；`tower_release`→`off(ch5)`；1s 内反向→409 `direction-switch-too-fast`、无帧；**看门狗**：hold 后不续期，`on(ch6)` 15:03:50.389 → `off(ch6)` 15:03:52.255（Δ1866ms），journal 有 `tower heartbeat timeout` |
| 切换器 / 矩阵 | `select`→202，继电器日志 `{channel:11, action:pulse, pulse_ms:400, token_ok:true}` / `{channel:21,…}`，与 `channels` 映射一致 |
| 功放 | `amp_set{action:'operate'}`→202 发 `^OS1;`；`power_on`→202 发裸 `P`（该型号实机无分号） |
| 错误路径 | 非法方位 `400`/`-5`/`"abc"`→400 `invalid-azimuth` 且无帧；越界通道→400 `unknown-port` / `unknown-channel` / `invalid-direction` 且无帧；类型闸门 `rotate`→tower/amp、`select`→rotator→400 `invalid-device-type`；缺席位→401 `seat-required`；他席占用→409 `device-locked`；功放未知动作/越权字段/只读型号→400 `invalid-arg` 无写入帧 |
| 审计 | `device_commands` 里 `d2-*` 共 **110 行**，含 `accepted` / `rejected` / `duplicate` 三类 |

**回归中发现并修掉的一个真洞（已在仓库修，含门禁用例）**：`rotate` 的方位参数直接走 `Number()`，
而 `Number(null) / Number('') / Number(false)` 都等于 `0` —— 于是「没给方位」被当成「转到正北」，
**真的下发了 `M000;`**（测试服实测 202，非理论推演）。同一类问题在 `amp_set` 上也有
（`AMP_FIELD_CHECKS.pa_switch` 会把 `null` 当 0 通过并写成 0）。修法：先按类型口径归一
（只接受 number 或非空数字字符串，`clear_alarm` 走布尔），再交给白名单/区间判定
（[commands.js:544-553/112-123](../lib/devices/commands.js)）；新增
`tests/devices.test.js` 两条用例（rotate 的 `null/''/false` 全 400 且数字字符串仍 202；amp 的
同三项全 400）。全量 `npm test` **959 tests / 959 pass / 0 fail**。

**修复在测试服上的复测（部署 `a2eb0fd` 后，2026-12-17）**：`rotate` 的 `null` / `''` / `false` /
`-5` / `'abc'` 全部 **400 `invalid-azimuth` 且仿真器无 M 帧**（修复前 `null` 是 202 + `M000;`）；
`'45'` / `45` / `360` → 202，分别发 `M045;` / `M045;` / `M000;`（360 归一为 0）。e2e 仍
41 PASS / 0 FAIL，服务 active、HEAD = `a2eb0fd`、`flow.json` 未回写。

**一处必须写明的取证限制**：功放侧在服务器上**不能**用 KPA500 区分修复前后 ——
`amp_set` 对非 MQTT 型号另有闸门（要求 delta 里必须有型号声明的 `action`、不接受裸字段），
所以 `{pa_switch:null}` 修复前后都是 400。真正区分修复前后的是**仓库用例**：
`tests/devices.test.js` 的 AMP1000（MQTT 型号）用例，旧代码会把 `pa_switch:null` 归一成 0
并通过白名单。服务器侧只证明了「现在被拒」，不构成 ampDelta 修复的充分证据。


**明确未覆盖（不得写成已通过）**

1. **塔的二态状态机**：仿真器只有触点、无上下限位反馈，快照是
   `state:"unknown", reason:"no-limit-feedback"`；「到位 / 超时 / 冲突」三种状态无证据。
2. **切换器 / 矩阵的回读**：所用型号 `readback:false`，`select` 恒为 `state:"unverified"`
   —— 只证明"已下发"，不证明"已确认"。
3. **rotctld 通道**未测（只跑 gs232）；`route`（天线反推链路）、TX 互锁 `tx-active`
   （本环境无 TX 源，`interlock:"not-enabled"`）未覆盖。
4. **GS-232 回包形态是仿真取舍**：真实机型对 `M` / `S` 是否回包、无回包机型的超时行为未核实；
   仿真器回位置行只是为了让 120ms 静默窗正常结束。
5. **功放只到线级**：`^OS1;` / `P` 确实发出去了，但未断言快照解析出的 `power_on` / `operating`，
   也未验证串口服务器透传与真机无回显差异；MQTT 型功放（amp1000）未测。

清理：6 台 `d2-*` 全部删除（快照 20 台、`select ... where id like 'd2-%'` 为空；
`device_commands` 的 110 行审计**故意保留作证据**），`ctl-sim.cjs` 进程已停、18500/18501/18502
端口已释放，`dx-compass.service` 仍 active；证据留在 `/root/dx-sim/`
（`ctl-sim.cjs`、`ctl-sim.log` 1796 行、`d2-regression.cjs`、`d2-result.txt` 等）。

### 13.10 E3 浏览器验收：本轮**未做成**（环境阻塞，如实登记）

E3 要验的是「部署出去的那一份在真浏览器里到底渲染成什么样」：`snapshot.field_tables` 是否被页面
消费、分组剪枝后的可见性、`required` 是否真的拦住提交、E1 撤销后的外观。本轮两条路都没走通：

1. **浏览器工具不可用**：`browser_use` 子代理连原生浏览器桥接直接
   `tcp: ConnectionRefused (os error 10061)`，连续 5 次重试全部失败，无法打开任何页面。
   因此 `http://103.82.54.63:5758/` 的设备页、设置面板、控制台报错、截图**一项都没取到**。
2. **本地起第二实例的路被本机旧库堵死**：本想在工作区之外跑一个隔离实例（临时 userDir +
   `DX_AUTH_FILE` 指到临时目录 + 端口 5761）来绕开"测试服没有可用的登录口令"，但
   `lib/storage` 的库路径是按模块根解析的，实例仍然落在工作区的 `dxcompass`（386 MB、5 台设备、
   列只有 `access_mode`、没有 `access_method`/`access_json`），schema 初始化一直
   `schema init timeout: column devices.access_method, column devices.access_json`，
   跑满 90 秒仍未建完，页面拿不到数据。
   **这是本机旧开发库的既有状态，不是本轮代码引入的**（迁移代码自 Phase 1 起就在仓库里，
   测试服库早已迁移完成）；但**必须记下来**：本机 `npm start` 目前起不到可服务状态，
   要继续本地开发得先修那块库（另开任务，本轮不擅自改用户的开发库）。

**结论**：E3 仍为**未验收**。D1 的"渲染正确"目前只有 E1 级证据（T18 用真渲染模块 + 真字段表
在 node 里产 HTML 逐格断言），E1 撤销后的外观也同样只有 blob 级证据。要补 E3，需要
① 可用的浏览器工具，或 ② 测试服 admin 口令（本文件不记录任何口令），二者至少满足其一。

**顺带记录的实证细节（有用于后续复现）**：本机 node 为 v24.22.0，`node-red@3.1.15` 的
`red.js` 在未捕获异常处理里调 `util.log` 会二次抛错（`TypeError: util.log is not a function`），
本地起服务需要 `node --require <shim> node_modules/node-red/red.js`（此前一直在用的做法），
直接 `npx node-red` 会在报错路径上崩掉，看不到真实错误。




