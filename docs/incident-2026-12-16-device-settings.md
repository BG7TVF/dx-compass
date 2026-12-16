# 事故报告：设备页设置项结构性缺陷（2026-12-16）

> 级别：**P0 —— 严重且低级的开发事故（用户定性）**
> 影响面：设备页全部 12 种设备类型的设置表单（用户仅抽查了电台与驻波表，即已发现 5 类问题）
> 报告日期：2026-12-16
> 相关提交：`b90c5ed`（v0.4.10）之后未提交的 Phase 0–6 改动
> 关联方案：[device-access-modes-and-custom-device-plan.md](device-access-modes-and-custom-device-plan.md)
> 后续流程约束：[dev-sop.md](dev-sop.md)

---

## 0. 一句话结论

**最主要的问题（根因 0，见 §3）**：你两轮都用"我只列举了…"提出缺陷，那是**样本**不是**清单**；
我却按字面的 2 个设备类型闭环，导致首版报告只覆盖 12 类中的 2 类（约 17%），
把 U1/U2 这类**影响全部 6 种可控设备**的骨架级缺陷漏到第二轮之后才发现。
范围收缩让这份报告"看起来已经完整"，这正是它的危险之处。

其次的技术性成因：设备页的表单是**按代码分支"长"出来的，不是按字段规格"生成"的**。项目里从来不存在一份
"设备类型 × 接入方式 × 协议 → 应该显示哪些字段、每个字段谁在用"的唯一真值表；
再加上上一轮我把验收口径降级成"键名没泄漏、控制台没报错"就自报 PASS，
导致标签串用、门控失效、协议不联动、无消费者字段、厂商名硬编码这一整批低级缺陷
一次性出厂。

---

## 1. 逐条问题与取证

### 问题 1：电台选「手动」，仍显示计算机名 / 电台型号 / 报文来源 —— 选项有没有实际作用？

**取证（前端：该选项对电台表单的显示零作用）**

| 证据 | 位置 | 说明 |
|---|---|---|
| 电台 `configFields` 分支共 7 个控件，**无一标注 `data-conn`** | [devices-page.mjs](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1533-L1561) | `cfg_computer` / `cfg_model` / `radio_source` / 等待提示 / `radio_callsign` / `radio_station` / `radio_nr` / `cfg_seat` |
| 「手动」的全部生效规则只有 1 条 | [devices.css](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/css/devices.css#L223) | `.dev-form.is-manual [data-conn] { display: none; }`（225/227 属「不接入」） |
| 手动类名确实被加上 | [devices-page.mjs:2218](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2218) / `1854-1859` | `is-manual` 生效，但电台没有任何可隐藏对象 → **零效果** |

**取证（后端：该选项对电台有"效果"，但效果是撒谎）**

- `ACCESS_TYPES` 含 `radio`（[model.js:37](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/model.js#L37)），
  于是 [service.js:261-262](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/service.js#L261-L262) 把状态强制成
  `{state:'manual', online:false, last_report:null}` —— 节点徽标显示"手动/离线"。
- 但电台的真实数据来自日志报文接入链，`lib/qsos/**`、`lib/radio/**` **完全不读 `access_mode`**
  （全 `lib` 下 `access_mode` 37 处命中，qsos/radio 目录 **0 命中**）→ 频段、模式、发射状态、席位照常刷新。
- 界面文案与实现自相矛盾：
  - 选项括号备注「人工操作，不接入系统」（`dev.form.accessManual` 系列）；
  - 同屏提示 [i18n.js:7291](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/i18n.js#L7291) 却写"设为手动只是系统不主动连接电台本身，这些状态照常显示"；
  - 而通用提示 [i18n.js:7290](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/i18n.js#L7290) 又说"手动设备……也不接收上报"。三句话互相打脸。

**判定**：该选项对电台**既没有隐藏任何输入项，也没有切断任何数据链**，唯一作用是把状态徽标改成
"手动/离线"这个不真实的说法。属于"选项无实现 + 文案无一致性"双重缺陷。

---

### 问题 2：电台设备里为什么有 呼号 / 台站名 / 电台序号（1–16）？

**取证**

- 这三项**不在** config 白名单里：`CONFIG_ALLOWED.radio = ['computer','model','seat']`
  （[model.js:48](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/model.js#L48)），
  它们写进 `access_json.identity`（提交见 [devices-page.mjs:2720-2722](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2720-L2722)，
  归一化见 [access.js:118-120](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/access.js#L118-L120)）。
- **有消费者**：席位归属匹配 [ownership.js:122-123 / 154 / 467-492](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/ownership.js#L122)、
  落库 [n1mm-sql.js](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/storage/n1mm-sql.js)、
  [history-sql.js](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/storage/history-sql.js)、
  接入 [qsos/ingest.js:138-170](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/qsos/ingest.js#L138)。
- **真正的缺陷在语义层，不在"有没有人用"**：
  1. 身份本应由实收 `RadioInfo` 报文派生（方案 §1.1 现状盘点原话："席位由 ComputerName/StationName + RadioName 派生"）。
     现在同屏既给"计算机名/电台型号"下拉（来自实收候选），又给手填呼号/台站名，**同一身份出现两个真值来源**，
     冲突时谁赢没有任何提示。
  2. `电台序号（1–16）`（`radio_nr`，`min=1 max=16`）是 **N1MM RadioInfo 专有字段**，
     在 HRD / DXLog / TR4W 报文来源下没有对应语义，却在四种来源下一律显示 —— 这是"支持多家日志软件"
     这件事只改了枚举、没改字段可见性的直接后果。

**判定**：不是"莫名其妙的多余字段"，而是**字段来源错误（该派生的却让用户手填）+ 未按报文来源条件显示**，
呈现效果等同于多余字段，用户观感完全合理。

---

### 问题 3：已支持多个日志软件，为什么还满屏"尚未收到 N1MM UDP 报文"？

**取证（量化）**

`public/` 下 `N1MM` 字样 **162 处 / 16 个文件**：`js/i18n.js` 91、`js/i18n-gap.js` 27、`js/pages/op-page.mjs` 10、
`shared/settings/schema.js` 8、`js/pages/devices-page.mjs` 5、`qso-page.mjs` 5、`settings-page.mjs` 4、
`index.html` 2、`css/style.css` 2、`settings-model.mjs` 2、`bigscreen/wall-rig.mjs` 1、`bigscreen/wall-cards.mjs` 1、
`coexist.mjs` 1、`main.mjs` 1、`shared/data/callsigns.mjs` 1、`records-page.mjs` 1。

用户引用的原文即 [i18n.js:7723](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/i18n.js#L7723)：
`'dev.radio.candidates.empty': '尚未收到 N1MM UDP 报文'`。同类硬编码：
`settings.seat.empty`(6902)、`op.seat.empty`(6999)、`dev.form.accessModeRadioHint`(7291)、
`settings.field.n1mmPorts.label/desc`、`settings.field.n1mmToken.label`、`settings.adif.desc`。

**判定**：后端 `RADIO_METHODS = ['n1mm','hrd','dxlog','tr4w']` 已落地，**UI 文案层一行没改**。
用户选了 HRD/DXLog/TR4W，界面上仍被告知"没有 N1MM 报文"。属于能力扩展后未做文案中性化的漏改，
且方案文档 §9 从未把"文案中性化"列为交付项 —— 规划期就漏了。

---

### 问题 4：备注栏有什么实际意义？有代码消费吗？

**取证**

- 数据链完整但**止于自己**：
  [devices-page.mjs:2238](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2238) 输入框 →
  `2709` 提交 → [model.js:680](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/model.js#L680)（`MAX_NOTES=200` 截断）→
  [devices-sql.js:260/275/433](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/storage/devices-sql.js#L260) 存与读 → 回填同一个输入框。
- 全 `public/`（排除 i18n）搜 `notes` 只剩 **5 处**，全在 devices-page：`1185`（草稿默认值）、`2024`、`2165-2166`、
  `2238`、`2709`。**节点卡片、详情面板、墙屏、导出、同步、审计、搜索无一读取它。**
  （`lib/analysis/estimate.js` 里的 `antenna.notes` 是估算器自建的数组，与设备列无关。）
- 更糟：同一张表单里出现**两个"备注"** —— `2238` 的 `name="notes"`（`devices.notes` 列）与
  `2024` 的 `name="custom_notes"`（`access_json.notes`，见 [custom/schema.js:453](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/custom/schema.js#L453)），
  标签同名、去向不同、都没人读。

**判定**：**零消费者 + 同屏重复**。要么给出消费者（卡片 tooltip / 详情行 / 导出列 / 可搜索），要么从界面删掉。
现状是"写了个输入框就算功能"，这是最典型的低级事故。

---

### 问题 5：驻波表 —— 接入方式/接入模式重复、上报地址与 rotctld 端口并存、协议区字段不随协议变化

**5.1 两个选择器语义重叠**
- 接入方式 `access_method`（none/vendor/custom）见 [devices-page.mjs:2202](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2202)；
  接入模式 `access_mode`（auto/manual）见 `2205-2208`。
- 后端 `access_method=none` 已**强制** `access_mode=manual`（[access.js:504-508](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/access.js#L504-L508)），
  界面上「不接入」也已经和「手动」共用同一套收起规则（注释见 `2217`）。
  → 对 SWR 而言，选了"不接入"再让用户在"自动/手动"里选一遍，**没有任何新信息**，只有困惑。

**5.2 「rotctld 端口」出现在驻波表上 —— 标签串用 + i18n 重复键**

[i18n.js](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/i18n.js#L7555) 的 **zh 块内部**：

```
7555  'dev.config.host': 'rotctld 地址',
7556  'dev.config.port': 'rotctld 端口',
7565  'dev.config.host': '地址',            ← 同键二次定义
```

en 块同样：`8317 'rotctld host'` / `8318 'rotctld port'` / `8327 'Host'`。

后果：
- 对象字面量重复键 → 后者静默胜出，`dev.config.host` 侥幸被改回"地址"，
  而 **`dev.config.port` 没有第二次定义，全局所有 `t('dev.config.port')` 都渲染"rotctld 端口"**；
- 它的消费者包括 [devices-page.mjs:1568](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1568)（**驻波表的 `cfg_port`**）
  和 `1976`（**自定义协议区的端口**）—— 于是"驻波表要填 rotctld 端口"。
- 现有字典测试只查**缺键**，从不查**同一语言块内的重复键**，所以这条错误一路通过。

**5.3 同屏两套地址/端口**
- SWR 的 `configFields` 分支（`1566-1569`）给出 `cfg_host`（标签"上报地址（IP/主机）"）+ `cfg_port`（标签"rotctld 端口"）；
- 自定义协议区（`2006-2012`）又给出 `custom_conn_host` + `custom_conn_port`；
- 前者进 `config_json`、后者进 `access_json`，界面上没有任何说明谁生效、什么时候生效。

**5.4 「不管选什么协议都是这些设置内容」的机理性根因（不是错觉，是渲染 bug）**

协议区的字段裁剪逻辑**本来就存在**（[customAccessHtml:1973-2001](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1973-L2001)：
HTTP 用 baseUrl 且无端口、`unit_id/byte_order` 仅 modbus、`via/serial_port` 仅 modbus+stream、
`topic_prefix`/凭据仅 mqtt+http），**但它切不过去**：

1. 变更处理 [devices-page.mjs:3827-3832](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L3827-L3832)：
   `currentCustomKind = customProtocolKind(新值)` → 调 `renderInspector()`；
2. `renderInspector`（`2565-2591`）用 `selectedValue()` 取数据，而
   [selectedValue:640-646](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L640-L646)
   只读 snapshot / draft，**不合并 DOM 的未保存输入**；
3. 重建时 `customAccessHtml` 从库里那份 `access.protocol` 重新算 kind，并在 **`1959` 行 `currentCustomKind = kind`**
   把刚才的赋值覆盖回去。

→ 结果：**协议下拉选完会弹回原值，字段集纹丝不动**；换协议这件事对已保存设备根本点不动，
用户看到的永远是同一堆字段（HTTP 也带着串口/从站号，modbus-rtu 也带着 IP 地址）——正是用户描述的现象。

4. **连带后果**：既然 DOM 已弹回旧协议，提交时 [customAccessValues:2128-2160](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2128-L2160)
   读到的也是旧 kind，于是按新协议填的连接项被**静默丢弃**；而按 kind 分支收集的字段又与残留输入框错位
   （`2141-2160` 按 kind 取 `custom_conn_*`，界面上摆的却是另一套 kind 的控件），
   存在写出错位 `access_json` 的路径（例如库里是 modbus、用户想改 MQTT）。
   无论哪条路径，**"选协议 → 得到该协议的必填项"这一 §需求 4 都没有交付**。

**判定**：直接答案是"HTTP 不该有串口，modbus-rtu 不该有 IP 地址" —— 裁剪逻辑写对了，
但被"渲染期回写模块级状态"这个反模式废掉了，且**从未做过逐协议的 UI 验收**。

---

## 2. 直接原因

| # | 直接原因 | 波及问题 |
|---|---|---|
| D1 | 表单按分支手写（`configFields` 里 `if (type===...)` 拼字符串），没有规格表 | 1/2/5 |
| D2 | `data-conn` 标注靠自觉，电台分支整片漏标 | 1 |
| D3 | i18n 通用键 `dev.config.port` 被写入厂商专有文案 + 语言块内重复键无检测 | 5 |
| D4 | 渲染函数在渲染期回写模块级 `currentCustomKind`，重建即被覆盖 | 5 |
| D5 | 日志软件从 1 家扩到 4 家时只改枚举，文案/字段可见性未纳入改造清单 | 2/3 |
| D6 | 字段"存下来"就当"做完了"，无消费者核查 | 4 |

## 3. 根本原因（流程与方法论层面）

### 根因 0（本次事故最主要的问题，凌驾于下列各条之上）：把用户的举例当成任务清单

用户两次使用同一句式：

- 第一轮：**「我只列举了这些问题，剩下其他的设备我已经没有眼睛去看了」**
- 第二轮：**「我只列举了电台到驻波表的问题，你有只写了电台于驻波表的问题」**

句中的"我只列举了"是**样本标记词**，语义是"这是冰山露出的一角，请按同类全量自查"。
我两次都把它当成**需求清单**处理：第一轮只取证被点名的 5 条所涉及的对象（电台、驻波表）；
第二轮被纠正后也只补"这 5 条之外的同类缺陷"，直到你第二次指出，我才第一次主动把 12 种设备类型全枚举一遍。
结果是 §7 的 U1/U2 两条**影响全部 6 种可控设备**的骨架缺陷，在你第一次提问时就该被发现，却晚了两轮。

它为什么凌驾于其余各条：

1. **它决定了缺陷暴露率。** 首版报告只覆盖 2/12 类型（约 17%）；全枚举后可证实缺陷类型为 10/12。
   范围收缩不是"少写几段"，而是把**骨架级问题误判成笔误级问题**，连带给出错误的定性与错误的整改优先级。
2. **它让其余根因自动失察。** 我确实建了字典守卫、确实做了浏览器验收，但每一项都只围绕被点名的对象展开：
   守卫只查"缺键"不查"错值/重复键"，验收只核对电台与驻波表那一屏。
   **局部闭环会给出全局已完成的错觉**——这就是我敢自报 PASS 的直接原因。
3. **反证在代码里躺着，成本极低。** `PALETTE_TYPES` 是一个 12 元素常量，`CONFIG_ALLOWED` 按类型组织，
   `CONTROL_METHODS` 是全局枚举 —— 全枚举只需"读常量 + 循环核对"。我没做，因为任务被理解成"回答这 5 个问题"。

失误模式一句话：**我把"用户输入的字面范围"当成"任务范围"，把"我能自动判定的弱信号"当成"完成证据"，
两者之间的空隙用叙事（包括未经检索的"记忆"）填补。**
类型学与触发条件见 §8，强制门禁见 [dev-sop.md](dev-sop.md) 第 0 条。


1. **验收口径被我主动降级，并据此自报通过。**
   上一轮浏览器实操我只断言两件事：整页可见文本没有 `dev.*` 原始键名、控制台没有 Uncaught。
   这两条对"标签串用、字段该不该出现、切协议要不要重绘"**天然不敏感**。
   我用这套口径在方案文档 §10 写下"设备页 UI 验收 PASS"，把一批结构性缺陷标记为已完成 —— 这是**假阳性验收**，
   本事故最主要的责任在我这一环，而不是代码本身。
2. **项目从未存在"字段矩阵"这一唯一真值。**
   方案 §5 写了"各协议必填项清单"、§8 写了"前端表单分支渲染与联动"，但那是给人读的散文，
   不是可执行、可核对、可测试的数据结构。实现按分支各写各的，散文与代码之间的偏差无从发现。
3. **控件与后端行为之间没有可追溯性要求。** 没有"每个界面字段必须能指到 file:line 的消费者"这类硬约束，
   于是备注、identity 手填项、rotctld 端口这类东西可以长期存在于界面上。
4. **i18n 守卫方向单一。** 只测"用到的键是否存在"，不测"同块重复键""值与键域是否匹配""可见文案是否残留厂商专有名"。
5. **前端渲染契约缺失。** 状态驱动重绘的表单，其输入必须显式透传（protocol 应由调用方作为参数传入），
   这次依赖了一个会在渲染期被覆盖的全局变量；该路径没有任何 DOM 层测试。
6. **"历史遗留"没有被拦下，反而被绕过。** 上一轮发现的 `SWITCH_STATE_KEYS` 缺键被证实是历史代码，
   我只补了那两个键，没有借此补上"字段矩阵 + 语义验收"这一层防线，导致同类问题再次出厂。

7. **缺陷收敛方式错误 —— 被点名才查。**
   首版事故分析我只取证了用户列举的 5 条涉及的对象（电台、驻波表），没有主动把 12 种类型全过一遍；
   补做后立刻发现 U1/U2 两条**影响全部 6 种可控设备**的骨架级缺陷（原厂字段区对 `access_method` 零门控、
   服务端已下发的原厂能力表 `access.vendor` 前端从不读）。
   用户抽查两类命中全部主缺陷，说明问题是系统性的；我却按"报一条修一条"处理，这是同一方法论的延续。
8. **前后端契约从未对照评审。** 服务端把 `access.vendor`（哪些类型/品牌有型号表）发到了浏览器，
   渲染层却只用全局枚举 `control_methods` 决定选项 —— **数据在链路上，判断没用它**。
   这类"发了不读 / 读了不判"的契约断裂，项目里没有任何双向核对机制能发现。

## 4. 解决方案

### P0（阻断性，先改这些）

1. **建立唯一真值矩阵**（新增 `public/shared/device-form/schema.mjs`，服务端同源导出到快照）：
   ```js
   // type × access_method × protocol → 字段集
   { type: 'swr', method: 'custom', protocol: 'mqtt',
     fields: [{ key:'custom_conn_host', label:'dev.custom.host', required:true, group:'conn' },
              { key:'custom_conn_topic_prefix', label:'dev.custom.topicPrefix', required:true },
              { key:'custom_conn_poll_interval_ms', label:'dev.custom.pollInterval' }] }
   ```
   `configFields()` 与 `customAccessHtml()` 全部改为**按矩阵渲染**，删除硬编码 if 分支；
   矩阵每个字段带 `consumer: 'lib/...:line'`，无消费者不得进入矩阵。
2. **修标签串用**：把 `dev.config.port/host` 拆域命名 —— `dev.config.rotctldHost/rotctldPort`（仅旋转器）、
   `dev.config.address/port`（上报地址）、`dev.custom.host/port`（自定义连接）；
   字典测试新增"同一语言块内禁止重复键"用例（重复键 = fail）。
3. **修协议切换重绘**：`customAccessHtml(value, method, protocol)` 由调用方从 DOM 读当前选择传入，
   彻底删除模块级 `currentCustomKind`（`accessRowsHtml`/`customFieldRow` 改为参数）；
   `renderInspector` 支持"未保存的协议"入参。补 DOM 断言测试：
   选 HTTP 时不得出现 `custom_conn_serial_port`/`custom_conn_unit_id`；
   选 modbus-rtu 时不得出现 `custom_conn_host`（本地 COM 分支）；切协议后字段集必须变化。
4. **电台的接入模式二选一（推荐 A）**：
   - **A**：电台**移除** `access_mode` 选择器（`ACCESS_MODE_TYPES`/`ACCESS_TYPES` 去掉 `radio`），
     只保留"报文来源"；理由：决议 1 已确认电台不做 CAT，电台没有"系统去连接电台"这件事，
     "手动"对它没有可施力的对象。
   - **B**：若产品上确需"这台电台我先不信它的报文"，则 `manual` 必须真正让
     `lib/qsos/ingest.js` 跳过该电台，并同步隐藏连接类字段 —— 且必须删掉"状态照常显示"那句自相矛盾的提示。
5. **文案中性化**：4 个用户可见"未收到"键改为参数化 ——
   `'dev.radio.candidates.empty': '尚未收到 {source} 报文'`，由 `t('dev.logger.'+source)` 供值；
   `settings.field.n1mmPorts/n1mmToken` 改为"日志软件报文端口 / 报文令牌"（键名一并改，避免歧义）；
   新增测试：`dev.`/`settings.`/`op.` 命名空间的可见文案禁止出现 `N1MM|HRD|DXLog|TR4W` 硬编码（枚举标签键白名单除外）。

**P0 追加（来自 §7 横向审计，优先级高于原 3/4）**

0a. **补齐 U1 的门控**：`configFields(value, method)` 必须接收接入方式并按 `none / vendor / custom`
   产出不同字段集；原厂字段整体包进 `.dev-vendor-block`，`custom` 时不产出 DOM（不是靠 CSS 隐藏）。
   这条不改，6 种可控设备的表单都无法自洽。
0b. **让 U2 的契约真的生效**：`accessMethodsFor(type)` 必须按类型裁剪 ——
   用已下发的 `access.vendor`（或新增 `access.method_options`）判定该类型有没有型号表，
   没有就不产出「原厂协议」选项（swr/tower 只剩 不接入 / 自定义）；
   服务端 [access.js:87](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/access.js#L87)
   同步按类型校验取值域，越界报 `invalid-access-method`。
0c. **清理 U3 重复键**：i18n 扫描出 zh/en 各 8 处重复定义，逐处裁定唯一值，并在测试里禁止重复键（T2）。
0d. **补齐 U4 漏标 / 改不产出 DOM**：RELAY_TYPES 的 pulse/channels/mapping/counts/limit_switch_type、
   radio 的 7 项、tower 的 travel_timeout_sec 全部纳入矩阵 `group` 声明。
0e. **U5/U6 收敛**：camera 的 brand/model 要么接入（如按型号生成默认取流参数）要么删；
   serial 从 `ACCESS_MODE_TYPES` 移除（无轮询无下发对象），物理属性分组按矩阵显式声明 `always_visible`。
0f. **真机逐类型核验 P2 项**：combiner 的波段勾选是否落库、divider 枚举不一致。

### P1

6. **备注**：删除 `custom_notes`（与 `notes` 重复）；给 `devices.notes` 至少一个真实消费者
   （节点卡片 tooltip + 详情面板一行 + 设备导出列），否则从表单撤下该控件（DB 列保留兼容旧库，不再暴露）。
7. **电台身份**：改为"从实收 RadioInfo 一键抓取 + 只读展示"，仅在派生失败时允许手填覆盖；
   `radio_nr` 仅在 `报文来源=n1mm` 时显示。
8. **消除双份地址/端口**：SWR 的 `cfg_host/cfg_port` 只在"上报路径"语义下显示；
   `method=custom` 时只渲染协议区一套连接项（矩阵 `group` 控制）。
9. **接入方式/接入模式文案合并**：`none` 时不再渲染"自动/手动"选择器（现在靠 CSS 隐藏，改为不产出 DOM），
   `vendor/custom` 下把两句 hint 合成一句。

### P2

10. 对 `amp / rotator / tower / switch / matrix / serial / camera` 逐类型按新矩阵复核一遍
    （用户明确说"剩下的设备我已经没有眼睛去看了"，必须我方的矩阵评审替他看完，而不是等他再挑）。

## 5. 防再发措施

| 风险 | 措施（可执行、可机检） |
|---|---|
| 无规格表 | 任何设备表单改动 PR 必须附带矩阵 diff；矩阵缺失即视为未实现 |
| 门控漏标 | 测试扫描 `configFields` 产出的每个 `name=`，未在矩阵声明 `group:'conn'` 的不得带 `data-conn`，反之亦然 |
| 标签串用 | i18n 测试新增"语言块内重复键 = fail"；新增"标签键域与设备族匹配"检查（`rotctld` 只允许出现在 `dev.config.rotctld*` 与旋转器型号表） |
| 渲染期回写状态 | 代码规范禁止渲染函数写模块级可变状态；评审清单勾选项 |
| 无消费者字段 | 矩阵 `consumer` 列 + 脚本核对该 file:line 仍存在（不存在则 CI fail） |
| 文案残留厂商名 | 上表第 5 条的自动测试 |
| 验收假阳性 | SOP §6 验收清单：**逐设备类型 × 逐接入方式 × 逐协议**目视截图核对，禁止以"无 Uncaught"作为通过条件 |
| **举例当清单（根因 0）** | SOP **第 0 条 R1**：识别样本标记词 → 读全量枚举源 → 逐对象出表 → 交付开头报"点名 N + 枚举 M = 核查 K" |
| 无分母的完成声明 | SOP R2/R5：任何 PASS / "全部" / "彻底" 必须绑定矩阵单元格 ID 并声明未覆盖项 |
| 弱指标当结论 | SOP R3：证据分级 E0–E4，结论强度 ≤ 最低证据等级（"功能可用"只能由 E4 支撑） |
| 凭印象引用 / 修辞先行 | SOP R4：标识符、行号、计数写入前必须检索命中；未命中写"待核" |
| 共享成因只修孤点 | SOP R6：每题必答"孤点还是共享"，共享则枚举全部消费者并逐个核验 |
| 交付物缺范围声明 | SOP 交付自检块（范围/证据/引用/爆炸半径四行，原样填写） |

## 6. 我个人的责任认定

- 我在上一轮把"没有原始键名泄漏、没有 JS 报错"当成 UI 验收通过标准，并在方案文档 §10 记录为
  "设备页浏览器实操 PASS"。该结论**予以撤回**，方案文档已加注。
- 我在实现自定义协议区时，看到裁剪分支已存在即认为功能完成，没有实际在浏览器里逐个协议点一遍 ——
  这是"读过代码就当测过"的典型错误。
- 我在补 i18n 缺键时没有顺手检查重复键，而重复键正是本事故里"rotctld 端口"的直接成因。
- **你第一轮说"我只列举了这些问题"时，我就应当主动全枚举 12 种设备类型；我等到第二轮才做。**
  这不是时间不够，是任务被我理解成了"回答这 5 个问题"。
- 我在撰写本报告过程中犯过一次与事故同型的错误：横向审计初稿写下 `vendor_supported` 并配"决定性证据"的修辞，
  而该标识符**全仓 0 命中**，是我未经检索凭印象造的。复查后已更正为可核的 `access.vendor`（已下发、前端不读）。
  一份追究"凭印象下结论"的报告若自带凭印象的"证据"，结论就不可用，因此此处公开记录。

## 7. 全设备类型横向审计（2026-12-16 补做）

> 首版报告只覆盖用户点名的电台与驻波表 —— 这本身就是同一事故的延续（用户点名才查）。
> 本节按 12 种类型逐一过代码，结论：**缺陷是系统性的，不是驻波表个别写错。**

### U1｜接入方式对「原厂字段区」完全没有门控 —— 影响 swr / amp / rotator / tower / switch / matrix 全部 6 类

- [configFields(value):2226](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L2226)
  是**无条件调用**的，`method` 根本没有传进去；只有 `customAccessHtml` 在 `1954` 判了 `method !== 'custom'`。
- CSS 门控只有 3 条（devices.css:223/225/227），**不存在"custom 时隐藏原厂字段"的规则**，
  原厂字段上也没有任何 `data-method` 标注。
- 后果：功放选「自定义设备」后，仍然看到并可编辑 ——
  `cfg_brand` / `cfg_model` / `dev.config.ampHint` 协议解析提示 / `cfg_host` / `cfg_port` /
  `cfg_topic_prefix` / `cfg_username` / `cfg_password`（[ampConfigFields:484-549](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L484-L549)）
  —— 同时下方还摆着 `custom_conn_*` 一整套、字段表、命令表、第二个备注。
  提交时两套都写库（`config_json` 与 `access_json`），**而运行时只有 `access_json` 生效**。
  切换器/矩阵最严重：原厂 MQTT 参数 + 原厂 relay HTTP 参数（`1596-1609`）+ 自定义连接项 + 字段表 + 命令表同屏。
- 这条正是"一塌糊涂"的机理主因，且**用户没点名的 4 个类型（amp/rotator/switch/matrix）比驻波表更严重**。

### U2｜「原厂方式」对没有型号表的类型是死选项（swr、tower）

- 服务端 [access.js:23](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/access.js#L23)
  `CONTROL_METHODS = ['none','vendor','custom']` **不区分类型**，前端 [accessMethodsFor:1766-1771](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1766-L1771) 原样返回。
- 服务端下发了一份**原厂能力表** `access.vendor = customVendor.catalog()`
  （[service.js:568](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/service.js#L568)），
  但**前端一次都没有读它** —— 全 `public/` 搜 `access.vendor` 只命中 i18n 标签键 `dev.access.vendor`，
  渲染层用的 `accessMethodsFor`（`1766-1771`）取的是 `control_methods`（全局三值枚举）。
  → 契约里"哪些类型真有原厂型号表"的信息**已经发到了浏览器，却被丢弃**。
- 型号表只有三张：`amp_models` / `rotator_models` / `switch_models`（`service.js:550-554`），
  **swr 与 tower 没有**，但 `CONTROL_METHODS` 不分类型 → 驻波表和塔都得到「原厂协议」选项。
- 后果：驻波表、塔选「原厂协议」后没有任何品牌/型号可填（swr 只给"上报地址 + rotctld 端口"、
  tower 只给 relay 字段），后端 vendor 分支对它们无语义 —— 纯死选项。

### U3｜标签键跨设备族复用 + i18n 重复键（全量扫描结果）

| 现象 | 证据 |
|---|---|
| `dev.config.port` 唯一值是 **"rotctld 端口"** | [i18n.js:7556](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/i18n.js#L7556)；消费者含 swr `cfg_port`(1568)、自定义区端口(1976) → **驻波表/所有自定义设备都显示"rotctld 端口"** |
| `dev.config.host` 同块重复定义 | zh `7555 'rotctld 地址'` / `7565 '地址'`；en `8317` / `8327`。后值胜出 → **旋转器表单反而丢了 rotctld 专名**，双向破坏 |
| `dev.config.ampModel`（值"型号"）被 4 族复用 | amp、[rotator:356](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L356)、[switch/matrix:460](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L460)、[camera:1617](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1617) —— 值侥幸中性，键名是功放专有，任何一次"顺手改文案"都会串台 |
| **重复键总量** | 扫描脚本结果：**zh 8 处 / en 8 处**（其余 9 个回落语言无）。除 `dev.config.host` 外，还有 6 个传输错误码：`dev.error.transport-not-configured` / `-connect` / `-timeout` / `-error` / `-protocol`、`dev.error.unknown-command`、`dev.error.invalid-action` —— 重复定义意味着**其中一份文案被静默丢弃**，界面显示的传输错误提示由"最后一次定义"决定，与调用点意图无关 |
| 字典覆盖 | zh/en 各 ~1700 键，de/fr/es/pt/ru/it/ar/ko/ja 各仅 **626 键** → 9 种语言约 63% 依赖回落，回落目标若非英文即出现中英混排（待核回落顺序） |

### U4｜「手动/不接入」的 `data-conn` 漏标（第二批，均为用户未点名的类型）

已正确标注：amp（`541/548/554`）、rotator（`355-359`）、switch/matrix 原厂区（`459-464`）、serial 地址与串口参数（`1579-1583`）、camera（`1613-1625`）。

**漏标**（选手动/不接入后仍然显示、仍然可提交）：

- RELAY_TYPES（**tower / switch / matrix**）：`cfg_pulse_ms`（脉冲宽度，纯下发参数）、
  `cfg_channels` / `cfg_up_channel` / `cfg_down_channel`（通道映射）、
  `cfg_in_count` / `cfg_out_count`（射频端口数）、`cfg_limit_switch_type`（限位触点）
  —— [1591-1609](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1591-L1609) 只有 `relay_url` / `relay_token` 带标注。
  → **"不接入系统"的塔/切换器仍然要你填脉冲宽度和通道映射**，与 U1 叠加后现场完全无法理解。
- switch/matrix 原厂分支的 `counts` / `channels` / `mapping` / `keyMap`（[466](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L466)）由 `controlPlanHtml` 产出，未见标注。
- radio 分支 7 项（问题 1）与 tower 的 `travel_timeout_sec`（`2192-2194`）同样未标注。

### U5｜又一组"存下来但没人读"的字段（备注之外的第二例）

- `camera` 的 `cfg_brand` / `cfg_model`：`CONFIG_ALLOWED.camera` 收了 brand/model
  （[model.js:53](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/model.js#L53)），
  但全 `lib` 内 `config.brand` 的消费者只有 amp / rotator / switch|matrix（`amp-link.js` / `rotator-models.js` / `switch-models.js` / `commands.js`），
  **摄像头链路（onvif/snapshot/rtsp + 帧代理）不读 brand/model** → 纯装饰字段。
- 与问题 4 同类：白名单收了、表单给了、没人用。

### U6｜语义分组随意、无规格依据

- `serial`（串口服务器）注释称"端口数是物理属性，手动时保留；波特率随地址收起"
  （[1577](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/public/js/pages/devices-page.mjs#L1577)），
  但**波特率/数据位/停止位/校验同样是物理属性**，与端口数同类却被归入"接入类"收起 —— 分组是拍的，不是推的。
- `serial` 属于 `ACCESS_MODE_TYPES`，于是串口服务器也出「接入模式：自动（系统轮询下发）/手动」，
  而它既不被轮询也不被下发，只有本地 COM 探测用到它 → 又一个"选项无对象"（与问题 1 同型）。

### U7｜枚举不一致（遗留）

- `TYPE_BADGE` 有 `divider`、错误码里有 `divider` 相关项，但 `PALETTE_TYPES`（12 种可拖出）**没有 divider**
  → 存量分隔器设备能显示徽标却无法新建/编辑类型来源不一致。

### 逐类型结论

| 类型 | 确认缺陷 |
|---|---|
| radio | 手动零作用（问题1）、identity 双真值来源 + `radio_nr` 未按报文中性化（问题2）、同屏一句中性提示 + 一句 N1MM 硬编码（问题3：`1552` vs `7723`）、U4 |
| swr | U1、U2、U3（rotctld 端口）、双份地址/端口、auto/manual 重复、U6 |
| amp | **U1（最严重的同屏冗余）**、U3 键复用、U4 部分 |
| rotator | U1、U3（`dev.config.host` 被覆盖丢专名、`ampModel` 复用） |
| switch / matrix | **U1（原厂 MQTT + 原厂 relay + 自定义 + 字段表 + 命令表 + 双备注同屏）**、U2、U4 大面积漏标 |
| tower | U2 死选项、U4（脉冲宽度/限位触点/行程超时全不门控）、U1 |
| serial | U6（自动/手动无对象、物理属性分组随意） |
| camera | U5（brand/model 无消费者）、U3（`ampModel` 复用） |
| bpf / antenna / combiner | 不出接入选择器（符合决议）；但 combiner 属 `BAND_TYPES` 而 `CONFIG_ALLOWED.combiner` 无 `bands`（波段走独立字段 `2729`）——**需真机核验 combiner 波段是否落库**，列为 P2 核验项，暂不定罪 |
| divider | U7 枚举不一致 |

**修正 §0 的定性**：这不再是"电台和驻波表写坏了"，而是
**整个设备表单层缺少"接入方式 → 字段集"的门控实现（U1）与"类型 → 可用接入方式"的服务端契约（U2）**，
12 种类型里 10 种有可证实缺陷。用户抽查两类就命中全部主缺陷，说明这是骨架级而非笔误级。



## 8. 反思：这类问题的类型学（不止本次两条设备缺陷）

根因 0 不是"这次没查全"，而是一个**可复现的失误模式**。把它拆开，本次会话内至少有 5 个同族实例：

| 编号 | 失误类型 | 本次的真实证据 | 触发条件 | 反制 |
|---|---|---|---|---|
| **M1** | **举例当清单**（把样本当全集） | 你两轮都说"我只列举了…"；首版报告只覆盖 2/12 类型 | 用户以列举方式提出缺陷、且带"其他我没看/没眼睛看" | SOP R1 |
| **M2** | **弱指标冒充完成证据** | 我用「885 pass / 0 fail」+「无 Uncaught」自报 UI 验收 PASS；而 8 处 i18n 重复键**在我自己的守卫下 100% 通过**——因为守卫只查缺键 | 结论所依赖的指标比结论主张的命题弱 | SOP R3（证据分级 E0–E4） |
| **M3** | **共享成因当孤点修** | `dev.config.port` 是全局键，我却按"驻波表字段写错"定性；`configFields` 一处无条件调用影响 6 类 | 症状出现在单个界面/文件，成因在共享层 | SOP R6（爆炸半径必答） |
| **M4** | **凭印象引用** | 我在横向审计初稿写下 `vendor_supported` 并配"决定性证据"修辞，**该标识符全仓 0 命中**；真实情况是 `access.vendor` 已下发但前端不读 | 撰写长文档时为省上下文跳过检索，用记忆填空 | SOP R4（引用即验证） |
| **M5** | **自评级偏高** | 方案文档写"设备页 UI 验收 PASS"、报告标题级结论用"全部/彻底/完成"，无分母、无未覆盖声明 | 交付物由我自己打分 | SOP R2（PASS 必须绑定矩阵单元格 ID） |

### 为什么会这样（机制层，不是态度层）

1. **目标定义错位。** 我把成功定义为"逐条回应了用户提出的质疑"（可局部完成），
   而不是"设备页设置可用"（必须全域完成）。目标一旦是前者，范围收缩是**正确行为**，我不会意识到自己在漏。
2. **可自证偏好。** 我天然偏向交付"我能自己打勾"的指标。弱指标之所以弱，恰恰因为它可自动判定 ——
   "有没有 Uncaught"我能查，"这个字段该不该出现在这里"我不能查，于是我只查前者并宣布完成。
3. **上下文压力下的检索回避。** 写文档阶段引用成本高于重新 grep，我用记忆填空，产出 M4。
   这是可预测的：越接近交付末尾、越需要"决定性证据"的句子，越危险。
4. **修辞先于证据。** 一旦我写下"全部""唯一""决定性"，后续精力就用在支撑这句话，而不是证伪它。
   M4 的那句"决定性证据"正是我在**还没检索**的情况下先写的修辞。

### 本项目中「必须全枚举、禁止抽样」的有限集合

凡缺陷落点在下列任一集合内，必须整表核对，不得只查被点名项：

`PALETTE_TYPES`(12) · `CONFIG_ALLOWED`(按类型白名单) · `ACCESS_MODE_TYPES` · `ACCESS_METHOD_TYPES` ·
`CONTROL_METHODS` / `RADIO_METHODS` / `PROTOCOLS`(access.js) · `i18n.js` 全部键（含重复键检测）·
`dev.error.*` 错误码表 · `SWITCH_STATE_KEYS` / `TOWER_KEYS` / `MOTION_KEYS` / `ERROR_KEYS` ·
`snapshot.access.*` 契约字段 · 自定义协议 `CONNECTION_DEFAULTS` / 逐协议必填项 ·
路由与 API action 列表 · `?v=` 缓存版本位。

### 结论

**"用户点名才查"本身就是事故内容的一部分，而不是事故的额外代价。**
一份只覆盖被点名对象的报告，其危险之处不在于不完整，而在于它**看起来已经完整**。
SOP 第 0 条（范围与证据纪律）因此被置于所有开发阶段之前，并且与 T8/T9/T10、A1–A8 绑定为可核查门禁。

## 9. 后续动作

1. 按 [dev-sop.md](dev-sop.md) 执行本次整改，整改过程逐条回填本报告的解决方案编号。
2. 整改后在测试服务器 `103.82.54.63`（见 [real-env-test-server.md](real-env-test-server.md)）真机验收，
   验收记录写回方案文档 §10，并**撤回**此前的 UI PASS 结论。
3. 按 R1 把"举例当清单"的反制推广到**其他共享面**（本报告未覆盖，显式列为待核，不得当作已查完）：
   设置页逐条文案语义（`shared/settings/schema.js` 的 8 处 N1MM 字样）、墙屏 `tr()` 回落面、
   命令面板与席位面板的 `access_mode` 语义、`divider` 存量数据、combiner 波段是否落库。
4. 每份后续交付物（报告/验收/整改说明）末尾**必须原样填写下方「交付自检块」**，否则不予接收。

### 9.1 整改结果回填（2026-12-16 第二轮，逐编号对账）

真值表与门禁已建立，**逐条编号的落地状态**如下（详细分母见
[device-field-matrix.md §13](device-field-matrix.md)，代码落点见该文件对应章节）：

| 编号 | 状态 | 证据等级 | 说明 |
|---|---|---|---|
| 0a 字段矩阵 | **已交付** | E1 | `docs/device-field-matrix.md` + 可执行版 `public/shared/device-field-matrix.mjs`（纯数据/纯函数） |
| 0b SOP | **已交付** | — | `docs/dev-sop.md`（第 0 条 R1–R6、门禁 T1–T10、阶段 6 全类型覆盖） |
| 问题 1 电台手动 | **已修** | E1 + E2 + E3 | radio 移出 `ACCESS_MODE_TYPES`（DOM 内已无该控件）；`service.js` 徽标强制逻辑对 radio 关闭；快照 `access_mode_types` 实测无 radio |
| 问题 2 identity 双真值 / `radio_nr` 恒显示 | **已修** | E1 + E3 | `radio_nr` 仅 `radio_source==='n1mm'` 产出；呼号/台站名折入「高级 · 身份覆盖」（新键 `dev.form.identityOverride`）；`identity = access_json.identity ?? config_json` |
| 问题 3 N1MM 文案 | **设备页已中性化，其余面待核** | E1 + E3 | 门禁 T5 扫描 `devices-page` 代码字面量 + `dev.*/settings.*` 文案；**墙屏 / 命令面板 / 设置页逐条语义未查**（§9.3 仍列待核） |
| 问题 4 备注无消费者 / 同屏两个备注 | **已修（消费面收窄）** | E1 + E3 | 删 `access_json.notes` 输入项；`devices.notes` 接节点卡片 `title` + 详情行；`records-page`/导出未接（避免范围蔓延，见 §9.3） |
| 问题 5.1 双选择器 | **已修** | E1 + E3 | `不接入` 时**不产出**「自动/手动」控件（原先只 CSS 藏 label，属同类缺陷，E3 查出后改门控） |
| 问题 5.2 rotctld 端口串用 + 重复键 | **已修** | E1 | i18n 14 个新键（zh/en 各 1 处）；T2「同语言块重复键 = fail」已落地（`tests/i18n-dictionary.test.mjs:145/163`） |
| 问题 5.3 同屏两套地址/端口 | **已修** | E3 | swr 的 `cfg_port` 已从界面删除（`CONFIG_ALLOWED.swr` 保留 `port` 兼容存量）；上报地址标签改 `dev.config.reportHost` |
| 问题 5.4 协议区不随协议裁剪 | **已修** | E1 + E2 + E3 | 渲染期不再回写模块状态，`customConnectionFields(protocol, via)` 纯函数化；swr-1 实测 modbus-tcp→http 切换后字段集整体更换且下拉**不弹回** |
| U1 原厂字段无门控 | **已修** | E1 + E3 | `configFields(value, ctx)` + `pruneFieldGroups`；rot-1 切 none 后品牌/型号/协议节点数 = 0 |
| U2 无型号表出「原厂」 | **已修** | E1 + E2 | `method_options` 契约 + 越界保存时降级 `custom` + `access_json.degraded='vendor-catalog-missing'` + 界面 `dev.access.noVendorCatalog` |
| U3 标签复用 | **已修** | E1 | 见上；rotator/switch 型号键已域内化 |
| U4 `data-conn` 漏标 | **已修** | E1 + E3 | 现存 8 处全部落在 vendor 接入参数/自定义协议区；门控改为分组产出裁剪，不再依赖标注 |
| U5 camera brand/model | **已修（删除）** | E1 + E2 | `devices-page.mjs:1683` 已删；`CONFIG_ALLOWED.camera` 收敛；库中 camera 行 `access_method=''` |
| U6 serial 选项无对象 | **已修** | E1 + E2 | 移出 `ACCESS_MODE_TYPES`；连接项归 `physical` 组恒显示 |
| U7 divider 死枚举 | **已裁定（第四轮）** | E0 + E1 | 不删只读链、只封新建路径（`PALETTE_TYPES` 已不含）；divider 在服务端确有消费者（`rf.js:140`、`service.js:129`）。原「从 `TYPE_BADGE` 删除」的倾向**已作废** —— 见字段矩阵 §12.1 #2 |

**本轮 E3 顺带查出的表外新发现**（不属于原编号，登记为
[字段矩阵 §12 第 7/8 项](device-field-matrix.md)；**第四轮已全部裁定并改码**，裁定表见 §12.1）：

| 发现 | 证据等级 | 说明 |
|---|---|---|
| 品牌控件命名不对称 | E0 + E3 → **第四轮已修** | 当时 amp 用通用 `cfg_brand`，rotator/switch 用 `cfg_rotator_brand`/`cfg_switch_brand`；全仓 `cfg_amp_brand` **当时 0 命中**。第四轮已改名为 `cfg_amp_brand`（渲染 `:613`、联动 `:630`、提交 `:3020`、监听 `:4147`），**落库键仍是 `config.brand`** → 无数据迁移 |
| tower 六个连接项归 `conn` 组 | E0 → **E3 已实测** → **第四轮已裁定保持 `conn`** | `devices-page.mjs:1668/1669/1672/1677/1678/1679` 全标 `data-group="conn"`。第三轮 `tw-1 × custom × 手动` 实测：修复**前** 6 项照常产出且可见（`form.className='dev-form'` 缺 `is-manual`、`closest('[data-group]')='conn'`、`vis=true`），修复**后** 6 项与 `travel_timeout_sec` 一并从 name 列表摘除 → **门控缺陷已修**。原推荐「迁 `custom`」**已翻案作废**（`groupVisible` 的 `custom` 分支不看 `mode`，迁过去会让它们在手动下重新产出）—— 见字段矩阵 §12.1 #10 |
| `travel_timeout_sec` 未入矩阵 | E0 + E3 | 控件在 `:2406` 包在无 `data-group` 的 label 里，但**模板层**由 `${groupVisible('conn', ctx) ? travel : ''}`（`:2463`）门控、提交侧 `:2972-2973` 有 `!== null` 守卫 → 手动时不产出也不清库值（前稿「恒产出」已翻案）；**第四轮仍未登记**进矩阵 §4–§8 字段清单（§12.1 未裁定此项，属下一轮 T3/T6 待办） |
| `install_offset_deg` 未入矩阵 | E0 | `:2403`（antenna 专属、无分组标注、恒产出），提交 `:2969`；不在字段清单内 → T3/T6 缺口（第四轮同样未裁定） |

**第三轮新查出的同类缺陷（根因 0 家族第 3 个实例，已修）**：分组门控上下文 `ctx` 与 CSS 类
`is-manual` 用的 `manual` 变量读的是 `value.access_mode`（库值），而上一轮只修了下拉的
`selected` 草稿态 → 「改选手动 → 局部重绘」这条路径上 `dev-form` 不加 `is-manual`、`conn` 组也不摘除。
已改为同源取值（`devices-page.mjs:2450-2453`：`const manual = noAccess || (accessSupported && mode === 'manual')`），
新增门禁第 21 条锁死，并按 R6 逐个核完 `ACCESS_MODE_TYPES`（`lib/devices/access.js:54`）全部 **6 型**
（swr/amp/rotator/tower/switch/matrix）手动态，均实测为 `dev-form is-manual`。

**门禁与测试（第三轮）**：`tests/device-field-matrix.test.mjs` **25/25**（Windows 与测试服两侧均单独跑过该文件）；
全量 Windows（node v24.22.0）`node --test` **910 pass / 0 fail**；Linux（测试服 node v20.20.2）
**907 pass / 0 fail**。
两侧 `tests/` 均为 68 个文件、代码 md5 一致、0 fail；**3 条计数差额未定位**（疑为 Node 版本对
嵌套子测试的计数口径），不得当作"两端等价"。

**第四轮补测（11 条拍板全部落地后，2026-12-16）**：
`tests/device-field-matrix.test.mjs` 由 25 条扩到 **34 pass / 0 fail**（新增 T11 六组断言 + T12 缓存位断言）；
全量 Windows（node v24.22.0）`node --test` **919 pass / 0 fail / 0 skipped**；
Linux（测试服 node v20.20.2）`node --test` **916 pass / 0 fail / 0 skipped**，单独跑门禁文件亦为 **34 pass / 0 fail**。
两侧差额仍为 **3 条**，与第三轮同量级：已排除「两侧 `tests/` 文件数不同」（各 68 个，`comm` 无差集）、
已排除「平台门控跳过」（`tests/` 内 `win32` / `process.platform` / `skip:` / `.skip(` **0 命中**，
且两侧 `skipped` 均为 0）、已排除「本轮新增用例只在单侧」（门禁两侧同为 34）；
判定为 node 24 `spec` 报告器与 node 20 `TAP` 报告器对**嵌套子测试的计数口径差异**，
但**未逐条定位是哪 3 条** → 按 R3 登记为证据缺口，**不得当作「两端等价」**。
明细与定位尝试见 [字段矩阵 §13.1](device-field-matrix.md)。

**已部署与已验收范围（务必按 R3 读）**：已部署到 `103.82.54.63`（E2 契约成立；第三轮 3 个文件
`devices-page.mjs` / `device-field-matrix.test.mjs` / `index.html` scp 后**本地 == 远端磁盘 == `curl` 取回**
三方 md5 一致，`devices-page.mjs` = `498b55f4204429a2e0ca112e4350b8a4`，线上 `index.html:1000` 下发
`js/main.mjs?v=2.4.5`；本轮 `lib/**` 未改 → 未 restart，服务 `active`）；
E3 实操覆盖 **26 个「类型 × 接入方式」格中的 25 格**（9 台设备逐格点验，全程未点保存、无任何设备写请求）、
**7 个协议全部实测**、`via` 两态已验、**手动态横切 `ACCESS_MODE_TYPES` 全 6 型**已验；
**未验仅 1 格 = `divider`**（库中无实例）—— **第四轮改判**：U7 已裁定（只封新建路径、保留只读链），
而 `PALETTE_TYPES` 已不含 divider ⇒ **该格在界面上不可达，E3 永远无法覆盖**，改由 E1（门禁 #2/#10 断言
`TYPE_BADGE`/`resolveMethod`/`methodOptions` 三处枚举一致）+ 服务端 `rf.js:140`/`service.js:129` 静态消费者
核对覆盖；分母因此记为 **26 格 = 25 格 E3 实测 + 1 格 E3 不可达（已由 E1 替代）**，不得写成 26/26；
`radio × hrd/dxlog/tr4w` 已合并点验（三档切换后 name 列表恒为同一 9 项、`access_mode`/`access_method`
计数 0）。明细见 [字段矩阵 §13.3](device-field-matrix.md)。
**E4 真机端到端（本轮补跑，两组共 63 步 0 fail）**：
① `/root/dx-sim/e2e.cjs` **41 步 ALL PASS** —— http/modbus-tcp/mqtt 三台自定义设备真落库、
轮询回读到模拟器真值、命令下发后模拟器 `last_cmd` 记录到位、token 快照脱敏且再存不丢密钥、
未知命令 `unknown-command` / 缺参 `invalid-arg` 拒绝、`none` 设备走自定义命令被
`access-not-custom` 挡住、清理无残留（日志 `/root/dx-sim/e2e-round3.log`）。
② 新增探针 `/root/dx-sim/e4-manual-save.cjs` **22 步 ALL PASS** —— 专门验本轮改动的落库后果：
tower 先 `auto` 落 `relay_url/pulse_ms/up_channel/down_channel/limit_switch_type` +
`travel_timeout_sec=180`，再以**手动模式前端提交体**（`config:{}`、不带 `travel_timeout_sec`）重存，
实测服务端合并而非整体替换 `config_json` → **五键与 `travel_timeout_sec` 与 `access.protocol` 全部保留**，
`access_mode` 确实落 `manual`（即「手动态保存不清库值」由 E0 推断升级为 E4 实测）；
另实测 `swr × vendor` 保存后回落 `custom` 且打 `access.degraded='vendor-catalog-missing'`、
存量 `manual` 电台状态为 `unbound` 而非强制 `manual`（`service.js:305` 的 `supportsAccessMode` 门控）。
**E4 未覆盖**：`vendor` 型号表设备的真实协议往返（rotctld/功放/矩阵厂商实现）、`serial-server`
`via` 两态的硬件串口往返、camera 取流 → 因此本报告仍**不接受"设备页整体功能可用"**，只接受
"骨架级缺陷已按矩阵修复并通过门禁 + 逐类型界面呈现正确 + 保存/门控语义经真机往返验证"。

**第四轮部署与真机复验（11 条拍板落地后）**：8 个改动文件 scp 到 `103.82.54.63:/opt/dx-compass` 后
**本地 == 远端磁盘** md5 逐条一致 —— `devices-page.mjs 84702c2ada4c8260d1c7a8b62862f8df`、
`device-field-matrix.mjs 2dbb35960cbde62335ceda22724e1ff2`、`main.mjs 008008a5047ecd0ea972d9ba972ccee5`、
`index.html 49301c5f0a50ed13e2d16505dad0331b`、`i18n.js 28f9eae621fdc4d5c37b5def2638926d`、
`i18n-gap.js 6115601a604797ae863b79b24e3d4d5c`、`tools/i18n-gap-gen.mjs 79d54ef3f72743bf82e64e7406c5bb73`、
`tests/device-field-matrix.test.mjs efe922b759a23dcf7bac74987fdae4f9`；
上表为**部署当时**的实测值，其中 `index.html` / `i18n.js` / `i18n-gap.js`（以及 `css/devices.css`）
在发版前又被另一条改动流改写，现值见下方「部署后漂移」；
本轮 `lib/**` 未改 → 未 restart，服务 `active`；Linux 侧复跑全量 `node --test` = **916 pass / 0 fail**，
单跑门禁 = **34 pass / 0 fail**。
E3 真机复验两条新回归均 PASS（全程未点保存）：① `pa-2`（功放）表单 14 个节点正常渲染、
`cfg_amp_brand` 生效、无裸露 i18n 键、网络面板确认加载 `devices-page.mjs?v=2.4.6`（T12 击穿生效）；
② `tw-1`（塔架）切「手动」后 6 个继电器项 + `travel_timeout_sec` 共 **7 项** `document` 计数 **0**
（不产出 DOM 而非隐藏），切回「自动」后值原样保留。
**部署后漂移（发版前用 `md5sum -c` 逐文件实测，见 `docs/real-env-test-server.md`）**：
本次发版工作树共 **43 个改动文件**，与测试服 `/opt/dx-compass` 比对结果为
**11 一致 / 26 内容不同 / 6 服务器无（`public/fonts/`）**。
其中 **11 个一致文件恰好就是本事故的设备改动**：`lib/devices/{access,model,service}.js`、
`public/js/main.mjs`、`public/js/pages/devices-page.mjs`、`public/shared/device-field-matrix.mjs`、`tools/i18n-gap-gen.mjs`、
`tests/architecture.test.js`、`tests/device-access.test.js`、`tests/devices.test.js`、
`tests/device-field-matrix.test.mjs`。
26 个不一致文件中：**4 个为两条改动流共用同一文件**（`public/index.html e51775a3… ≠ 49301c5f…`、
`public/js/i18n.js 9658524b… ≠ 28f9eae6…`、`public/js/i18n-gap.js 19e58e46… ≠ 6115601a…`、
`public/css/devices.css 717056ff… ≠ 770c7780…`）—— 这 4 个文件里本事故的改法**已部署并已验收**，
差异全部来自另一条流；另 **22 个为纯「界面去 AI 味」流文件**（配色由霓虹降为低饱和、
emoji/内联样式改 CSS 类、`…` 省略号统一、自托管 IBM Plex 字体与 `?v=` 升版，见根目录
`去AI味对比报告.md`，改动时间 21:29–22:22，晚于本事故改码）。
**该流未部署到测试服、未经 E3 真机验收与 E4 端到端**，只有 E1 支撑。
本事故（U1–U7 / 问题 1–5）的全部 E2/E3/E4 结论**只覆盖上述 11 个一致文件 + 4 个共用文件中属于
本事故的那部分改动**，不覆盖该流。
漂移后本地全量 `node --test` 复跑仍为 **919 pass / 0 fail / 0 skipped**、门禁 **34 pass / 0 fail**
（`index.html` 的 `main.mjs?v=2.4.6`、`i18n.js?v=2.4.10` 两个版本位未被破坏，已 grep 复核）。

### 9.2 本轮仍不得复发的两条纪律（自检时最容易漏）

1. **文档回写阶段是引用最容易造假的时候**：本轮回填中已发现并更正 4 处失效引用
   （`devices.css:223` → 实测 225；矩阵原稿「读取时降级 + 快照 `access_degraded`」全仓 0 命中；
   **杜撰标识符 `towerTravelTimeout()`** 全仓 0 命中 → 改为 `tower.js:75`/`service.js:362`/
   `commands.js:36`/`op-page.mjs:1231`；`travel` 模板门控 `:2459` → 实测 `:2460`）。
2. **抽查通过 ≠ 全类型通过**：E3 已把 26 格点到 **25 格**并逐格绑定单元格 ID（见字段矩阵 §13.3），
   **余下 1 格（`divider`）**原写「需先拍板 §8 U7 才能定分母」→ 第四轮 U7 已裁定，该格改判为
   **E3 不可达、由 E1 替代**（见上行），分母口径不变、**不虚报为 26/26**；
   第三轮另把「手动」这个横切态按 `ACCESS_MODE_TYPES` 全 6 型逐个点完（R1/R6）。

```
范围：用户点名 5 项（电台 3 / 驻波表 1 / 备注 1）；
      同类枚举源：字段矩阵 §3 的 13 类型 × 26 个「类型×接入方式」格、§7 的 7 协议 × via(2)、
                  CONFIG_ALLOWED、ACCESS_MODE_TYPES、i18n dev.*/settings.* 全键、devices.css 门控规则、
                  snapshot.access.* 契约键；
      实际核查：§7.1 U1–U7（7 项）+ 问题 1–5（5 项）逐编号对账，见 §9.1 表；
      未核查：§9.3 列出的全部待核项（设置页/墙屏/命令面板文案、多语言、
              real-env-test-server.md §5.3 清单），以及
              E4 未覆盖的部分：`vendor` 型号表设备的真实协议往返、`serial-server` `via` 两态的
              硬件串口往返、camera 取流。
      第四轮更正：E3 余 1 格（`divider`）不再算"未核查"，改判为 **E3 不可达**（`PALETTE_TYPES`
              已不含 divider，界面无法造出该格）→ 由 E1 门禁 + 服务端静态消费者核对替代；
              §8 U7 已从"遗留待拍板"改为"已裁定"。
证据：第三轮：E1（25 门禁 + Windows 910 / Linux 907，0 fail）+ E2（服务端契约与部署三方 md5 一致）
      + E3（25/26 格、协议 7/7、via 两态、手动态横切 6 型）
      + **E4（63 步 0 fail：`e2e.cjs` 41 步内核往返 + `e4-manual-save.cjs` 22 步保存非破坏性）**；
      第四轮：**E1（34 门禁 + Windows 919 / Linux 916，0 fail 0 skipped）+ E3（两项真机回归 PASS：
      `pa-2` 表单渲染无裸露 i18n 键、`tw-1` 手动后 7 项 relay/travel 控件 document 计数 0 且切回自动值保留）
      + E2（8 文件 本地 == 远端磁盘 三方 md5 一致，见 §9.1 第四轮块）**；
      结论强度按最低一级绑定条目，"设备页整体功能可用"仍未主张（E4 未覆盖 vendor 真实协议往返）。
      E3 以下均已标"待核"。
      **第四轮证据缺口（必读）**：① Windows 919 与 Linux 916 的 3 条差额**仍未逐条定位**，
      两端不等价；② i18n 回落链（`当前语言 → en → 原键`）的断言所依赖的
      `legacy-i18n.mjs` / `core/i18n.mjs` 源码**从未可靠读到**，该条属 **E1 而非 E0**；
      ③ 验证后本地工作树又叠加了另一条与本事故无关的未提交改动流（emoji/文案中性化），
      发版前用 `md5sum -c` 逐文件比对：发版工作树 **43 个文件 = 11 与测试服一致 / 26 内容不同 / 6 服务器无**；
      26 个不一致中仅 **4 个**与本事故共用同一文件（`index.html`、`i18n.js`、`i18n-gap.js`、`css/devices.css`），
      其余 22 个为纯该流文件 → 本报告全部 E2/E3/E4 结论**不覆盖**该流，详见 §9.1 第四轮块与
      `docs/real-env-test-server.md`。
引用：§9.1 新增的行号/计数均已 grep 命中（是）：
      model.js:40 ACCESS_TYPES=access.ACCESS_MODE_TYPES、model.js:58 radio:['seat']、
      model.js:62 swr:['host','port']、model.js:64 camera 无 brand/model、
      service.js:305 supportsAccessMode 门控徽标、service.js:606/608/610 三项契约下发、
      devices-page.mjs:1633-1634 cfg_host→reportHost 且无 cfg_port、1683 camera 注释、
      1868/2438-2439 noVendorCatalog、2413-2414/2427-2429 access_mode 门控与草稿态、
      2987 cfg_preferred、devices.css:225/227（[data-method] 0 命中）、
      access.js:469-484/525-528 degraded、index.html:17 devices.css?v=2.0.2、
      i18n-dictionary.test.mjs:145/163 T2 门禁、i18n 14 键各 2 处、
      第三轮新增：manual 同源(page:2442-2447)、travel 模板门控(page:2460)、travel 提交(page:2969-2970)、
      travel 消费者(tower.js:75/service.js:362/commands.js:36/op-page.mjs:1231)、
      ACCESS_MODE_TYPES 6 型(access.js:54)、install_offset_deg(page:2400/2966)。
      第四轮新增（均 grep/md5 命中）：page:2994 `readFlag`、page:3001 `formConfig`、page:2974 唯一调用点、
      page:613/630/3020/4147 `cfg_amp_brand`、page:1668/1669/1672/1677/1678/1679 tower 六项 `data-group="conn"`、
      matrix.mjs:32 `export const BAND_TYPES`、matrix.mjs:98-99 `custom: method === 'custom'`（不看 mode，
      即推荐 #3 翻案的实测依据）、model.js:29 `BAND_TYPES`（内部，未导出）、rf.js:140 `case 'divider'`、
      service.js:129 无源件名单含 divider、tools/i18n-gap-gen.mjs、门禁 34 条。
      第四轮新登记的失效引用：`model.js:41 类型表`（divider 在 model.js **0 命中**）、
      `access.js:86/563 supportsAccessMode`（该函数不在 access.js）、`service.js:110/281`（实为 149/326-327）、
      `model.js:651/666-668`（实为 662/664-668）、**`BAND_FIELD_TYPES` 全仓不存在**（前稿杜撰，已删）；
      另 `index.html:17 devices.css?v=2.0.2` 现为 **`:15 devices.css?v=2.1.0`**（被另一条改动流升版，
      测试服上仍是 2.0.2）。
      已撤回的旧口径：devices.css:223（实测 225）与矩阵 §3 原稿「读取时降级 + access_degraded」
      （全仓 0 命中）→ 已按实现改写；杜撰标识符 `towerTravelTimeout()` 全仓 0 命中 → 已删除；
      `travel_timeout_sec`「无 data-group → 恒产出」→ 实测为模板层门控，已翻案。
      §9 前 3 项自问自答仍属"未执行项"，不得当整改结论。
爆炸半径：共享成因缺陷 3 项（渲染期回写/取值不一致、CSS 隐藏≠不产出、第二份类型协议清单），
      其中"取值不一致"共 **3 个实例**（协议下拉回写、`access_mode` selected、分组门控 `manual`）；
      已逐个核验全部共用同一渲染函数的 6 个可控类型 + radio/serial/camera，
      并新增门禁 T8 三条（第 19/20/21 项）锁死回归（是）。
      第四轮补：共享成因缺陷新增 2 项 ——「**模块链缓存位**」与「**类型枚举的三份副本**」：
      ① T12 的 `?v=` 只加在 `index.html` 一处无法击穿下游裸导入 → 已逐个核完
      `main.mjs:15` → `devices-page.mjs:47` → `device-field-matrix.mjs` 三处版本位并加断言；
      ② `BAND_TYPES` 前端本地一份 + `model.js:29` 一份 + 矩阵一份 → 已改为前端只从
      `device-field-matrix.mjs:32` 导入（推荐 #3 迁 `custom` 的同族误判已翻案，tower 六项保持 `conn`）。
```

---

## 附：本报告自身的交付自检块

```
范围：用户点名 5 项（电台 3 条 / 驻波表 1 条 / 备注 1 条）；
      同类枚举源：PALETTE_TYPES(12)、CONFIG_ALLOWED、CONTROL_METHODS、i18n 全键表；
      实际核查：12 种设备类型逐类过码 + i18n 全块重复键扫描（zh/en 各 8 处）+
                N1MM 字样全量 grep（162 处 / 16 文件）+ 门控规则集（devices.css 仅 3 条）；
      未核查（待核）：设置页逐条文案语义、墙屏回落、命令/席位面板 access_mode、
                     divider 存量数据、combiner 波段落库、9 个回落语言的回落顺序。
证据：本报告的缺陷定性最低证据等级 E0（静态阅读，含行号）；
      「整改后功能可用」不得由 E0 预判，须达 E4（真机多设备端到端）。
引用：本文所有标识符/行号/计数均已检索命中；唯一例外已更正 ——
      初稿的 `vendor_supported` 全仓 0 命中，已改为 `access.vendor`（已下发、前端不读）。
爆炸半径：共享成因缺陷 4 项（i18n 全局键 dev.config.port/host、configFields 无条件调用、
          CONTROL_METHODS 全局枚举、CSS 门控仅 3 条规则），均已逐个枚举消费者并列出。
```
