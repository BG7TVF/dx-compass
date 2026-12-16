# 设备接入方式与自定义设备协议 · 设计方案

> 状态：v2.5 —— Phase 0–6 全部实施完成，并在测试服务器上完成真机验收、
> 自定义协议端到端联调（HTTP / Modbus-TCP / MQTT 三类假设备）与设备页浏览器实操；
> 全量 `node --test` **885 pass / 0 fail**（Windows 与 Ubuntu 22.04 双平台）。
> 实施口径与方案差异见 §10「Phase 0 实施记录」「Phase 1–6 实施记录」「真机环境验收记录」
> 「自定义协议端到端联调」与「设备页 UI 验收与 i18n 补齐」；
> 真机环境本身的操作约定见 [real-env-test-server.md](real-env-test-server.md)。
>
> ⚠️ **2026-12-16 撤回声明**：本文记载的「设备页 UI 验收 PASS」**已作废**。
> 该轮验收只断言了"无原始键名泄漏、无 Uncaught"，未核对字段语义，
> 逃逸出电台「手动」无效果、驻波表出现 rotctld 端口、协议切换不重绘、备注无消费者、
> N1MM 文案未中性化等一批结构性缺陷。取证与整改见
> [事故报告](incident-2026-12-16-device-settings.md)；
> 此后的开发与验收必须严格遵守 [开发/修改任务 SOP](dev-sop.md)。
> 适用项目：DX-Compass / Node-Red-Contesting-Dashboard
> 需求日期：2026-12-15
> v2 修订内容：五项决议落地（§13.1）；Hamlib 支持范围与具体型号清单（§4A）；
> 与《DX-Compass 官方设备 JSON 协议》的冲突核查（§4B）；本地 COM 直连设置项与依赖策略（§5.8）；
> 切换器/矩阵射频端口数（§4C）与高级设置内的脚本能力（§6.6）；实施阶段据此调整（§10）

## 0. 需求对照

| # | 用户需求 | 本方案对应章节 |
|---|---|---|
| 1 | 接入方式分为：不接入、原厂协议、自定义设备（电台除外） | §3、§4.1、§8 |
| 2 | 不接入时不显示其他设置（席位选择除外） | §8.2、§8.3 |
| 3 | 原厂协议显示厂商/型号，按型号支持方式显示设置 | §4.4、§4A、§8.2 |
| 4 | 自定义设备选协议，显示对应必填项 | §4.3、§5、§8.2 |
| 5 | 电台接入方式为 N1MM / HRD / DXLog.net / TR4W 报文 | §4.2、§9 |

同时覆盖用户额外要求：

- 设备数据模型怎么改、旧配置怎么迁移：§3
- 每类设备 / 每种接入方式的字段表：§4
- 原厂协议第三来源（Hamlib）究竟支持哪些型号：§4A
- 与既有《官方设备 JSON 协议》是否冲突：§4B
- 切换器 / 矩阵的射频端口数（原厂只读生成、自定义可填几进几出）：§4C
- 各协议必填设置项清单（含本地 COM 直连）：§5
- 字段绑定与命令转换执行链路：§6、§7
- 后端如何真正下发控制：§7
- 前端表单分支渲染与联动：§8
- 分阶段实施顺序和风险点：§10、§12

---

## 1. 现状盘点

### 1.1 已有能力

| 层 | 现状 | 关键位置 |
|---|---|---|
| 设备表 | 单表 `devices`，`config_json` 按类型白名单保存属性；`access_mode` 只有 auto/manual | `lib/storage/devices-sql.js`、`lib/devices/model.js` |
| 设备类型 | radio、amp、swr、rotator、switch、matrix、tower、bpf、antenna、combiner、serial、camera | `lib/devices/rf.js`、`public/js/pages/devices-page.mjs` |
| 原厂协议 | 功放/旋转器/切换器已有「品牌 → 型号 → 协议 → 字段」描述表 | `amp-models.js`、`rotator-models.js`、`switch-models.js` |
| 控制链 | 统一 `POST /api/devices/:id/command`，经席位、租约、互锁、幂等后由 transport 下发 | `lib/devices/commands.js`、`lib/devices/service.js` |
| 传输实现 | rotctld/GS-232、MQTT 功放/切换器、继电器 HTTP、TCP/UDP 切换器、串口服务器寻址 | `rotator-link.js`、`amp-link.js`、`switch-link.js`、`relay.js`、`control.js` |
| 电台 | 只收 N1MM 兼容 UDP 报文，席位由 ComputerName/StationName + RadioName 派生；已能解析 N1MM/TR4W/DXLog/HRD 四家字段差异 | `lib/qsos/n1mm.js`、`coexist.js`、`seat-identity.js`、`ownership.js` |
| 前端 | 设备页为字符串模板 + 事件委托；已有型号切换局部重绘、手动模式字段收起 | `public/js/pages/devices-page.mjs` |

### 1.2 主要缺口

1. 没有「接入方式」这一层：是否接设备、接原厂协议还是自定义协议，用户无法选择；现有 `access_mode` 只表达自动/手动。
2. 现有自定义能力是碎片化的：继电器 HTTP、通用 MQTT 功放、继电器板切换器各自写死一套，不能由用户定义字段和命令。
3. 自定义设备没有字段表、没有字段绑定、没有通用协议适配层，无法覆盖 Modbus、私有 TCP/UDP、串口私有协议等。
4. 电台报文虽然能解析四家，但电台设备不能声明「我用哪家报文」，匹配仍按 N1MM 口径，容易出现选错来源、席位乱挂。
5. 前端表单没有「不接入」分支；切换接入方式时没有联动与字段保留策略。
6. 只有 `mqtt` 依赖，没有 Modbus / 本地串口库。原口径「必须避免新增原生依赖」已被决议 5 推翻，
   改为可选依赖 + 运行时降级（§5.8）。

---

## 2. 总体设计

### 2.1 两个正交概念

- **接入方式 `access_method`**：设备有没有接入、走哪种接入。取值随设备类型不同。
  - 非电台可控设备：`none` | `vendor` | `custom`
  - 电台：`n1mm` | `hrd` | `dxlog` | `tr4w`（只表达报文来源，**任何取值都不建立控制链路**，
    因为决议 1 已确认电台不做 CAT；对下游等价于「无可下发设备」）
  - 无源设备（天线/合路器/BPF）与基础设施（串口服务器）：不参与选择，固定为 `none` 或保持现状。
- **控制方式 `access_mode`**：保留现有 auto/manual 语义。
  - `access_method=none` 时强制 `manual`（只登记人工确认，不建链路）。
  - `vendor/custom` 时允许 auto 或 manual（兼容现有「设备已登记但先由人操作」的用法）。
  - 界面上仅在 vendor/custom 分支显示，none 分支隐藏。

这样既满足「不接入」的新语义，也不破坏现有手动设备。

### 2.2 分层

```
前端表单（分支渲染）
  ├─ 接入方式选择
  ├─ 原厂协议：品牌/型号/协议 + 型号字段表（复用现有 catalog；Hamlib 编号与
  │            rotctld/ampctld 代理型号同样登记在 vendor 家族，见 §4A）
  ├─ 自定义设备：协议 + 连接参数（本地 COM 或串口服务器，见 §5.8）+ 字段表 + 命令表
  └─ 电台：报文来源 + 身份字段 + 席位

数据模型
  ├─ devices.access_method      接入方式
  ├─ devices.access_json        自定义设备协议定义 / 电台报文身份
  └─ devices.config_json        原厂协议字段（沿用现有结构）

后端执行
  ├─ 校验与迁移（lib/devices/model.js、service.js）
  ├─ 字段绑定与命令转换（新 lib/devices/custom/*）
  ├─ 协议适配器（modbus / mqtt / http / tcp / udp / serial）+ ack 状态机
  │   官方设备 JSON 协议作为内置预设复用同一套适配器（冲突裁定见 §4B）
  ├─ 运行态 + 审计 + WebSocket 广播
  └─ 轮询回读（service poll tick）

电台链路
  └─ lib/loggers/* 适配器 → 统一 radioState → 席位匹配
```

---

## 3. 数据模型改造

### 3.1 新增列

在 `devices` 表增加两列（不删旧列、不改旧列）：

```sql
ALTER TABLE devices ADD COLUMN access_method TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN access_json TEXT NOT NULL DEFAULT '{}';
```

需要同步修改的位置：

| 文件 | 改动 |
|---|---|
| `lib/storage/devices-sql.js` | `CREATE_DEVICES` 加两列；`COLUMNS.devices` 加两列（启动幂等补列）；`insertDevice` / `updateDevice` 写入；`snapshotQuery` 的 device 分支选出两列，其它 UNION 分支补 `NULL`；`toDevice` 解析 |
| `lib/storage/ready-sql.js` | 无需改逻辑，`COLUMNS` 自动纳入期望列 |
| `lib/devices/model.js` | `publicDevice` 输出 `access_method` 与脱敏后的 `access`；`normalizeDevice` 校验两列 |
| `lib/devices/service.js` | 快照补 `access` 运行态；轮询补 `pollCustoms` |
| `lib/devices/commands.js` | 新命令分支 `custom` |

`access_json` 单独存而不是塞进 `config_json` 的原因：

1. 自定义字段表/命令表可能远超现有 `MAX_CONFIG=4096`；
2. 原厂协议字段与自定义协议定义的生命周期不同，分开迁移更安全；
3. 脱敏只需处理 `access_json` 一处。

建议 `MAX_ACCESS_JSON = 65536` 字节，超限报 `access-too-large`。

### 3.2 `access_json` 结构

#### A. 自定义设备

```json
{
  "protocol": "modbus-tcp",
  "connection": {
    "host": "192.168.1.50",
    "port": 502,
    "unit_id": 1,
    "timeout_ms": 2000,
    "retries": 0,
    "byte_order": "ABCD",
    "word_order": "big"
  },
  "poll_interval_ms": 2000,
  "fields": [
    {
      "id": "target_azimuth",
      "label": "目标方位",
      "data_type": "u16",
      "unit": "deg",
      "scale": 1,
      "offset": 0,
      "writable": true,
      "read": {"fc": 3, "addr": 100, "count": 1},
      "write": {"fc": 6, "addr": 100}
    },
    {
      "id": "current_azimuth",
      "label": "当前方位",
      "data_type": "u16",
      "unit": "deg",
      "scale": 0.1,
      "offset": 0,
      "writable": false,
      "read": {"fc": 3, "addr": 101, "count": 1}
    }
  ],
  "commands": [
    {
      "id": "rotate",
      "label": "转向",
      "mode": "pulse",
      "bindings": [
        {"field": "target_azimuth", "arg": "azimuth", "transform": {"clamp": [0, 359]}}
      ],
      "interlock": false
    }
  ]
}
```

#### B. 原厂协议

`access_method='vendor'` 时，协议参数仍在 `config_json`（品牌、型号、host/port、协议、凭据），`access_json` 只放可选覆盖项：

```json
{"model": "kpa500", "protocol_override": null}
```

> 这样现有型号表、`CONFIG_ALLOWED` 与前端 `configFields` 绝大部分可以复用。

#### C. 电台

```json
{
  "logger": "n1mm",
  "identity": {
    "computer": "DESKTOP-01",
    "radio_name": "IC-7610",
    "station_name": "",
    "callsign": "BG7TVF",
    "radio_nr": 1
  }
}
```

兼容策略：现有 `config.computer` / `config.model` / `config.seat` 继续保留并作为 N1MM 的默认身份来源；新字段写入 `access_json.identity`，读取时以 `access_json` 优先、`config` 兜底。

#### D. 不接入

`access_json = {}`。已有 `config_json` 不删除，切回 vendor/custom 时可恢复，避免用户来回切换丢配置。

### 3.3 校验规则

`normalizeDevice` 增加：

1. **取值域**
   - 可控非电台：`none|vendor|custom`
   - 电台：`n1mm|hrd|dxlog|tr4w`
   - 无源/基础设施：只允许 `none` 或空
2. **默认值**
   - 新建设备未传：非电台 `vendor`（若该类型有型号表）否则 `custom`；电台 `n1mm`；无源 `none`。
3. **分支清空策略**
   - `none`：忽略并清空 `access_json`，但保留 `config_json`；`access_mode` 强制 `manual`
     ——实施口径：只对**可控类型**（`swr/amp/rotator/tower/switch/matrix`）生效；无源设备本身
     就没有接入通道，回填 `none` 时不动它已有的 `access_mode`，否则迁移会把既有的
     `auto` 记录改成 `manual`，违反「行为完全不变」（见 §10 Phase 0 实施记录）。
   - `vendor`：清空 `access_json` 的自定义字段/命令；保留原厂字段（未填任何覆盖项时存 `{}`）。
   - `custom`：保留原厂字段（切回不丢），但服务端只认自定义协议；必须通过自定义协议校验。
4. **自定义协议校验**
   - `protocol` 必须在 7 种白名单内；
   - 必填连接项齐全（见 §5）——**逐协议必填项在 Phase 2 的 `custom/schema.js` 深校验**，
     Phase 0 只钉住「能不能存下来」的硬边界（协议白名单、大小、id、保留边界、串口占用）；
   - `fields` ≤ 128、`commands` ≤ 64、单命令 `bindings` ≤ 8；
   - `id` 满足 `^[a-z][a-z0-9_]{0,31}$` 且唯一；
   - 命令绑定的 `field` 必须存在且 `writable=true`（`writable` 属 Phase 2；Phase 0 仅在
     声明了 `fields` 时校验绑定是否指向已声明字段，未声明字段表时无从校验）；
   - 地址/寄存器/主题/URL/模板的边界校验；
   - `access_json` 大小 ≤ 64KB。
5. **秘钥脱敏**
   - `publicDevice` 不返回 `connection.password`、`connection.token`、`headers.Authorization`、`headers.Cookie`；
   - 返回 `has_secret: true` 供前端显示「已保存，留空沿用」；
   - 实施口径：命中的秘钥键**递归置为空串 `''`**（不是 `******` 占位符），提交回来时
     `''`/`undefined`/`******` 三种都视为「未改动」，由 `restoreSecrets()` 用库里原值回填。
6. **串口唯一性**（决议 5）
   - `access_method=custom` 且 `connection.via='local'` 时，`serial_port` 在所有设备中必须唯一，
     否则 `access-serial-port-in-use`；
   - 快照 `serial_available=false` 时拒绝保存本地 COM 配置：`access-serial-unavailable`。
7. **与官方设备 JSON 协议的边界**（§4B）
   - MQTT `topic_prefix` 命中保留模式 → `access-topic-prefix-reserved`；
   - 自定义命令声明 `route.type ∈ {switch, matrix, antenna}` → `access-route-type-reserved`；
   - 自定义 HTTP 目标为平台自身 origin 或 `/api/` 前缀 → `access-url-self-reference`。
8. **射频端口数**（决议 15，详见 §4C）
   - `custom` + `type ∈ {switch, matrix}`：`in_count`/`out_count` 必填 → `access-port-count-required`；
     实施口径：**缺失**时按 `switch-models.js` 的 `defaultPortCounts()` 同源默认自动补齐后保存
     （补列之后不能让存量设备保存失败），只有**显式提交**的越界值或与切换器「1 进」冲突才拒绝；
     `access-port-count-required` 留给 Phase 2 的编辑器提交路径。
   - `switch` 的 `in_count` 恒为 1 → 其他值报 `access-port-in-immutable`；
   - 超范围（switch 出 >64、matrix 进 >16 或出 >32、`in×out >256`）→ `access-port-count-too-large`；
   - `vendor` 型号已声明端口数时，手填值只标记 `port_plan.mismatch`，不覆盖型号真值。

错误码建议：`invalid-access-method`、`access-required`、`invalid-access-protocol`、`access-missing-host`、`access-missing-port`、`access-too-large`、`invalid-access-field`、`invalid-access-command`、`access-field-unbound`、`access-field-not-writable`、`access-serial-port-in-use`、`access-serial-unavailable`、`access-topic-prefix-reserved`、`access-route-type-reserved`、`access-url-self-reference`、`access-port-count-required`、`access-port-in-immutable`、`access-port-count-too-large`。

### 3.4 运行态

新增 `deviceCustom` 运行态（与 `deviceRuntime` 分开，避免遥测整帧替换把它清空）：

```js
{
  "<device_id>": {
    "online": true,
    "last_ok_ms": 1760000000000,
    "last_error": null,
    "last_error_ms": null,
    "values": {"current_azimuth": 123.4, "fwd_power": 800},
    "last_action": "rotate",
    "last_action_ms": 1760000000000
  }
}
```

- 每次成功读/写更新 `values` 与 `online`；
- 连续失败超过 `3 × poll_interval_ms` 记为离线，但不清空 `values`（界面标注 stale）；
- 删除设备、切换接入方式、修改连接参数时清空并关闭连接。

### 3.5 旧配置迁移

#### 列迁移

沿用现有启动迁移：`devices-sql.js` 的 `COLUMNS` 加列 → `ready-sql.js` 在启动时 `PRAGMA table_info` → 缺列 `ALTER TABLE`。旧库无需手工操作。

#### 数据回填（一次性、幂等）

原定在 `lib/devices/service.js` 启动恢复附近新增 `migrateAccessMethods(devices)`；
实施落点改为**推导与写库分离**，与既有塔种子迁移同一条链（Phase 0 实施记录）：

- `access.backfillPlan(rows)`（`lib/devices/access.js`）：只挑 `access_method=''` 的行，
  按下面的表逐台推导，返回 `{items, written, skipped, failed, failedIds}`；
- `storage.devices.accessBackfillUpdates(items)`：生成 `UPDATE ... WHERE id=? AND access_method=''`
  的幂等语句（只写两列，**不动 `updated_ts`**）；
- `flow.json` 的 device 种子链（`dxdev0000000090..93`）在一次 batch exec 里跑完
  「塔配置下沉 + 接入方式回填」，成功/失败都进 `dx.log('devices','info', ...)`，不静默；
- 读路径 `service.splitRows()` 用同一个 `inferLegacy()` 兜底，回填失败或旧库未补列时
  行为与回填完成一致。

| 现有形状 | 判定 | 回填 `access_method` | 回填 `access_json` | `access_mode` |
|---|---|---|---|---|
| radio | `type='radio'` | `n1mm` | `{"logger":"n1mm","identity":{computer,radio_name,seat}}` | 保持 |
| amp 有型号 | `ampModels.resolve(brand, model)` 命中（`model` 非 `other`） | `vendor` | `{}` | 保持 |
| amp 通用 MQTT | 其余 amp（含无品牌、型号不在表内） | `custom` | `{}`（走 legacy fallback） | 保持 |
| rotator 有型号/通用 | `type='rotator'` | `vendor` | `{}` | 保持 |
| switch/matrix 有型号 | `resolve(type, brand, model)` 命中且非 `relay-board`（型号按类型收敛，switch/matrix 不串型） | `vendor` | `{}` | 保持 |
| switch/matrix 继电器板 | 其余 | `custom` | `{}`（走 legacy fallback） | 保持 |
| tower | `type='tower'` | `custom` | `{}`（走 legacy fallback） | 保持 |
| swr | `type='swr'` | `custom` | `{}`（report-only） | 保持 |
| camera | `type='camera'` | 保持空（本次不改） | `{}` | 保持 |
| bpf / antenna / combiner | 无源 | `none` | `{}` | 保持（见 §3.3 第 3 条实施口径） |
| serial | 基础设施 | 空（界面不显示选择器） | `{}` | 保持 |

**legacy fallback**：当 `access_method='custom'` 且 `access_json.protocol` 为空时，服务端继续走现有实现：

- amp → `amp-link` 的 MQTT / 串口 / rfkit-http；
- switch/matrix/tower → `relay` 或 `switch-link`；
- swr → 现有上报接口。

这样迁移后行为完全不变，用户之后再逐步把设备改成自定义字段。

#### 回滚

- 新列保留，旧代码不读即可；
- `access_method` 为空时全部按旧逻辑；
- 不删除任何旧配置，不做破坏性列变更。

### 3.6 快照 DTO

`publicDevice` 增加：

```json
{
  "access_method": "custom",
  "access": {
    "protocol": "modbus-tcp",
    "connection": {"host": "192.168.1.50", "port": 502, "unit_id": 1},
    "poll_interval_ms": 2000,
    "fields": [],
    "commands": [],
    "has_secret": true
  },
  "access_mode": "auto"
}
```

`snapshot()` 增加：

- `custom: {device_id: {online, values, last_ok, last_error}}`；
- `logger_sources`：当前活跃的报文来源与身份候选，供电台表单使用（见 §9）。

---

## 4. 每类设备 / 每种接入方式的字段表

### 4.1 类型 × 接入方式矩阵

| 设备类型 | 不接入 | 原厂协议 | 自定义设备 | 说明 |
|---|---|---|---|---|
| radio 电台 | — | — | — | 四种报文来源：N1MM / HRD / DXLog / TR4W |
| amp 功放 | ✓ | ✓ | ✓ | 原厂用现有 `amp-models` |
| swr 驻波表 | ✓ | 二期 | ✓ | 当前无型号表，先走自定义只读 |
| rotator 旋转器 | ✓ | ✓ | ✓ | 原厂用 `rotator-models` |
| switch 切换器 | ✓ | ✓ | ✓ | 原厂用 `switch-models` |
| matrix 矩阵 | ✓ | ✓ | ✓ | 原厂用 `switch-models` |
| tower 升降塔 | ✓ | 二期 | ✓ | 先走自定义/继电器 |
| bpf 滤波器 | 固定不接入 | — | — | 无控制口，仅波段属性 |
| antenna 天线 | 固定不接入 | — | — | 无源 |
| combiner 合路器 | 固定不接入 | — | — | 无源 |
| serial 串口服务器 | 不显示选择器 | — | — | 作为自定义串口协议的上游端点 |
| camera 摄像头 | 本次保持现状 | — | — | 现有 onvif/snapshot/rtsp；决议 3：不纳入本次改动 |

> 「不接入」不是删除设备：拓扑、RF 端口、席位、波段属性都保留，只是不建立任何通信链路，控制按钮变为人工确认或隐藏。

### 4.2 电台四种报文

#### 共同字段（所有方法都有）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `seat` 席位 | 1–99 或留空 | 否 | 留空由 seatPlan 自动新建；多台电台可同席位 |
| `identity.station_name` | text | 否 | 站点/计算机标识，用于匹配报文 |
| `identity.callsign` | text | 否 | 本台呼号，HRD/部分 DXLog 报文用 |
| `identity.radio_nr` | 1–4 | 否 | 电台号，默认 1 |
| `listen_ports` | 只读 | — | 来自 flow.json 的 UDP 端口，界面只展示 |

#### N1MM

| 字段 | 类型 | 必填 | 匹配口径 |
|---|---|---|---|
| `identity.computer` | 下拉（来自实时候选） | 建议 | ComputerName / StationName |
| `identity.radio_name` | 下拉（来自实时候选） | 建议 | RadioName |
| `identity.radio_nr` | 1–4 | 否 | RadioNr |

报文：`RadioInfo`、`ContactInfo`、`Score`。可提供连续频率/模式/发射状态。

#### DXLog.net

| 字段 | 类型 | 必填 | 匹配口径 |
|---|---|---|---|
| `identity.station_name` | text | 建议 | `StationName` / `Station` |
| `identity.radio_name` | text | 否 | `RadioName` |
| `identity.radio_nr` | 1–4 | 建议 | `RadioNr` |

报文：DXLog 的 N1MM 兼容 UDP（`Options → Broadcast` + `Use N1MM QSO format`），字段差异已在 `logger-compat.test.js` 覆盖。可提供 RadioInfo。

#### TR4W

| 字段 | 类型 | 必填 | 匹配口径 |
|---|---|---|---|
| `identity.station_name` | text | 建议 | `StationName` |
| `identity.radio_nr` | 1–4 | 建议 | `RadioNr` |
| `identity.radio_name` | text | 否 | `RadioName` |

报文：TR4W 的 `UDP BROADCAST CONTACT INFO` / RadioInfo（N1MM 兼容 XML），已在 `logger-compat.test.js` 覆盖。

#### HRD Logbook

| 字段 | 类型 | 必填 | 匹配口径 |
|---|---|---|---|
| `identity.callsign` | text | 建议 | `station_callsign` / `mycall` |
| `identity.operator` | text | 否 | `operator` |
| `identity.radio_nr` | 1–4 | 否 | 默认 1 |

报文：HRD `QSO Forwarding` 的 N1MM 兼容 UDP（可设 12060）。**能力限制**：HRD 转发以 QSO 记录为主，通常没有连续 `RadioInfo`，因此频率/模式按最近一条 QSO 更新，PTT/实时 VFO 可能为空。界面必须明确提示，不能假装有实时状态。

#### 来源选择的作用

- 每个电台设备只接受 `access_method` 对应谱系的报文；
- `radioStates` 仍按席位键统一存放，但 `ownership.seatForRadio` 增加来源过滤；
- 未收到匹配报文时，该电台显示「等待 <来源> 报文」，而不是错误地挂到别家日志的席位上；
- 多日志共存仍由 `coexist.js` 仲裁，设备级选择不改变仲裁规则。

### 4.3 自定义设备通用字段表

自定义设备内核提供一套**字段模板**。用户选「自定义设备」时，按设备类型预填下列字段；可增删改，但字段 id 语义固定，便于控制面板与模板复用。

#### 通用字段属性

| 属性 | 说明 |
|---|---|
| `id` | 字段键，`^[a-z][a-z0-9_]{0,31}$`，设备内唯一 |
| `label` | 显示名（可直接写中文） |
| `data_type` | `bool` / `u8` / `i16` / `u16` / `i32` / `u32` / `f32` / `string` / `enum` / `bits` |
| `unit` | 显示单位，如 `deg`、`W`、`Hz`、`°C` |
| `scale` / `offset` | 工程值 = 原始值 × scale + offset |
| `writable` | 是否允许写 |
| `enum` | `data_type=enum` 时的值映射 |
| `read` | 读映射（随协议不同） |
| `write` | 写映射（随协议不同） |
| `stale_ms` | 超过该时间未更新标 stale |

#### 各设备类型模板字段

**amp 功放**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `pa_on` | 功放开关 | bool | RW | 必填控制项 |
| `operate` | 工作/待机 | bool | RW | 可选 |
| `band` | 波段 | enum | RW | 可选 |
| `freq` | 工作频率 | u32 Hz | R | |
| `fwd_power` | 正向功率 | f32 W | R | |
| `swr` | 驻波比 | f32 | R | |
| `temp` | 温度 | f32 °C | R | |
| `alarm` | 告警位 | bits | R | |
| `tune` | 调谐 | bool | RW | 可选，脉冲语义 |

默认命令：`pa_on`、`pa_off`、`operate`、`standby`、`tune`、`clear_alarm`。

**rotator 旋转器**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `target_azimuth` | 目标方位 | u16/f32 | RW | 0–359 |
| `current_azimuth` | 当前方位 | u16/f32 | R | scale 可设 0.1 |
| `moving` | 运动中 | bool | R | |
| `stop` | 停止 | bool | RW | 脉冲语义 |
| `limit_cw` / `limit_ccw` | 限位 | bool | R | 可选 |

默认命令：`rotate`（绑定 `target_azimuth`，参数 `azimuth`）、`stop`。

**switch 切换器**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `selected_out` | 当前出口 | u8 | RW | 1–N |
| `position` | 回读位置 | u8 | R | 可选 |
| `band` | 当前波段 | enum | R | 可选 |

默认命令：`select`（绑定 `selected_out`，参数 `outlet`）。

**matrix 矩阵**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `selected_in` | 输入 | u8 | RW | 1–N |
| `selected_out` | 输出 | u8 | RW | 1–M |
| `route` | 当前路由 | string | R | 如 `in1:out3` |
| `crosspoint` | 交叉点 | bool | RW | 可选 |

默认命令：`select`（同时绑定 `selected_in` 与 `selected_out`，参数 `in` / `out`）。

**tower 升降塔**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `up_cmd` | 上升 | bool | RW | 按住/脉冲 |
| `down_cmd` | 下降 | bool | RW | 按住/脉冲 |
| `stop` | 停止 | bool | RW | 可选 |
| `limit_up` | 上限位 | bool | R | |
| `limit_down` | 下限位 | bool | R | |
| `moving` | 运动中 | bool | R | |

默认命令：`tower_up`、`tower_down`、`tower_stop`；沿用现有「按住运行 + 心跳」语义，自定义协议侧用 `mode: hold|pulse` 区分。

**swr 驻波表**

| 字段 id | 名称 | 类型 | 读写 | 说明 |
|---|---|---|---|---|
| `fwd_power` | 正向功率 | f32 W | R | |
| `swr` | 驻波比 | f32 | R | |
| `freq` | 频率 | u32 Hz | R | 可选 |
| `tx_active` | 发射中 | bool | R | 可选，用于互锁提示 |

**radio 电台（只读）**

| 字段 id | 名称 | 类型 | 读写 |
|---|---|---|---|
| `freq` | 频率 | u32 Hz | R |
| `tx_freq` | 发射频率 | u32 Hz | R |
| `mode` | 模式 | string | R |
| `is_tx` | 发射中 | bool | R |
| `operator` | 操作员 | string | R |
| `station_callsign` | 台站呼号 | string | R |
| `radio_name` | 电台名 | string | R |
| `radio_nr` | 电台号 | u8 | R |

> 电台只做状态接入，不做 CAT 下发（决议 1，见 §14）。

**bpf 滤波器（可选二期）**

| 字段 id | 名称 | 类型 | 读写 |
|---|---|---|---|
| `selected_band` | 选中波段 | enum | RW |
| `bypass` | 旁路 | bool | RW |

**camera 摄像头（本次不改）**

保持现有 `brand/model/protocol/host/snapshot_url/stream_url`，不进入自定义字段内核。

### 4.4 原厂协议字段（复用型号表）

现有描述表已包含「型号 → 协议 → 字段 → 控制项 → 状态项」，本次只补两类元数据：

1. **支持等级 `support_level`**（型号表的内部元数据，**界面不显示**）
   - `official`：厂商公开协议/官方软件逆向；
   - `community`：论坛/社区方案；
   - `hamlib`：Hamlib 有后端，本平台经 `rotctld`/`ampctld` 代理（电台 CAT 不在范围，见 §4A、决议 1）；
   - `unverified`：已登记但未在真机验证。

   只用于型号表维护、筛选与测试断言（`tests/hamlib-catalog.test.js`），不在前端渲染徽标、
   不显示「未在本平台验证」提示（决议 12）：型号进了下拉就按可用对待，控制面板照常下发（决议 13）。

2. **协议必填项声明**
   - 现有 `fields[].required` 已能表达；
   - 增加 `defaults` 与 `protocols`（旋转器已有），切换型号时保留已填地址、只改协议默认值；
   - 切换型号导致字段集合变化时，旧值保留在 `config_json`，但界面只提交当前型号显示的字段（现有行为）。

型号表不需要重写，新增型号仍是「加一条定义」。

---

## 4A. Hamlib 支持范围与型号清单（原厂协议的第三个来源）

> 核查依据：Hamlib master 分支快照（提交 `92a0b5d`，2026-10-16），逐文件读取
> `include/hamlib/rotlist.h`、`include/hamlib/amplist.h`、`include/hamlib/riglist.h`、
> `rotators/*/*.c`、`amplifiers/*/*.c`、`tests/rotctld.c`、`tests/ampctld.c`。
> 型号编号 = 后端族号 × 100 + 型号序号（`ROT_MAKE_MODEL`）。

### 4A.1 三类设备的支持规模

| Hamlib 类别 | 工具 / 守护进程 | 默认 TCP 端口 | 型号规模 | 本项目是否使用 |
|---|---|---|---|---|
| 收发信机 rig | `rigctl` / `rigctld` | 4532 | 1235 个 `RIG_MODEL_*`、70+ 后端 | **否**（决议 1：电台不做 CAT，只收 N1MM 系报文） |
| 天线旋转器 rot | `rotctl` / `rotctld` | 4533 | 60 个 `ROT_MODEL_*`、28 个后端 | **是**（原厂协议主战场） |
| 功放 amp | `ampctl` / `ampctld` | 4531（多实例官方建议降序奇数 4529/4527…） | 5 个 `AMP_MODEL_*`、4 个真实后端 | **是**（仅补 Expert 等自有表缺失机型） |
| 切换器 / 矩阵 / 塔 / BPF / 驻波表 | — | — | **无任何后端** | 只能用自有型号表 + 官方设备 JSON 协议 |

关键结论：**Hamlib 不能替代我们的天线切换器/矩阵/塔/BPF/驻波表型号表**。唯一沾边的
`ROT_MODEL_ARRAYSOLUTIONS_SAL_12_20_30 = 32701`，其族号 `ROT_ARRAYSOLUTIONS 327` 在源码里带注释
「Adjust value when implemented」，即**只有宏、没有后端实现**，不可登记为可选型号。
功放侧 Hamlib 只有 4 款真实机型，覆盖面远小于现有 `amp-models.js`（ACOM、Elecraft、国赫 MQTT、
SPE、OM Power、RF-KIT HTTP），因此功放仍以自有型号表为准。

### 4A.2 旋转器型号清单（HF/竞赛相关）

图例：`原生` = Node 里直接实现线缆协议；`rotctld 代理` = 用户自行启动
`rotctld -m <ID> -r COMx`，平台仍只说 rotctld 协议；`不登记` = 与短波竞赛台无关。

| Hamlib 型号 | 模型 ID | 后端 | 物理层 | 本项目处理 |
|---|---|---|---|---|
| Yaesu GS-232A | 601 | `gs232a` | RS-232 | 原生（现有 `gs232`）+ rotctld 代理 |
| Yaesu GS-232（通用） | 602 | `gs232a` | RS-232 | 原生 |
| Yaesu GS-232B | 603 | `gs232a` | RS-232 | **新增原生候选**（决议 5 允许本地 COM 直读后成本很低） |
| GS-232A/B 方位 / 俯仰分解 | 609 / 610 / 611 / 612 | `gs232a` | RS-232 | 只取方位；俯仰在字段表标 `unsupported` |
| F1TETRACKER | 401 | `rotorez` | RS-232 | rotctld 代理（开源固件，论坛方案来源） |
| Rotor Card / DCU | 402 / 403 | `rotorez` | RS-232 | DCU 原生候选；Rotor Card 不登记 |
| Simple Rotors ERC | 404 | `rotorez` | RS-232 | 原生（现有 `erc`） |
| Green Heron RT21 | 405 | `rotorez` | RS-232 | 原生（现有 greenheron RT21） |
| Green Heron DCU / Yaesu 版 | 406 | `rotorez` | RS-232 | 现有 `greenheron` DCU 条目对齐该 ID |
| LL275 / LL275 带控制器 | 407 / 408 | `rotorez` | RS-232 | 不登记 |
| EasyComm I / II | 201 / 202 | `easycomm` | RS-232 **或 TCP** | rotctld 代理优先（命令集含状态位，原生成本高于收益） |
| EasyComm ASC 命令 / 状态 | 204 / 206 | `easycomm` | RS-232 | 同上 |
| MEJ DCU / CU | 886 / 887 | `easycomm` | RS-232 | 同上 |
| M2 RC2800 / Full / RC3800 / Master | 1001 / 1002 / 1003 / 1004 | `m2` | TCP | 原生（现有 m2），登记 Hamlib ID 备查 |
| SPID UP14 / MD362 / MD5 | 901 / 902 / 903 | `spid` | TCP | 原生候选（现无条目） |
| Prosistel P1014A / P1014 / AZEQ / AZEL | 1701 / 1702 / 1703 / 1704 | `prosistel` | TCP | 原生（现有 prosistel）；`0..1000` 角度换算照抄 Hamlib |
| Fox Delta Delta / Full / Master | 1801 / 1802 / 1803 | `foxdelta` | TCP | 原生候选（与 m2 同族帧） |
| Ars Systems RCI-1 / RCI-1201 | 1101 / 1102 | `ars` | UDP/TCP | 原生候选 |
| FodTrack / Full / Master | 1202 / 1203 / 1204 | `fodtrack` | RS-232 | rotctld 代理 |
| Sartek ST2 / SPY / SPX | 1501 / 1502 / 1503 | `sartek` | RS-232 | rotctld 代理 |
| Satel DTD / AZ / EL / AZEL | 1602 / 1603 / 1604 | `satel` | TCP | 不登记（卫星跟踪） |
| Eth6（Ethernet 6） | 2101 | `ether6` | TCP | 原生候选（业余常用网络旋转器控制器） |
| AMSAT IF-100 | 501 | `amsat` | RS-232 | 不登记（卫星多普勒） |
| Heathkit HD1780 | 701 | `heathkit` | RS-232 | 不登记（古董） |
| Kit PCRotors | 3001 | `kit` | RS-232 | rotctld 代理（DIY 论坛方案） |
| CncTrk（Arduino） | 3101 | `cnctrk` | RS-232 | rotctld 代理 |
| grblTRK / azimuth / elevation | 3301 / 3302 / 3303 | `grbltrk` | RS-232 | rotctld 代理（GRBL 类 DIY） |
| Yaesu G-5500 / G-2800 | 20001 / 20002 | `yaesu` | RS-232 | 原生候选（市面量大，帧格式与 GS-232 不同） |
| Array Systems ASPIN2 | 3201 | `arraysystems` | RS-232 | rotctld 代理 |
| Array Solutions SAL-12/20/30 | 32701 | （未实现） | — | **不登记**，源码仅占位 |
| WebNet 服务器 | 3202 | `webnet` | TCP | 不登记（智能家居） |
| Dish DishesPro / EuroStar | 2001–2004 | `dishes` | RS-232 | 不登记（卫星锅） |
| SDRTRK USB / IP | 1901 / 1902 | `sdrtracker` | USB/TCP | 不登记 |
| Fifides USB / RS232 / IP / RS485 / Bus | 3401–3405 | `fifides` | 多种 | 不登记（专业测向阵列） |
| PST rotator 本地代理 / NETROTCTL | 301 / 302 | `dummy` | 共享内存 / TCP | 302 仅作「转发远端 rotctld」说明，不单独登记 |
| Dummy / NET / TEST | 1 / 2 / 100000 | `dummy` | — | 仅诊断用，不进下拉 |

完整 60 条以 `include/hamlib/rotlist.h` 为准；上表已排除卫星/专业阵列条目。落地时把 ID 写进
`hamlib_model` 字段，方便与 `rotctld -m` 对齐。

### 4A.3 功放型号清单

| Hamlib 型号 | 模型 ID | 后端 | 物理层 | 本项目处理 |
|---|---|---|---|---|
| DUMMY / NETAMPCTL | 1 / 2 | `dummy` | 内存 / TCP 4531 | 诊断、转发，不进下拉 |
| Elecraft KPA1500 | 201 | `elektroid` | RS-232 | 与现有 `elecraft-ascii`（KPA500）并存，优先原生 |
| Gemini DX1200 | 301 | `gemini` | RS-232 | `ampctld` 代理候选 |
| Expert Linear 13K-FA / 15K-FA / 2K-FA | 401 / 402 / 403 | `expert` | TCP | **本次唯一有价值的补充**：现有型号表没有 Expert |

### 4A.4 落地路径与数据模型增量

原厂协议（`access_method='vendor'`）在既有 `config_json` 白名单增加三个可选键，
用于登记「Hamlib 有后端、我们暂未原生实现」的型号：

```js
// CONFIG_ALLOWED.rotator 追加：'hamlib_model', 'hamlib_backend', 'link_access'
// CONFIG_ALLOWED.amp     追加：'hamlib_model', 'hamlib_backend'
{
  brand: 'yaesu',
  model: 'gs-232b',
  protocol: 'gs232b',      // 原生实现时由型号表给出
  hamlib_model: 603,       // 仅作对照编号
  link_access: 'local'     // local 原生 COM | serial_server 透传 | tcp 网络
}
```

- **不引入 Hamlib 本体**：不链接 C 库、不做 FFI、不由本平台拉起 `rotctld`/`ampctld`。
  代理模式下设备页只做三件事：显示命令行示例（`rotctld -m 603 -r COM5 -t 4533`）、
  让用户填 rotctld 的 host/port、用现有 `rotctld` 传输发 `*ID?` 联调。
- 型号表 `support_level` 沿用 §4.4 的四值（`official` / `community` / `hamlib` / `unverified`），
  不另立分类；`hamlib` 即「仅 Hamlib 有后端，本平台经代理」。该值**只做内部标记**，
  前端不显示徽标、控制面板不加「未在本平台验证」标注（决议 12），代理型号照常在面板直接下发（决议 13）。
- Hamlib 型号 ID 是对外承诺稳定编号，可长期存库；后端目录名（`gs232a`、`rotorez`）
  只作提示文本，不参与校验。
- 端口口径固定：`rigctld 4532`、`rotctld 4533`、`ampctld 4531`；同机多实例按官方建议
  用降序奇数，写进帮助文本。

---

## 4B. 与《DX-Compass 官方设备 JSON 协议》的冲突核查

对照 `docs/dx-compass-official-device-json-protocol.md`（草案 v0.1，A 档 MQTT / B 档 HTTP，
覆盖 切换器 / 矩阵 / 塔 / 带通 / 驻波表 五类，§1.1 明确**不含**电台、旋转器、功放）与本次
「自定义设备」七协议。结论：**没有语义冲突，但有 7 处必须划清的边界**。

| # | 冲突点 | 事实 | 裁定规则 |
|---|---|---|---|
| 1 | 命令 `route.type` 撞车 | 官方协议把 `switch/matrix/tower/bpf/swr` 的命令映射到平台既有 `route/select/tower_hold/amp_set` 路由 | 自定义设备命令**一律** `type='custom'` + `route:{domain:'custom', command_id}`；保存时拒绝自定义设备声明 `switch/matrix/antenna` 路由（新错误码 `access.route.type_reserved`），官方设备保留原语义 |
| 2 | MQTT 主题命名空间 | 官方 A 档保留 `<type>/device/<device_id>/<action>`；功放链路**已在生产**使用 `amplifier/device/<id>/json_command`、`/status`、`/heartbeat`（[amp-link.js](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/amp-link.js#L10)） | 自定义 MQTT 的 `topic_prefix` 命中 `^(switch\|matrix\|tower\|bpf\|swr\|amplifier\|rotator\|radio)/device(/\|$)` 报错 `access.topic_prefix.reserved`；前缀必须 ≥2 段 |
| 3 | 在线判定口径 | 官方 A 档以 `retain=1` + LWT `/status` 为准，不看 heartbeat；自定义设备通常只能靠 heartbeat 或平台轮询 | `access_json.presence.mode = 'lwt' \| 'heartbeat' \| 'poll'`：官方预设取 `lwt`，自定义默认 `heartbeat`；快照与诊断面板显示生效判定方式 |
| 4 | ack / msg_id / seq 幂等 | 官方有 `json_ack` 状态机（`pending` 15s、超时只标失败不重发、`msg_id` 幂等）；自定义内核「发出即完成」 | 自定义新增可选 `ack:{topic, match:'msg_id', timeout_ms}`，未配置不等待；官方预设复用**同一套** ack 实现，避免出现两个 MQTT 客户端 |
| 5 | 轮询方向 | 官方设备主动推 heartbeat/status，平台不应轮询；`pollCustoms` 是平台主动读 | `presence.mode` 为 `lwt`/`heartbeat` 时轮询默认关闭，除非字段表显式声明可读，防止向官方设备发未定义请求 |
| 6 | B 档 HTTP 方向相反 | 官方 B 档是**设备调用平台**：`POST /api/devices/:id/command`、`POST /api/devices/report`、`POST /api/devices/tx`、`GET /api/devices`（平台已实现）；自定义 HTTP/REST 是**平台调用设备** | 「通信协议」下拉不含「官方 B 档」；它属于 `access_method='vendor'` 的型号条目（`protocol='dx-json-inbound'`），帮助文本写明方向；自定义 HTTP/REST 表单顶部固定提示「本平台主动请求设备」 |
| 7 | 自定义 HTTP 回打本机 API | 自定义 `http.url` 可填 `http://127.0.0.1:1880/api/devices/...`，与官方 B 档接口形成环路并绕过 `commands.execute` 之外的校验 | SSRF 规则追加：禁止目标为平台自身 origin 及 `/api/` 前缀（新错误码 `access.url.self_reference`） |

补充结论（利好实施顺序）：官方 JSON 协议五类设备的字段表与命令表，恰好是「自定义设备内核」的
一份**内置预设包**。因此把官方协议实现为 `lib/devices/custom/presets/dx-json-*.js`（vendor 家族），
跑在同一套 MQTT/HTTP 传输与 ack 状态机上——既不开第二条链路，也顺带把评审稿里 G1–G10
（订阅、ack、seq 去重、LWT 在线、schema 校验、离线处理、诊断面板、文档）真正落地。

---

## 4C. 切换器 / 矩阵的射频端口数（决议 15）

端口数（几进几出）不是新数据：`config_json.in_count` / `out_count` 与
`switchModels.portPlanFor()` 已存在（`lib/devices/switch-models.js` L352），读层已把结果
挂到 `device.port_plan`，形状 `{source:'model'|'manual', in, out, mismatch}`。
本节只是把它纳入「接入方式」分支语义，不新增列。

| 接入方式 | 端口数来源 | 界面 | 后端行为 |
|---|---|---|---|
| `vendor` | 型号表 `definition.ports.in/out`（现有 `source:'model'` 分支） | **只读**展示「4 进 8 出」，不给输入框；仅当型号未声明端口数时才降级为手填 | `portPlanFor()` 逻辑不变：手填值与型号不符时不改写配置，只置 `mismatch:true` 供诊断说明 |
| `custom` | 用户填写 `in_count` / `out_count` | **可编辑**：矩阵给「几进」「几出」两个输入框；切换器固定 1 进，只填「几出」 | 无型号 → `plan=null` → `source:'manual'`，直接采用 `in_count/out_count` |
| `none` | — | 不显示 | 端口计划不参与控制与拓扑 |

字段与校验：

- 存放位置仍在 `config_json`（`CONFIG_ALLOWED.switch` / `.matrix` 已含 `in_count`、`out_count`）；
  `access_json.connection` 只放协议连接参数，**不重复存端口数**，避免两处真值。
- 必填：`access_method='custom'` 且 `type ∈ {switch, matrix}` 时 `in_count`、`out_count` 必填，
  缺失报 `access-port-count-required`。
- 取值域：`switch` 的 `in_count` 恒为 1（提交其他值报 `access-port-in-immutable`）、
  `out_count ∈ [1,64]`；`matrix` 的 `in_count ∈ [1,16]`、`out_count ∈ [1,32]`，
  且 `in×out ≤ 256`，超限报 `access-port-count-too-large`。
- 命令绑定区间：`outlet` / `port` / `channel` 类参数必须携带
  `{"range":[1, out_count]}` 或 `{"range":[1, in_count]}`，`commands.execute` 下发前按当前
  `port_plan` 做区间校验，越界报 `invalid-command-param`。
- 端口键名沿用 `outputPortKey()`：`switch → ant<N>`、`matrix → out<N>`，vendor/custom 不分裂成两套命名。
- 联动：RF 链路编辑、拓扑着色、`switchStatus` 回读位图长度一律以 `port_plan` 为准；
  custom 修改端口数后清空该设备 `deviceRuntime.switch` 位图并触发一次回读，防止旧位图长度错位。
- 迁移：存量继电器板/通用切换器若已填 `in_count/out_count` 就直接生效；缺失时按
  `defaultPortCounts()` 的同源 `GENERIC[type].defaults` 回填，并标记 `port_plan.source='manual'`。
- 型号表约束：vendor 型号条目**必须**声明 `ports:{in,out}`；缺失算型号表缺陷，由测试拦住，
  而不是退回让用户手填。

---

## 5. 各协议必填设置项清单

### 5.1 Modbus TCP

| 设置项 | 类型 | 必填 | 默认 | 校验 |
|---|---|---|---|---|
| `host` | text | 是 | — | 非空，≤100 |
| `port` | int | 是 | 502 | 1–65535 |
| `unit_id` | int | 是 | 1 | 1–247 |
| `timeout_ms` | int | 否 | 2000 | 200–10000 |
| `retries` | int | 否 | 0 | 0–3 |
| `byte_order` | enum | 否 | `ABCD` | `ABCD/BADC/CDAB/DCBA` |
| `word_order` | enum | 否 | `big` | `big/little` |
| `poll_interval_ms` | int | 否 | 2000 | 500–60000 |
| `max_read_registers` | int | 否 | 125 | 1–125 |

字段级必填：`read.fc`（1/2/3/4）、`read.addr`、`read.count`；可写字段还需 `write.fc`（5/6/15/16）与 `write.addr`。

### 5.2 Modbus RTU

| 设置项 | 类型 | 必填 | 默认 | 校验 |
|---|---|---|---|---|
| `via` | enum | 是 | `serial_server` | `serial_server` 直连串口服务器 IP / `serial_bound` 绑定串口服务器设备 / `local` 本地 COM（§5.8） |
| `host` | text | 是* | — | `via=serial_server` 时为串口服务器地址 |
| `port` | int | 是* | — | 1–65535 |
| `unit_id` | int | 是 | 1 | 1–247 |
| `baud` | enum | 是 | 9600 | 1200–921600 |
| `data_bits` | enum | 是 | 8 | 5–8 |
| `stop_bits` | enum | 是 | 1 | 1/2 |
| `parity` | enum | 是 | none | none/even/odd |
| `timeout_ms` | int | 否 | 2000 | 200–10000 |
| `inter_frame_ms` | int | 否 | 30 | 10–500 |
| `retries` | int | 否 | 0 | 0–3 |
| `byte_order` | enum | 否 | `ABCD` | 同上 |

三种寻址二选一且必须完整：`serial_server`（填 host/port）、`serial_bound`（填 `serial_device_id` + `serial_port`，从该串口服务器设备继承 host/port/baud/data_bits/stop_bits/parity）、`local`（填 §5.8 的串口参数）。RTU 帧本身与物理层无关，同一套 `modbus.js` PDU 代码复用，只是收发端换成 `serialport`。

### 5.3 串口服务器透传

| 设置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | text | 是 | — | 串口服务器 IP |
| `port` | int | 是 | — | TCP 端口 |
| `baud` | enum | 是 | 9600 | 服务器串口参数 |
| `data_bits` / `stop_bits` / `parity` | enum | 是 | 8/1/none | |
| `encoding` | enum | 是 | `ascii` | `ascii/hex` |
| `terminator` | enum | 否 | `none` | `none/CR/LF/CRLF` |
| `timeout_ms` | int | 否 | 2000 | |
| `poll_interval_ms` | int | 否 | 5000 | |

字段级必填：`read.request`（请求帧模板）、`read.response`（正则/前缀）；命令级必填：`write.frame`。

### 5.4 MQTT

| 设置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | text | 是 | — | broker 地址 |
| `port` | int | 是 | 1883 | 8883 用于 TLS |
| `client_id` | text | 否 | 设备 id | ≤100 |
| `username` / `password` | text | 否 | — | 密码脱敏 |
| `tls` | bool | 否 | false | |
| `qos` | enum | 否 | 0 | 0/1/2 |
| `keepalive` | int | 否 | 60 | 10–300 |
| `topic_prefix` | text | 否 | — | 发布/订阅前缀 |
| `retain` | bool | 否 | false | 指令默认不 retain |

字段级：`state_topic`、`json_path`（可选）、`payload_template`。
命令级：`command_topic`、`payload_template`。

### 5.5 HTTP/REST

| 设置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `base_url` | text | 是 | — | 仅 http/https |
| `auth` | enum | 否 | none | none/basic/bearer |
| `username` / `password` / `token` | text | 条件 | — | auth 非 none 时 |
| `headers` | JSON | 否 | {} | ≤20 项，值脱敏 |
| `timeout_ms` | int | 否 | 2000 | 200–30000 |
| `verify_tls` | bool | 否 | true | |
| `poll_interval_ms` | int | 否 | 5000 | |
| `poll_path` | text | 否 | — | 读状态路径 |

字段级：`path`、`json_path`、`response_type`。
命令级：`method`、`path`、`body_template`、`success_status`、`success_path`。

### 5.6 私有 TCP / UDP

| 设置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `transport` | enum | 是 | tcp | tcp/udp |
| `host` | text | 是 | — | |
| `port` | int | 是 | — | |
| `local_port` | int | 否 | — | UDP 可选绑定 |
| `encoding` | enum | 是 | ascii | ascii/hex |
| `terminator` | enum | 否 | none | |
| `timeout_ms` | int | 否 | 2000 | |
| `retries` | int | 否 | 1 | 0–3 |
| `reconnect_ms` | int | 否 | 3000 | TCP 重连 |
| `expect_reply` | bool | 否 | true | UDP 是否需要应答 |

字段级：`request`、`response`（regex/前缀）。
命令级：`frame`、`expect_reply`、`success_match`。

### 5.7 通用串口私有协议

物理层两种寻址，帧编解码完全共用：经**串口服务器**（下表 `host`/`port`，详见 §5.3）或
**本地 COM 直连**（决议 5，参数见 §5.8，`connection.via='local'`）。

| 设置项 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `via` | enum | 是 | serial_server | `serial_server` / `serial_bound`（经现有 serial 设备寻址，见 §5.3）/ `local`（本地 COM，见 §5.8） |
| `host` / `port` | text/int | 是（`via≠local`） | — | 串口服务器 |
| `baud` / `data_bits` / `stop_bits` / `parity` | enum | 是 | 9600/8/1/none | |
| `encoding` | enum | 是 | hex | ascii/hex |
| `header` | hex | 否 | — | 帧头 |
| `address` | hex | 否 | — | 设备地址字节 |
| `command` | hex | 否 | — | 命令字节 |
| `length_mode` | enum | 否 | fixed | fixed/field |
| `checksum` | enum | 否 | none | none/sum8/xor8/crc16-modbus/crc16-ccitt |
| `checksum_order` | enum | 否 | little | little/big |
| `terminator` | enum | 否 | none | |
| `timeout_ms` / `retries` | int | 否 | 2000/1 | |
| `response_regex` | text | 否 | — | 解析回包 |

### 5.8 本地 COM 直连（决议 5 新增）

只支持操作系统暴露的**标准串行设备节点**：Windows `COM1…COM256`、Linux `/dev/ttyS*`（原生 UART）
与 `/dev/ttyUSB*`、`/dev/ttyACM*`（USB 转串口）。USB 转 COM 能否使用完全取决于系统内置驱动
（CH340 / CP210x / FTDI / CDC-ACM）是否给出标准 COM 口——本平台**不捆绑厂商驱动**，
检测不到就提示改用串口服务器。

| 设置项 | 类型 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|---|
| 串口 | select（可手输） | ✔ | — | 下拉来自 `SerialPort.list()`（显示 `path` + `friendlyName`/`serialNumber`）；允许手输，避免热插拔后列表为空；形如 `COM\d+` 或 `/dev/tty[A-Z]*\d+` |
| 波特率 | number | ✔ | 9600 | 300/1200/2400/4800/9600/19200/38400/57600/115200/230400/460800/921600 |
| 数据位 | select | | 8 | 5/6/7/8 |
| 校验位 | select | | none | none/even/odd |
| 停止位 | select | | 1 | 1 / 1.5 / 2 |
| 流控 | select | | none | none/rtscts/xonxoff |
| DTR / RTS 初值 | bool | | 均不拉高 | 部分继电器板 / Arduino 靠 DTR、RTS 复位，必须可调 |
| 打开方式 | select | | persistent | `persistent` 常驻（推荐）/ `per_command` 每条命令开→写→关 |
| 读超时 | number | | 1500 ms | 100–30000 |
| 帧边界 | select | | auto | `delimiter`（`\r\n`/`>`/`#`）、`length`（定长）、`silence`（静默分帧，默认 50 ms）——与 §5.3 同一套 |

约束（写进校验与帮助文本）：

- **一个串口只能绑一台设备**：新增全局唯一校验 `access.serial_port_in_use`（与 §3 新增错误码同批）。
  现有「端口占用」检查（[service.js](file:///d:/%E5%B2%91%E6%BA%AA%E5%9F%BA%E5%9C%B0/Node-Red-Contesting-Dashboard/lib/devices/service.js#L665)）
  只看 RF 拓扑端口，串口唯一性需在 `model.normalizeConfig()` 之后由 `handle('save')` 补一段全表扫描。
- 原生 COM 没有 host/port 概念：`lib/devices/control.js` 的 `resolveFor()` 增加第四种寻址
  `mode:'serial_local'`（返回 `{path, baudrate, ...}`），`snapshot().control_addresses` 同步输出该形态，
  连线图显示 `COM5` 而不是 IP:Port。
- 依赖：**新增 `serialport@^13`**（推翻原方案「不引入原生依赖」的口径，见 §12 风险表）。
  按**可选依赖 + 运行时降级**处理：放进 `optionalDependencies`，加载失败时快照输出
  `serial_available:false`，「本地 COM」选项置灰并提示原因，其余协议不受影响，
  保证离线站点 `npm install` 失败也不会让 flows 起不来。
- 本平台不代管 Hamlib：`rotctld` / `ampctld` 由用户自行启动。若该 COM 已被 rotctld 占用，
  我们再次打开会失败，错误文案必须提示「串口可能已被 rotctld 占用」（Windows 为独占语义）。
- USB 转串口重新枚举（换插口 `COM5`→`COM7`）不会自动跟随：离线诊断面板提供「重新选择串口」，
  行为等同手动重连。

---

## 6. 字段绑定与命令转换

### 6.1 字段 schema

```js
{
  id: 'fwd_power',
  label: '正向功率',
  data_type: 'f32',
  unit: 'W',
  scale: 1,
  offset: 0,
  writable: false,
  enum: null,
  stale_ms: 10000,
  read: {fc: 3, addr: 200, count: 2},
  write: null
}
```

### 6.2 命令 schema

```js
{
  id: 'rotate',
  label: '转向',
  mode: 'pulse',              // pulse | hold | set
  bindings: [
    {field: 'target_azimuth', arg: 'azimuth', transform: {clamp: [0, 359]}}
  ],
  interlock: false,           // 切换器/矩阵/塔必须 true
  confirm_ms: 0,
  protocol: null              // 可选：命令级协议覆盖
}
```

- `value`：常量；与 `arg` 二选一。
- `arg`：来自控制面板输入，可声明 `min/max/step/enum`。
- 多绑定：矩阵 `select` 同时写 in/out；塔 `up/down` 各绑一个。
- 命令 id 与字段 id 都用同一命名规则。
- `expr`：可选脚本覆盖（§6.6，入口在高级设置）；与声明式 `transform` 同时存在时脚本优先。

### 6.3 绑定规则

1. 命令只能绑定 `writable=true` 的字段。
2. 一个设备内字段 id / 命令 id 均唯一。
3. 绑定顺序即发送顺序；同一协议帧内合并（Modbus 多寄存器写、MQTT 单 payload、HTTP 单 body）。
4. 命令参数缺失且无 `value` → 400 `invalid-arg`；参数越界按 `transform.clamp` 处理或拒绝。
5. 删除字段前必须解除所有绑定，否则拒绝保存（`access-field-bound`）。

### 6.4 转换管线

```
action + args
  → 找到 command
  → 解析 bindings（arg 取值 / 常量）
  → transform：clamp → scale → offset → enum 映射 → 位打包
  → 生成字段目标值
  → 按协议生成帧/请求：
       Modbus:  写寄存器 PDU + MBAP/CRC
       MQTT:    topic + payload 模板
       HTTP:    method + path + body 模板 + headers
       TCP/UDP: 帧模板 + 终止符 + 编码
       串口私有: 帧头/地址/命令/长度/校验
  → 发送
  → 解析回包（若需要）
  → 写 runtime.custom.values（乐观值）
  → 轮询回读确认
```

模板占位符（仅白名单，不使用 `eval`）：

| 占位符 | 含义 |
|---|---|
| `{value}` | 当前绑定值 |
| `{field:xxx}` | 另一字段的当前值 |
| `{hex:4:be}` | 4 字节大端十六进制 |
| `{hex:4:le}` | 4 字节小端 |
| `{bcd:2}` | 2 位 BCD |
| `{crc16:modbus}` | 追加 Modbus CRC16 |
| `{crc16:ccitt}` | 追加 CCITT CRC16 |
| `{urlencode}` | URL 编码 |
| `{json}` | JSON 转义 |

数值格式：`{value:.2f}` 之类的小数位可选；模板长度 ≤1024 字符。

### 6.5 示例

**Modbus TCP 功放开关**

```json
{
  "id": "pa_on",
  "bindings": [{"field": "pa_on", "value": 1}],
  "interlock": false
}
```

字段 `pa_on.write = {"fc": 5, "addr": 10}` → 生成 `00 01 00 00 00 06 01 05 00 0A FF 00`。

**HTTP 塔上升**

```json
{
  "id": "tower_up",
  "bindings": [{"field": "up_cmd", "value": 1}],
  "mode": "hold",
  "interlock": true
}
```

`base_url=https://relay.local`，`write.path=/ch/3`，`write.body={"on":{value}}` → `POST /ch/3 {"on":1}`。

**MQTT 切换器**

```json
{
  "id": "select",
  "bindings": [{"field": "selected_out", "arg": "outlet"}],
  "interlock": true
}
```

`command_topic=antenna/switch/set`，`payload_template={"out":{value}}`。

**私有串口转向**

```json
{
  "id": "rotate",
  "bindings": [{"field": "target_azimuth", "arg": "azimuth"}],
  "frame": "AA 01 02 {hex:2:be} {crc16:modbus}"
}
```

---

### 6.6 脚本能力（折叠在「高级设置」内 · 决议 11）

默认取值路径仍是 §6.4 的声明式管线（`clamp → scale → offset → enum → 位打包`）。当声明式不够用时
——例如 Prosistel 的 `0..1000` 反算、按波段查表选继电器码、把 `az/el` 打包进同一条 4 字节帧——
在设备表单的**高级设置**折叠区给该字段或该绑定挂一段表达式脚本。

**语法与语义**

- 单一表达式，返回值即字段目标值（写方向）或解析值（读方向）；
- 可用变量：`value`（当前原始值 / 传入的 arg 值）、`args`（命令参数对象）、`old`（该字段上一次值）；
  是否再开放 `fields`（同设备其他字段只读）见 §13.2 第 2 条；
- 函数白名单：`min max clamp round floor ceil abs mod sign band map bit bitset bitclear concat hex`；
- 运算符：`+ - * / % ** ? : == != > >= < <= && || !`、括号、数组下标；多分支用三元链；
- 禁止：赋值、`new`、函数定义、箭头函数、循环、`import`、`Date`、`Math.random`、任何动态成员调用。

**实现（`lib/devices/custom/expr.js`，纯 JS，不新增依赖）**

1. 分词 → Pratt 解析 → AST；表达式长度 ≤ 512、AST 节点 ≤ 128，超限 `access-expr-too-complex`；
2. 未知标识符 / 未知函数在**保存时**就拒绝（`access-expr-unknown-symbol`），不留到运行期；
3. 求值带步数上限（10 000）与异常捕获，失败写 `comm_error`，不让一次轮询把 Node 进程带崩；
4. **不使用 `eval` / `new Function` / `node:vm`**——用户输入不能变成服务端任意代码执行。

**存储与界面**

- 脚本落在 `access_json.fields[].expr` 与 `access_json.commands[].bindings[].expr`；
  为空走声明式，二者同时存在时 `expr` 优先并在高级设置里提示「已覆盖 scale/offset」；
- 入口固定在 `<details id="devAdvanced">` 内，默认折叠；折叠态若存在脚本，摘要行显示
  `脚本 1 条`，避免用户忘了自己写过什么；
- 高级设置同时容纳：`retries`、`timeout_ms`、`open_mode`、`dtr/rts`、帧边界、脚本；
- 审计记录脚本执行结果与耗时，失败样本进诊断面板。

---

## 7. 后端控制下发执行链路

### 7.1 调用链

```
public/js/pages/devices-page.mjs
  sendDeviceCommand(id, {command:'custom', action, args}, {seat})
    ↓
flow.json  POST /api/devices/:id/command
    ↓
lib/devices/service.js  handleCommand()
    ↓
lib/devices/commands.js execute()
  ├─ 设备存在 / type 允许
  ├─ seat 必填
  ├─ access_method='custom' 校验
  ├─ 命令存在、参数校验
  ├─ 设备租约（30s，他席 409）
  ├─ TX 互锁（切换器/矩阵/塔）
  ├─ manual → manualAck（不建链路）
  └─ dispatch('custom', ...)
    ↓
lib/devices/custom/index.js  execute(device, action, args)
  ├─ resolve bindings
  ├─ convert（scale/offset/enum/bit/模板）
  ├─ adapter.send(connection, request)
  └─ 解析响应
    ↓
runtime.updateEntry(custom.values / last_action)
    ↓
device_commands 审计（沿用现有表）
    ↓
WebSocket broadcast {type:'deviceCommand', action:'accepted'}
```

### 7.2 适配器

新增 `lib/devices/custom/`：

| 文件 | 职责 |
|---|---|
| `schema.js` | 字段/命令/连接的归一化与校验 |
| `registry.js` | 协议注册表 |
| `templates.js` | 占位符解析、校验、转义 |
| `convert.js` | scale/offset/enum/位打包 |
| `expr.js` | 受限表达式解释器（词法 + Pratt 解析 + 求值，无 `eval`/`Function`/`vm`，见 §6.6） |
| `modbus.js` | MBAP/PDU 编解码、CRC16、FC 1–6/15/16 |
| `mqtt.js` | 连接复用、发布/订阅、JSON path |
| `http.js` | fetch 封装、认证、超时、JSON path |
| `tcp.js` | node:net 连接、请求/响应匹配、重连 |
| `udp.js` | node:dgram 发送/收包、超时 |
| `serial.js` | 串口寻址与私有帧编解码（delimiter/length/silence、DTR/RTS、persistent/per_command） |
| `local.js` | 本地 COM：可选加载 `serialport`，暴露 `available()`/`list()`/`open()`；加载失败只禁用本地 COM |
| `ack.js` | `msg_id` 幂等 + 等待回包/ACK 状态机（默认不启用，官方预设启用，见 §4B #4） |
| `vendor.js` | 原厂型号目录读取（含 `support_level`、`hamlib_model`、`link_access`，见 §4A.4） |
| `presets/` | 内置字段/命令包：`gs232b.js`、`yaesu-g5500.js`、`dx-json-switch.js` 等 |
| `poll.js` | 轮询读回、退避、离线判定 |

统一接口：

```js
adapter.send(connection, request, {timeoutMs}) -> {ok, raw, parsed, error}
adapter.read(connection, fieldSpec)             -> {ok, value, raw, error}
adapter.close(deviceId)
adapter.probe(connection)                       -> {ok, detail}
```

### 7.3 连接管理

- 连接键：`protocol + host + port + username + tls`（不含密码明文，密码只参与签名哈希）。
- 每设备一个串行队列：串口/TCP 不允许并发帧交错。
- 空闲超时（默认 60s）关闭；配置变更、删除、切 `none` 立即关闭。
- TCP 重连指数退避：1s → 2s → 4s → 最大 30s。
- 读操作可重试；写操作默认不重试（除非命令声明 `idempotent: true`）。
- Modbus 每设备复用 socket；RTU 复用串口服务器连接 + `unit_id` 区分。

### 7.4 轮询与状态

在 `service.js` 增加 `pollCustoms(global, rows, now)`：

- 只处理 `access_method='custom'` 且 `poll_interval_ms` 到期的设备；
- 按协议读取所有 `read` 字段；
- 更新 `deviceCustom.values`；
- 连续失败 3 次标记 `offline`，保留旧值并标 `stale`；
- 轮询并发上限（默认 8），避免阻塞设备页快照；
- 在现有 `Run device polls` 函数节点中追加调用。

### 7.5 安全边界

- 模板只支持白名单占位符；脚本能力是受限表达式解释器（§6.6），一律禁止 `eval` / `Function` / `vm`。
- URL 只允许 `http`/`https`；端口/地址长度受限。
- 请求/响应大小上限（默认 64KB），超时强制中断。
- 秘钥只写不读：快照/WS 永不返回密码、token、Authorization。
- 所有命令进入现有 `device_commands` 审计。
- 自定义切换器/矩阵/塔命令默认 `interlock:true`，复用现有 423 `TX_ACTIVE`。
- 不允许自定义协议直接写 RF 拓扑或修改设备表。
- 自定义 HTTP/TCP 目标禁止指向平台自身 origin 与 `/api/` 前缀，避免回打 B 档入站接口形成环路（§4B #7）。
- 本地 COM 为独占资源：一台设备占用即对其他设备可见地报「占用中」，`access_method` 切回 `none`
  或设备删除时必须立即关闭句柄（§5.8）。

### 7.6 联调入口（建议）

在 `POST /api/devices` 增加 `action:'probe-access'`：

- 入参：未保存的 `device` 或 `{protocol, connection, fields}`；
- 只做只读探测（Modbus 读一个寄存器 / MQTT 订阅一次 / HTTP GET / TCP 发送读命令）；
- 返回 `{ok, latency_ms, sample, error}`；
- 不需要席位，但要登录态；结果不写审计。

用途：用户在表单里点「测试连接」，保存前就能发现地址、寄存器、主题或帧格式错误。

---

## 8. 前端表单分支渲染与联动

### 8.1 表单结构

在 `formHtml()`（`devices-page.mjs`）顶部插入接入方式选择，并把协议相关字段放进独立容器：

```html
<form id="devFormEl" data-access="none|vendor|custom|radio">
  <label>接入方式 <select name="access_method">…</select></label>
  <label>名称 <input name="name"></label>
  <div id="devAccessFields">…分支内容…</div>
  <details id="devAdvanced"><summary>高级设置</summary>
    重试 / 超时 / 打开方式 / DTR·RTS / 帧边界 / 脚本表达式（决议 11，默认折叠）
  </details>
  <label>备注</label>
  <p>席位（仅电台）</p>
  <p>父设备 / RF 端口</p>
</form>
```

`data-access` 同时驱动 CSS：

- `none`：隐藏 `#devAccessFields` 与控制面板；
- `vendor`：显示品牌/型号/协议/地址；
- `custom`：显示协议/连接/字段表/命令表；
- `radio`：显示报文来源/身份/席位。

### 8.2 分支规则

| 接入方式 | 显示 | 隐藏 |
|---|---|---|
| `none` | 名称、备注、波段/偏移/超时（物理属性）、父设备、RF 端口、席位（仅电台） | 所有品牌/型号/协议/地址/字段/命令、控制面板 |
| `vendor` | 厂商 → 型号 → 协议 → 型号字段；可选 auto/manual | 支持等级标识（内部字段）；自定义字段/命令编辑器 |
| `custom` | 协议 → 必填连接项 → 字段表 → 命令表 → 测试按钮；可选 auto/manual | 原厂品牌/型号字段 |
| `radio` | 报文来源 → 身份字段（按来源）→ 席位 → 候选刷新 | 控制面板；其它协议字段 |

> 需求 2 的「席位选择除外」按以下口径落地：席位只对电台存在，且在电台的四种接入方式下始终显示；非电台设备本来没有席位，不额外新增。

### 8.3 联动与值保留

现状：`renderInspector()` 只在选中设备变化且 `!formDirty` 时整表单重绘；`access_mode` 切换只切 CSS，不重绘。

新增：

1. **接入方式切换**
   - 读取当前表单值到 `pendingForm`；
   - 重新渲染 `#devAccessFields`；
   - 回填仍存在的字段（host/port/品牌等）；
   - 不丢失名称、备注、波段、已填地址。
2. **自定义协议切换**
   - 相同策略：只重绘连接字段区域；
   - 协议默认值只在字段为空时填入，不覆盖用户输入；
   - 切换协议不删除已填的其它协议字段（服务端保存时只提交当前协议需要的键）。
3. **原厂型号切换**
   - 复用现有 `refreshAmpConfigFields` / `refreshRotatorConfigFields` / `refreshSwitchConfigFields`；
   - 保留地址与凭据，协议回到型号默认值。
4. **字段表编辑**
   - 增删字段行后，刷新命令表里的「绑定字段」下拉；
   - 删除被绑定字段时提示先解绑；
   - 行内输入变化只标脏，不触发轮询重绘。
5. **脏状态**
   - 任何 `input/change` 设 `formDirty=true`；
   - 保存成功或切换设备后清空；
   - 轮询不覆盖未保存的表单。
6. **串口可用性（决议 5）**
   - 快照 `serial_available=false` 时，「本地 COM」选项置灰并显示原因（未安装/加载失败）；
   - `serial_available=true` 时串口下拉列出 `serial_ports`，并保留「手动输入」入口应对热插拔；
   - 选中已被其他设备占用的口时前端即时提示 `access-serial-port-in-use`（与后端同一口径）。
   - 实施口径：探测结果挂在 `snapshot().access.serial` 下，字段为
     `serial_available` / `serial_error` / `serial_ports` / `serial_checked_at`；
     端口条目按 `serialport` 实际返回归一化为 `{path, manufacturer, pnp_id}`
     （`list()` 没有 `friendlyName`，`pnp_id` 用于判断是否系统内置驱动的原生口）；
     枚举带 15s TTL 缓存（快照是同步构建的），置灰与下拉渲染随 Phase 2 的编辑器一起落地。
7. **Hamlib 代理型号（§4A）**
   - `support_level='hamlib'` 的型号选中后只显示 rotctld/ampctld 的 host + port
     （默认 4533 / 4531）与一行可复制的启动命令示例；不显示原生串口参数
     （该串口由用户自己的 `rotctld` 占用）；
   - 不在下拉或型号旁显示「Hamlib」徽标，控制面板也不加任何「未验证」标注（决议 12）；
   - 控制面板按钮与其他型号完全一致，直接下发 `*P?` / `+P<az>` / `S` 等 rotctld 命令（决议 13）。

### 8.4 字段表 / 命令表编辑器

保持现有「字符串模板 + 事件委托」写法，不引入框架。

字段表（`<details>` 折叠）：

| 列 | 控件 |
|---|---|
| 字段 id | text |
| 名称 | text |
| 类型 | select（bool/u8/…/enum/bits） |
| 单位 | text |
| 读写 | select（R/RW） |
| 缩放 / 偏移 | number |
| 读映射 | 按协议切换：Modbus（fc/addr/count）/ MQTT（topic/path）/ HTTP（path/json_path）/ TCP（request/regex） |
| 写映射 | 同上 |
| 删除 | button |

命令表：

| 列 | 控件 |
|---|---|
| 命令 id | text |
| 名称 | text |
| 模式 | select（set/pulse/hold） |
| 绑定字段 | select（来自字段表） |
| 值 / 参数名 | text 或 number |
| 联动互锁 | checkbox |
| 测试 | button（调 probe） |
| 删除 | button |

高级模式：提供「JSON 编辑」切换，直接编辑 `access_json`，保存时由服务端统一校验并回显错误。这样简单场景用表格，复杂帧格式用 JSON，不必把编辑器做成万能表单。

### 8.5 控制面板

`controlHtml()` 增加自定义分支：

- 只渲染 `access.commands` 里的命令；
- `bindings` 带 `arg` 时渲染输入框（number/text/enum）；
- `mode=hold` 复用现有按住 + 500ms 心跳；
- `mode=pulse` 点击一次下发；
- 显示 `custom.values` 中 `label` 与单位；
- 显示 `online/stale/last_error`；
- `none` 分支不渲染控制面板；
- 电台不渲染控制面板。

### 8.6 错误与国际化

- 新增错误码映射到 `ERROR_KEYS`：`invalid-access-*`、`access-*`、`transport-*` 复用现有。
- 新增 i18n 键：
  - `dev.access.none/vendor/custom`
  - `dev.access.hint.*`
  - `dev.access.serialUnavailable`（未安装 serialport / 加载失败）
  - `dev.access.serialPortInUse`、`dev.access.serialPortsRescan`
  - `dev.access.hamlibDaemonHint`（复制 `rotctld -m … -r COM5` 提示）——不引入徽标/未验证类键（决议 12）
  - `dev.access.officialReserved`（自定义前缀命中官方主题命名空间）
  - `dev.custom.protocol/modbusTcp/...`
  - `dev.custom.fieldTable/commandTable/addField/...`
  - `dev.radio.logger.n1mm/hrd/dxlog/tr4w`
  - `dev.radio.loggerHint.*`
- 中英文必须对称；改完跑 `tests/i18n-dictionary.test.mjs`。
  该用例原先只扫字面 `t('xxx')` 且字符类不含点号，`dev.*` 带命名空间的键全部漏检；
  真机验收补了两条守卫：字面键允许点号，以及 `public/**` + `lib/**` 里所有
  `'dev.a.b'` 形态的字符串常量（型号表 label、状态映射表值）必须在 11 种语言都有条目。
  改 `public/js/i18n.js` 后同时递增 `index.html` 里的 `js/i18n.js?v=`。

---

## 9. 电台报文接入链路

### 9.1 现状可复用的部分

- `lib/qsos/n1mm.js` 已统一解析四家报文并输出 `source`；
- `lib/qsos/coexist.js` 已按 `app/logger/soft` 识别谱系并仲裁；
- `lib/qsos/service.js` 的 `saveRadio` 已写入 `radioStates`；
- `seat-identity.js` / `ownership.js` 已有席位匹配链。

### 9.2 新增

1. **适配器注册表** `lib/loggers/index.js`

```js
{
  n1mm:  {match: pkt => family(pkt) === 'N1MM',  identity: ['computer','radio_name','radio_nr']},
  dxlog: {match: pkt => family(pkt) === 'DXLog', identity: ['station_name','radio_nr']},
  tr4w:  {match: pkt => family(pkt) === 'TR4W',  identity: ['station_name','radio_nr']},
  hrd:   {match: pkt => family(pkt) === 'HRD' || isHrdContact(pkt), identity: ['callsign','operator','radio_nr']}
}
```

2. **设备级过滤**
   - `ownership.seatForRadio(device, seats, liveViews)` 增加 `logger` 参数；
   - 只匹配 `liveView.source` 属于该谱系的席位；
   - 不匹配时该电台状态为「等待 <来源> 报文」，不挂到别家席位；
   - **绑定关系本身不变**（决议 2）：仍是用户在电台属性里手填 `config.seat`，本次只加来源过滤，
     不做自动认领、不改 `seatPlan()` 派生链与席位模型。

3. **身份字段**
   - N1MM：computer + radio_name + radio_nr；
   - DXLog：station_name + radio_nr（+ radio_name）；
   - TR4W：station_name + radio_nr（+ radio_name）；
   - HRD：callsign + operator + radio_nr，缺省退回单实例匹配。

4. **候选集**
   - 设备快照增加 `logger_sources`：按谱系列出最近的 ComputerName/StationName/RadioName/Callsign；
   - 电台表单的计算机名/型号下拉改为「按当前来源过滤」的候选；
   - 候选为空时允许手填，不阻塞保存。

5. **诊断面板**
   - 显示最近 20 条报文：时间、来源谱系、身份字段、是否被当前设备接受；
   - 用于排查「为什么我的 HRD 报文没挂上电台」。

### 9.3 HRD 的能力与限制

- HRD `QSO Forwarding` 可发 N1MM 兼容 UDP（端口可设 12060）；
- 若 HRD 只发 QSO 记录、不发 RadioInfo：频率/模式按最近一条 QSO 更新，PTT/VFO 实时状态为空；
- HRD 可能自称 `app=N1MM`，与真 N1MM 同谱系，单靠报文无法区分（现有 `coexist.js` 已注明该盲区）；
- 对策：
  - 电台设备允许手填 `source_ip`/`source_port` 作为补充身份；
  - 诊断面板显示源 IP/端口；
  - 文档明确「HRD 不保证实时 VFO/PTT」。

---

## 10. 分阶段实施顺序

### Phase 0 · 数据模型与迁移（不改行为）

改动：

- `devices-sql.js` 加列、写入、快照查询、`toDevice`；
- `model.js` 加 `access_method` / `access_json` 校验与 `publicDevice` 输出；
- `service.js` 启动回填 + 快照字段；
- `package.json` 增加 `optionalDependencies: {serialport}`，启动时探测能否 `require`，
  结果写进 `snapshot().serial_available` + 可用串口列表（探测失败不影响 flows 启动）；
- 前端加「接入方式」选择器与 `none` 分支，但先不接自定义协议。

验收：

- 旧库启动自动补列；
- 旧设备回填后行为与现在一致；
- `node --test tests/devices.test.js` 全绿；
- 设备页能切换三种方式，`none` 时通信字段隐藏、控制面板隐藏。

#### Phase 0 实施记录（2026-12-15 完成）

全量套件 `node --test tests/*.test.js tests/*.test.mjs`：**845 pass / 0 fail**
（迁移前基线 826，新增 `tests/device-access.test.js` 19 项）。

落地文件：

| 文件 | 内容 |
|---|---|
| `lib/devices/access.js` | 新增：取值域 / 默认值 / `forcesManual` / `inferLegacy` / `backfillPlan` / `normalizeAccess` / `normalizePortCounts` / `publicAccess` + `restoreSecrets` |
| `lib/devices/custom/local.js` | 新增：`serialport` 可选依赖探测（带 TTL 的端口枚举缓存，进程级单例 + `createProbe` 供测试注入） |
| `lib/storage/devices-sql.js` | 两列（DDL / `COLUMNS` / `addMissingColumns` / insert / update / `toDevice` / `snapshotQuery` 四分支 / `deviceSeedQuery` / `towerSeedMigrations`）+ `accessBackfillUpdates()` |
| `lib/devices/model.js` | `normalizeDevice` 校验接入块、`publicDevice` 输出 `access_method` / `access` / `has_secret` |
| `lib/devices/service.js` | 读路径兜底推导（`splitRows`）、快照 `access` 契约（`control_methods` / `radio_methods` / `protocols` / `serial`）、启动回填 |
| `flow.json` | tower 种子链改造为通用 device 种子链（4 节点改名 `dxdev0000000090..93`），承担 `access_method` 回填 |
| `public/js/pages/devices-page.mjs`、`public/css/devices.css`、`public/js/i18n.js` | 选择器 + `none` 分支 + 15 个错误码文案 |
| `lib/devices/index.js` | 导出 `access` 门面，flow 通过 `dx.devices.access` 调 `backfillPlan` |
| `lib/devices/amp-models.js`、`switch-models.js` | 只读复用（`resolve` / `defaultPortCounts`），未改协议表 |
| `package.json` | `optionalDependencies: {serialport}` |

实施口径与方案的差异（均已回写上文，此处汇总备查）：

1. `forcesManual` 只作用于**可控类型**：无源设备回填 `none` 时保留既有 `access_mode`，
   否则一次迁移就把存量 `auto` 记录改成 `manual`，下发链路会从实际派发变成 `manualAck`，
   违反 Phase 0 的「行为完全不变」；决议 9 的「无源恒 `none`」按此实现，「强制 `manual`」
   顺延到 Phase 1 的下发门控（`none` 等价 manual 由门控表达，不改数据）。
2. 射频端口数缺失时按 `defaultPortCounts()` 补齐而非报 `access-port-count-required`；
   顺带修掉一处真 bug——`normalizePortCounts` 原先读 `defaults.in/out`，而
   `defaultPortCounts()` 返回的是 `in_count/out_count`，补齐从未生效。
3. `inferLegacy('amp')` 以 `ampModels.resolve()` 命中为准（与 `commands.js` 的
   `transportOf()` 同源），而不是「品牌非空 + 型号非 `other`」；否则不在表内的品牌型号
   会被回填成 `vendor`，而它今天走的仍是通用 MQTT 兼容路径。
4. Phase 0 的 `custom` 只做形状/边界校验，逐协议必填项、`writable`、寄存器范围等在
   Phase 2 的 `custom/schema.js` 补齐；绑定校验只在声明了 `fields` 时生效。
5. 秘钥脱敏为 `''` 而非 `******`，`restoreSecrets()` 同时接受 `''`/`undefined`/`******`。
6. `accessBackfillUpdates()` 每条语句带 `AND access_method = ''` 幂等守卫，且**不写
   `updated_ts`**——回填不该让设备在界面上显示成「刚被编辑过」。
7. 前端只对 `swr/amp/rotator/tower/switch/matrix` 渲染选择器；radio / 无源 / camera / serial
   既不渲染也不提交该键，服务端沿用库中原值，避免改名保存把已回填的来源或 `none` 冲掉。
8. `dev.form.accessMode` 中文由「接入方式」改为**「接入模式」**，新增 `dev.form.accessMethod`
   「接入方式」，与两个正交字段一一对应。
9. `service.snapshot()` 收到的行会被内部再次 `toDevice()`，因此**必须传含 `config_json`
   字符串的原始行**；传已转换的设备对象会让 `config` 退化成 `{}` 并使推导误判为 `custom`。

### Phase 1 · 原厂协议分支与电台来源选择

改动：

- 电台表单加四种来源 + 身份字段；
- `ownership.seatForRadio` 增加来源过滤；
- 快照增加 `logger_sources`；
- 型号表内部补 `support_level`（不渲染徽标，见决议 12）；
- 设备页 vendor 分支按型号渲染字段；
- 按 §4A 把 Hamlib 编号并入型号表：rotator/amp 条目补 `hamlib_model`/`hamlib_backend`/`link_access`，
  新增 `support_level='hamlib'` 的 rotctld/ampctld 代理条目（含命令行提示，本平台不拉起进程）；
- 新增原生串口机型 GS-232B（603）与 Yaesu G-5500/G-2800（20001/20002）走本地 COM
  （依赖上条的 `serial_available`）；`control.js` 的 `resolveFor()` 增加 `serial_local` 寻址。

验收：

- 选 N1MM/DXLog/TR4W/HRD 后，只有对应谱系报文能挂上该电台；
- 切来源不丢已填身份；
- 现有 `logger-compat.test.js`、`seat-identity.test.js` 全绿。

### Phase 2 · 自定义设备内核（HTTP / TCP / UDP / MQTT + 串口透传）

改动：

- `lib/devices/custom/schema.js`、`templates.js`、`convert.js`；
- `lib/devices/custom/expr.js` + 表单「高级设置」折叠区（§6.6，决议 11）；
- `http.js`、`tcp.js`、`udp.js`、`mqtt.js`、`serial.js`（`serial.js` 同时覆盖
  串口服务器透传与本地 COM，按 §5.8 设置项 + `access.serial_port_in_use` 唯一校验）；
- MQTT `topic_prefix` 保留模式校验与 HTTP 自身 origin/`/api/` 黑名单（§4B #2、#7）；
- `commands.js` 新 `custom` 分支；
- `service.js` 的 `pollCustoms`；
- legacy fallback（继电器/MQTT 功放/继电器板）；
- `probe-access` 接口。

验收：

- 用假 socket/fetch/mqtt 注入测试四类适配器；
- 自定义 HTTP 继电器完成一次切换，审计有记录；
- 自定义 MQTT 完成一次发布；
- TCP 私有帧能发能收；
- `none`/`manual` 不下发。

### Phase 3 · Modbus TCP / RTU

改动：

- `modbus.js`：MBAP、PDU、CRC16、FC 1–6/15/16；
- RTU 两条物理层：串口服务器 TCP 透传（§5.2）与本地 COM 直连（§5.8）；
- 连接复用、串行队列、超时重试；
- 轮询读回。

验收：

- 帧编码单测覆盖 FC 与字节序；
- 模拟服务端完成读/写；
- 离线、超时、坏 CRC 都有明确错误码；
- 不与串口服务器的其它设备抢同一串口。

### Phase 4 · 前端字段表 / 命令表编辑器与控制面板

改动：

- `configFields` 拆分为 `accessFields` / `vendorFields` / `customFields`；
- 字段表、命令表、JSON 高级编辑；
- 控制面板按命令表渲染；
- 测试连接按钮；
- i18n 中英文。

验收：

- 不写 JSON 也能配完一台自定义设备；
- 切换协议/型号保留已填值；
- 删除被绑定字段会提示；
- 浏览器验收：保存 → 刷新 → 控制 → 状态回读。

### Phase 5 · 官方设备 JSON 协议预设（可与 Phase 4 并行）

改动（把 §4B 的结论变成代码，避免另开一条链路）：

- `lib/devices/custom/presets/dx-json-{switch,matrix,tower,bpf,swr}.js`：直接照搬协议文档
  §8–§12 的字段表与命令表，`access_method='vendor'`、`protocol='dx-json-mqtt'`；
- 复用 Phase 2 的 `mqtt.js` 传输 + 新增 `ack.js`（`json_ack` 状态机、`msg_id` 幂等、
  `pending` 15s、LWT/retain 在线判定），功放的既有 `amp-link.js` 后续迁到同一实现；
- B 档（设备→平台入站）只补文档与校验，不做出站实现（§4B #6）。

验收：

- 模拟官方设备（Node 脚本假 broker）走完整心跳 → 命令 → ack → LWT 离线；
- 与自定义 MQTT 设备共存且主题不冲突（§4B #2 的校验用例）。

### Phase 6 · 收尾

- `docs/*` 更新（本方案 + 协议字段说明）；
- `tests/architecture.test.js` 校验 flow 接线；
- `node --test` 全绿；
- 迁移演练：拿一份旧库副本启动，核对所有设备 `access_method`；
- 部署与回滚演练。

> 依赖关系：Phase 0 是所有阶段的前提；Phase 2 与 Phase 4 可并行（后端先定 schema，前端按 schema 渲染）；
> Phase 3 依赖 Phase 2 的连接管理；Phase 5 依赖 Phase 2 的 MQTT 传输与 ack 实现。
> 端口数改造（§4C）不单独成阶段：vendor 只读展示随 Phase 1，custom 可编辑 + 命令区间校验随 Phase 2/4。
> `serialport` 只在 Phase 0 做探测、Phase 1/2/3 实际使用，装不上不影响其余阶段交付。

#### Phase 1–6 实施记录（2026-12-16 完成）

新增文件（全部在 `lib/devices/custom/`）：

| 文件 | 职责 |
|---|---|
| `expr.js` | 受限表达式：词法 + Pratt 解析 + AST 求值，无 eval/Function/vm；白名单函数与 512 字符/128 节点/10000 步上限 |
| `templates.js` | 文本与十六进制模板、`{hex:n:be}`、`{bcd:n}`、`{crc16:modbus|ccitt}`、`{urlencode}`、`{json}`；花括号只在占位符形状下解析，JSON 里的 `{` 原样保留 |
| `convert.js` | scale/offset/enum/bool/位打包；绑定取值（常量 → 参数 → 字段值，脚本优先） |
| `schema.js` | 7 协议连接项默认值与必填项、字段表（≤128）、命令表（≤64，绑定 ≤8）、presence/ack、端口区间校验 |
| `modbus.js` | MBAP / PDU / CRC16 / FC 1–6·15·16 / 32 位字节序 ABCD·BADC·CDAB·DCBA / 异常响应 |
| `framing.js` | 终止符、十六进制与文本互转、`delimiter`/`length` 分帧、正则匹配 |
| `http.js` `tcp.js` `udp.js` `mqtt.js` `serial.js` | 五条传输适配器；全部可注入假实现，单测不碰真实 socket / 串口 / broker |
| `registry.js` | 协议 → 适配器；`modbus-tcp`/透传 → TCP、`modbus-rtu` 按 `via` 选串口或 TCP |
| `index.js` | 内核：命令 → 请求、回包解析、字段读回、`probe`、`release` |
| `poll.js` | 轮询：间隔门控、无读字段跳过、失败保留旧值、连续 3 次判离线 |
| `ack.js` | `msg_id` 幂等与超时（**不重发**） |
| `vendor.js` | 型号表 `support_level` / Hamlib 编号与守护进程提示 |
| `presets/*.js` | 官方 JSON 协议五类预设（switch/matrix/tower/bpf/swr） |

接线与前端：`commands.js`（`custom` 命令分支、`none` 等价手动、下线参数区间、互斥）、`service.js`（`pollCustoms`、`probe-access`、快照 `customs`/`logger_sources`/`presets`/`vendor`/`protocol_defaults`）、`control.js`（`serial_local` 寻址）、`rotator-link.js`（GS-232 本地 COM 链路）、`ownership.js`（来源过滤）、`flow.json`（轮询 tick 增加 `pollCustoms`）、`devices-page.mjs` + `devices.css` + `i18n.js`（电台来源与身份、协议/连接/字段表/命令表编辑器、高级设置脚本、测试连接、自定义控制面板）。

偏离与实施口径（按重要性排序）：

1. **G-5500 未实现原生帧**：G-5500 的原生帧与 GS-232 是两套二进制协议，未经验证就下发有实际设备风险。`g-5500` 只登记为 `rotctld` 代理（`hamlib_model: 20001`，`support_level: 'hamlib'`），由 Hamlib 的 `yaesu` 后端讲二进制；GS-232B（603）才是原生机型，可走本地 COM。GS-232A 系列（601/602/20002）同时支持 `gs232` 原生与 `rotctld` 代理。
2. **官方预设复用 `protocol: 'mqtt'` + `preset` 字段**，没有引入第八种协议 `dx-json-mqtt`：预设产出的仍是同一份 `access_json`、同一条 MQTT 传输、同一个 ack 状态机，保留主题前缀的豁免由 `preset` 存在性判定，而不是靠协议名特判。
3. **`scale` 口径**：`raw = (engineering - offset) × scale`，读方向严格互逆（`raw ÷ scale + offset`）。Phase 2 初版把读方向写成乘法，单测抓出后统一。
4. **Modbus 32 位字段写 FC6 自动升级 FC16**：`u32/i32/f32` 写单个寄存器会截断，内核按 `byte_order` 拆成两个寄存器后用 FC16 下发，不静默丢高位。
5. **自定义命令走既有指令端点**：`{command:'custom', action, args}`；`probe-access` 也在同一端点，由 `handleCommand` 在进入租约/幂等逻辑前拦截，不需要新路由。
6. **切换器/矩阵预设的档位区间在下发时校验**：预设的 `clamp` 写的是协议上限，保存期只校验用户自建命令的 `clamp` 与端口数一致；下发时 `commands.portRangeError()` 再按当前 `port_count` 拦一次，改小端口数后旧命令不会越界。
7. **前端切换协议会重建表单**：读写映射的列随协议变化（寄存器 / 主题 / 路径 / 帧模板），未保存的映射行会丢失；连接项与备注仍按已保存值回显。
8. **ack 只支持单飞**：同一设备同时只有一条待确认命令，`msg_id` 幂等表容量 256；超时只报错不重发（对继电器类设备，重发等于二次动作）。
9. **功放本地 COM 未接**：型号表里功放仍走 MQTT/TCP；`link_access/serial_port` 目前只对旋转器开放（`CONFIG_ALLOWED.rotator` 放行）。
10. **`ampctld` 型号编号不硬编码**：离线无法核对 `amplist.h`，`vendor.catalog().amp_proxy` 只给出守护进程与端口（4531）与型号名，编号以本机 `ampctld -l` 为准。

测试落点：`tests/device-access.test.js`（20）、`tests/custom-kernel.test.js`（16）、`tests/custom-transport.test.js`（9）、`tests/access-phase1.test.js`（8），合计新增 53 项；全量 880 项。
方案 §11 里的 `custom-modbus` / `custom-adapters` / `custom-expr` / `switch-port-plan` / `protocol-boundary` / `hamlib-catalog` 六份测试的断言，分别并入上述四个文件（按模块而非按方案条目归档，减少重复夹具）。

#### 真机环境验收记录（2026-12-16，测试服务器 103.82.54.63）

授权与环境见 [docs/real-env-test-server.md](real-env-test-server.md)。Ubuntu 22.04 / node v20.20.2，
部署目录 `/opt/dx-compass`，服务 `dx-compass.service`（5758）+ `dx-compass-wall.service`（5859），
主库是带历史数据的真实库（`devices` 表 14 台设备），不是空库，因此能验出单测覆盖不到的升级路径问题。

真机暴露并已修复的四个缺陷（本地全绿但真机不成立）：

1. **`tests/update.test.mjs` 在 root 下必挂**：`unitScope()` 在 `getuid()==0` 且无 `XDG_RUNTIME_DIR`
   时返回 `system`，用例却断言 `--user`。夹具里显式设 `DXC_UPDATE_SCOPE=user` 后双平台 37/37。
2. **列已存在时整条种子链被掐断**：`Build device migrations` 在无 DDL 时 `return null`，
   而塔种子与 `access_method` 回填都挂在它下游。改为无迁移也发一条 `SELECT 1;` 继续往下走。
3. **`flow.get('deviceSeedQueued')` 一次性闸门挡住了回填**：本项目 contextStorage 是
   `localfilesystem`，flow context 跨重启持久化，闸门等于「装好后一生只跑一次」。
   闸门下移到 `Build device seed updates` 里只护塔放器默认值（用户可能故意清空某个键），
   `access_method` 回填改为每次开机都跑，靠 SQL 里的 `AND access_method = ''` 保证幂等。
4. **启动链被按语句数重跑 6 次**：`legacyMigrations()` 固定产出 6 条 `UPDATE rf_links` 端口改名语句，
   `Build device migrations` 用 `return [topics.map(...)]` 一条语句一条消息，sqlite 节点每条各回一个
   输出，下游种子链就被触发 6 次（journal 里同一秒 6 行相同日志，PID 相同）。
   改为 `return {topic: topics.join('\n')}` 并把 `Apply device migrations` 切到 `sqlquery: "batch"`
   （与 `Apply devices schema` 一致，`db.exec` 一次跑完只回一条消息）。
5. **回填不收敛**：camera / serial 属于无接入方式域的类型，`inferLegacy()` 推出空串，
   旧实现仍把它计入 `written` 并每次开机重写空值。`backfillPlan()` 增加「推不出有效值即跳过」，
   使第二轮重启稳定为 `written=0`。

验收结果（同一次部署、连续两轮 `systemctl restart`）：

- `access_method seed: written=0 skipped=14 failed=0`，每轮各 **1** 行日志（修复前为 6 行）；
- 首轮回填落值：`radio=n1mm`、`antenna/bpf/combiner=none`、`amp/switch=vendor|custom`、
  `matrix/tower/swr=custom`，`camera/serial` 保持空串（无接入方式域，读路径按旧配置兜底推导）；
- DB 列为空时 `/api/devices` 快照已返回正确的 `access_method`，证明读路径兜底与写库解耦成立；
- 全量单测 Linux 与 Windows 双平台通过；本轮新增 `tests/devices.test.js`
  「device migration chain runs the seed branch exactly once per boot」钉住上述第 2/3/4 条，
  防止后续改 flow.json 时顺手破坏。

#### 自定义协议端到端联调（2026-12-16，同机 `/root/dx-sim`）

用 `dxc-sim.service`（仅监听 127.0.0.1 的 HTTP/Modbus-TCP/UDP/TCP/MQTT 假设备）经真实 API
建 3 台 `custom` 设备（http / modbus-tcp / mqtt）跑通 34 项断言：注册进 `snapshot.customs`、
每 2s 轮询取到 `values`、`probe-access` 返回 `latency_ms`、`command:'custom'` 写入后假设备侧
状态改变并读回、重存不含 token 的 payload 后旧秘钥仍可用、`unknown-command` / `invalid-arg`
按错误码拒绝、`access_method='none'` 不入运行时注册表且 custom 命令以 `access-not-custom` 拒绝。

真机又暴露两个单测覆盖不到的缺陷（均因单测走 `registry.setAdapters(假适配器)`，从不经过默认工厂）：

6. **HTTP 适配器在生产环境被永久停用** —— `registry.createDefaults()` 会把未提供的键以
   `fetch: undefined` 一并传入，而 `createHttpAdapter()` 用
   `hasOwnProperty('fetch')` 判定「显式关闭」，于是所有 http 设备轮询都报
   `transport-unavailable`。改为只在显式传 `null` 时关闭（`lib/devices/custom/http.js`），
   新增 `tests/custom-transport.test.js`
   「default registry keeps http enabled by falling back to global fetch」。
7. **`probeAccess` 引用了未定义变量** —— `latency_ms` 用到从未声明的 `started`，
   flow 的 function 节点抛 `ReferenceError` 后不发消息，「测试连接」请求一直挂到超时。
   补 `const started = nowDate(now).getTime();`，新增 `tests/custom-kernel.test.js`
   「service probeAccess answers with a latency instead of throwing」。

修复后本地全量 **884 pass / 0 fail**，真机 E2E 复跑 **ALL PASS**，journal 无新增 error。
`/api/devices` 的 `action:'save'` 首建返回 **HTTP 201**（`ok:true`），轮询与快照读路径不受影响。

补充的真机 API 结论（无缺陷，记录口径）：

- 官方预设 `dx-json-switch` 经 `access.preset` 落库后自动展开成 8 字段 + `select` 命令，
  并进入 `snapshot.customs`；没有对应 MQTT 状态源时 `online:false / values:{}`，符合预期。
- §4C 的端口区间闸门在真机生效：`port_plan.out=2` 时预设命令自带的
  `clamp:[1,64]` 被收窄成 `outlet 1-2`，越界参数返回 `invalid-command-param`。
  注意 `port_plan` 由 `in_count`/`out_count` 推导，直接塞 `port_plan` 对象不会生效。
- 命令响应里的 `duplicate` 指的是**设备回包帧去重**（`custom/ack.js`，单测已覆盖），
  不是客户端请求幂等；请求体里自带 `command_id` 会被忽略，服务端每次自行生成。

#### 设备页 UI 验收与 i18n 补齐（2026-12-16，同机 5758）

> **结论已撤回**：本小节记录的是 i18n 表层修补的验收，验收口径过窄
> （只看键名泄漏与 Uncaught），**不构成设备页设置的功能性验收**。
> 见 [事故报告](incident-2026-12-16-device-settings.md)。

浏览器实操设备页（登录入口是顶栏「登录」弹窗；`sw-2` 详情面板逐项核对）先被
画布重建阻塞，解除后发现一批**渲染成原始键名**的 i18n 缺失项。根因是两类：

1. 型号表通过 `t(field.label)` 间接取键，键名不出现在任何字面 `t('…')` 调用里；
2. 原有守卫用例 `\bt\(\s*'([A-Za-z][\w]*)'\s*\)` 的字符类**不含点号**，
   等于把 `dev.*` 这类带命名空间的键全部跳过，所以字典漏项一直没被抓到。

补齐的键（`public/js/i18n.js` 中英两处，其余 9 种语言由合并逻辑自动回落）：

| 键 | 来源 | 中文 |
|---|---|---|
| `dev.config.pulseMs` | `switch-models.js:58` | 脉冲宽度（毫秒） |
| `dev.config.linkAccess` / `linkAccessTcp` / `linkAccessLocal` | `rotator-models.js:39-43` | 物理链路 / 网络（串口服务器） / 本地 COM |
| `dev.config.serialPort` | `rotator-models.js:48` | 本地串口 |
| `dev.custom.fc` | `devices-page.mjs:1878` 占位符 | 功能码（1-4） |
| `dev.config.hamlibAmpNote` | `custom/vendor.js:87` | ampctld 代理说明 |
| `dev.switch.stateNoSource` / `stateUnknown` | `devices-page.mjs:92-93` `SWITCH_STATE_KEYS` | 无回读源 / 未知 |

后两个属于**本次改动之前就存在**的历史漏项（`git diff` 显示映射表未被本次改动触碰），
在设备无回读源时会在控制面板状态行暴露原始键名。措辞刻意与状态行前半段的
`dev.status.noSource`（无状态源）区分开，避免出现「无状态源 · 切换状态 无状态源」。
`index.html` 的 `js/i18n.js?v=` 随之递增以绕开缓存。

字典守卫加固（`tests/i18n-dictionary.test.mjs`）：

- 字面 `t()` 扫描的字符类改成 `[A-Za-z][\w.]*`，带点键纳入校验（609 个键全覆盖）；
- 新增「every dev-namespaced key used by the UI resolves in all languages」：
  扫 `public/**` 与 `lib/**` 里所有形如 `'dev.a.b'` 的字符串常量（含型号表 label、
  状态映射表值、`vendor.js` 的 note），要求在 11 种语言里都存在；
  `wall.sw.*` 这类走 `tr(key, fallback)` 双参数的键不计入（缺键时回落内联中文，不会露原始键名）。

全量 **885 pass / 0 fail**。部署口径：`public/**` 是 express 静态目录，**不需要重启**；
本轮同时重打包了全部 41 个改动文件（`lib/**` + `public/**` + `flow.json` + `package.json`），
`md5sum -c` 与本地清单逐一一致，服务 `active`，迁移仍收敛为 `written=0 skipped=14`。
复验结论：加载 `i18n.js?v=2.4.6`，整页可见文本扫描 `dev.*` 命中数为 0，
`sw-2` 状态行为 `无状态源 · 切换状态 无回读源 · 映射来源 未配置 …`，无 `Uncaught` 错误。
唯一遗留日志是卸载期 `sendBeacon` 的 `net::ERR_ABORTED /api/monitoring`（历史噪声，非本次引入）。

### 10.9 第二轮联调记录（2026-12-16 · 设备页 P0 事故整改，口径以 [字段矩阵](device-field-matrix.md) 为准）

上一节末尾的「885 pass」与「复验结论」已被
[事故报告](incident-2026-12-16-device-settings.md) 判定为**降级验收口径**（只断言"键名没泄漏、
控制台没报错"），本轮起以矩阵单元格 ID + 证据等级重新记账。

**代码落点（本轮新增/修正，与本方案原设计一致，仅口径细化）**

| 面 | 变更 | 落点 |
|---|---|---|
| 类型取值域 | `normalizeType()`（大小写/空格归一，修 `methodOptions('SWR') === []` 导致界面静默不产出选择器） | `public/shared/device-field-matrix.mjs:34-51` |
| 协议单一清单 | 前端兜底改用共享矩阵 `CUSTOM_PROTOCOLS`，消除第二份协议清单 | `devices-page.mjs` import + L1888 |
| 接入模式名单 | `ACCESS_TYPES = access.ACCESS_MODE_TYPES`（radio/serial/bpf 不再支持 manual） | `lib/devices/model.js:40` |
| 门控 | `accessSupported && !noAccess` 才产出「自动/手动」；选中态取草稿 `mode` | `devices-page.mjs:2427`、`2413-2414` |
| CSS | 删 `.dev-form.is-noaccess [data-method]`；`.dev-custom-adv` 折叠区样式 | `devices.css:225/227/447-460` |
| i18n | 新键 `dev.config.mqttHost` / `rotatorModel` / `switchModel`、`dev.form.identityOverride`；共 14 键 zh+en 各 1 处 | `public/js/i18n.js` |
| 身份控件 | swr 的 `cfg_port` 从界面删除（`CONFIG_ALLOWED.swr` 保留 `port` 兼容存量）；标签改 `dev.config.reportHost` | `devices-page.mjs:1633-1634`、`3023`；`model.js:62` |
| 徽标 | `access_mode==='manual'` 强制「手动/离线」仅在 `model.supportsAccessMode(type)` 时生效 | `lib/devices/service.js:305` |

**部署与验证（分母见 [矩阵 §13](device-field-matrix.md)）**

- E1：`tests/device-field-matrix.test.mjs` **25/25**（Windows 与测试服两侧均单独跑过该文件）；
  Windows（node v24.22.0）全量 `node --test`
  **910 pass / 0 fail**（基线 909 + 1 条第三轮 E3 回归断言）；Linux（测试服 node v20.20.2）**907 pass / 0 fail**
  （`/root/dx-sim/stage5-linux-test.txt`）。两侧 `tests/` 均 68 个文件、0 fail，
  **3 条计数差额未逐条定位** → 待核，不得写成"两端等价"。
  **第四轮复测**：门禁扩到 **34 pass / 0 fail**；Windows 全量 **919 pass / 0 fail / 0 skipped**、
  Linux 全量 **916 pass / 0 fail / 0 skipped**、Linux 单跑门禁 **34 pass / 0 fail**。
  差额仍为 3 条，已排除缺文件（两侧各 68 个、`comm` 无差集）与平台门控（`tests/` 内
  `win32` / `process.platform` / `skip:` / `.skip(` **0 命中**，两侧 `skipped` 均为 0），
  判定为 node 24 `spec` 与 node 20 `TAP` 报告器对嵌套子测试的计数口径差异，**仍未逐条定位**。
- E2：**唯一 16 个文件**同步至 `103.82.54.63`（第一轮 16 个：`lib/devices/{access,model,service}.js` +
  `public/{index.html,css/devices.css,js/i18n.js,js/i18n-gap.js,js/pages/devices-page.mjs,shared/device-field-matrix.mjs}` +
  `tests/{architecture.test.js,device-access.test.js,device-field-matrix.test.mjs,devices.test.js}` + `docs/` 3 份），
  第二轮为其中 4 个（`devices-page.mjs` / `devices.css` / `index.html` / `device-field-matrix.test.mjs`）的增量；
  第三轮再增量 3 个（`devices-page.mjs` / `index.html` / `device-field-matrix.test.mjs`），
  三方校验为「本地 md5 == 远端磁盘 md5 == `curl` 取回 md5」一致
  （`devices-page.mjs` = `498b55f4204429a2e0ca112e4350b8a4`，线上 `index.html:1000` = `js/main.mjs?v=2.4.5`；
  本轮 `lib/**` 未改 → 不 restart）。注意 `devices-page.mjs` 由 `js/main.mjs` 裸 import，
  `?v=` **bust 不了下游模块链**，客户端只以 md5 为准；
  两轮 md5 全 OK；`systemctl restart dx-compass.service` 后 `active`、Schema ready；`snapshot.access.{method_options, access_mode_types, vendor_catalog_types}`
  三项契约逐值命中。`public/**` 免重启已验证（线上 `css/devices.css?v=2.0.2`、
  线上 page 已含新门控、线上 css 已无 `[data-method]`）。
- E3：**26 格中 25 格**（`rotator×none/vendor/vendor×手动`、`amp×vendor/none/custom`、`swr×custom/none`、
  `switch×custom/vendor/none`、`matrix×custom/vendor/none`、`tower×custom/none`、`radio×n1mm`、
  `camera/serial/bpf/antenna/combiner` 五类"不产出"）；**7 协议全部实测**；`via` 两态已验；
  第三轮补 `radio×hrd/dxlog/tr4w` 合并点验与 `tower×custom×手动` 缺陷回归，
  另按 `ACCESS_MODE_TYPES`（`access.js:54`）横切验完 **6 型手动态**。
  逐格 ID 与观测见 [矩阵 §13.3](device-field-matrix.md)。
  关键实证：none 时 `access_mode` 控件文档计数 **0**；vendor↔none 切换真卸载（`#devConfigFields` 容器不存在）；
  切「手动」重绘后 `option:checked` 不弹回；协议切换后连接项整体更换且 7 档 + via 3 次切换**均不弹回**；
  `modbus-rtu/serial-server/tcp/udp` 有 `custom_conn_via`、`modbus-tcp/http` 全程无串口项、
  `http` 只有 `custom_conn_url`、`mqtt` 含 `custom_conn_topic_prefix`；
  `tower` 的 `access_method` 选项精确为 `none,custom`、`matrix` 为 `none,vendor,custom`（U2 契约生效）。
  全程未点保存，网络日志除 `POST /api/monitoring` 心跳外无任何设备写请求。
  **未验 1 格**：`divider` —— 第四轮改判：U7 已裁定且 `PALETTE_TYPES` 不含 divider，
  该格在界面上**不可达**，E3 无法覆盖 → 由 **E1 门禁（枚举三处同源断言）+ 服务端静态消费者核对**
  （`rf.js:140`、`service.js:129`）替代；分母仍记 **25 格 E3 实测 / 26 格**，不虚报为 26/26。
- E4：**本轮已跑（第三轮，模拟器 `sim.cjs` 常驻 pid 557137，监听 `127.0.0.1:18081` + `:15020`）**：
  ① `e2e.cjs` **41 步 ALL PASS / 0 fail**（日志 `/root/dx-sim/e2e-round3.log`）——
  http/modbus-tcp/mqtt 三台自定义设备真落库 → 轮询回读模拟器真值 → 命令下发后模拟器
  `last_cmd` 到位（`dxc/sim/cmd/set {"outlet":4}`）→ 快照 token 脱敏且 `has_secret=true`、
  不带 token 再存密钥仍可用 → `unknown-command` / `invalid-arg` 拒绝 →
  `none` 设备走自定义命令被 `access-not-custom` 挡住且无 customs runtime 条目 → 4 台全部删除无残留。
  ② 新增探针 `e4-manual-save.cjs` **22 步 ALL PASS**（日志 `/root/dx-sim/e4-manual-save.log`）——
  专测本轮门控改动的落库后果：tower `auto` 落 5 继电器键 + `travel_timeout_sec=180` 后，
  以手动模式提交体（`config:{}`、无 `travel_timeout_sec`）重存 → 服务端**合并而非整体替换**
  `config_json`，键值/`travel_timeout_sec`/`access.protocol` 全保留且 `access_mode` 落 `manual`；
  `swr × vendor` → 回落 `custom` + `access.degraded='vendor-catalog-missing'`；
  存量 `manual` 电台状态 `unbound`（不再强制 `manual` 徽标）。
  **注意分母口径**：§10.7 记的"34 项"是更早一轮的旧版脚本计数，本轮脚本实测 **41 步**；
  两者不是同一份断言集，不得混用。
  **E4 未覆盖**：`vendor` 型号表设备的真实协议往返（rotctld/功放/矩阵厂商实现）、
  `serial-server` `via` 两态的硬件串口往返、camera 取流 → 仍不得据此写"设备页整体功能可用"。

**本轮新发现的同类缺陷（属 U1/根因 0 家族，已修）**：「不接入」时「自动/手动」控件仍在 DOM、
仅靠 CSS 藏 label —— 与事故根因「隐藏 ≠ 不产出」完全同一机理，且**在被点名的 rotator 之外的全部
6 个可控类型共用同一渲染函数**。已改为门控不产出，并新增 2 条门禁防止回归。

**第三轮新发现的第 3 个实例（同族，已修）**：分组门控用的 `manual` 读的是 `value.access_mode`（库值）
而非草稿态 `mode`，于是「改选手动 → 局部重绘」这条路径上 `dev-form` 不加 `is-manual`、`conn` 组也不摘除
（E3 实测 `tw-1`：6 项继电器控件 `closest('[data-group]')='conn'` 且 `vis=true`）。
已改为同源取值（`devices-page.mjs:2442-2447`），新增门禁第 21 条，并按 R6 验完 6 型手动态。

**E3 顺带查出的表外发现**（当时登记为 [矩阵 §12 第 7/8 项](device-field-matrix.md)，
**第四轮已全部裁定并改码**，12 条裁定见 §12.1）：
`cfg_amp_brand` 全仓 0 命中（amp 复用通用 `cfg_brand`，与 `cfg_rotator_brand`/`cfg_switch_brand` 不对称）
→ 第四轮已改名 `cfg_amp_brand`（`devices-page.mjs:613/630/3020/4147`，落库键仍是 `config.brand`，无迁移）；
tower 的 `cfg_relay_url/relay_token/pulse_ms/up_channel/down_channel/limit_switch_type` 标
`data-group="conn"` → **裁定保持 `conn`**（原推荐迁 `custom` 已翻案作废：`groupVisible` 的 `custom`
分支 `device-field-matrix.mjs:98-99` 不看 `mode`，迁过去会让它们在「手动」下重新产出，正是本轮刚修并
经 E3/E4 验过的回归）；`travel_timeout_sec`（控件 `:2406` 无分组标注，但**模板层**由
`${groupVisible('conn', ctx) ? travel : ''}`（`:2463`）门控，提交 `:2972-2973` 有 `!== null` 守卫）
与 `install_offset_deg`（`:2403`，antenna 专属、恒产出）**第四轮仍未列入**矩阵 §4–§8 字段清单
→ 待按 T3/T6 补登记（下一轮待办，不得当作已交付）。

**脏数据留档**：`swr-1` 库存 `config.brand='dxcommander'` / `config.model='swr-bridge'`（界面已不产出
对应控件）；本轮遵守"不动存量"约束，未做迁移。`dx-compass-wall.service` 在本轮部署前约 7 小时
即被 SIGTERM 停止（非本轮回归），未擅自重启。


---

## 11. 测试计划

| 测试文件 | 新增用例 |
|---|---|
| `tests/devices.test.js` | 接入方式校验、旧配置回填、`none` 强制 manual、`access_json` 大小/字段/命令校验、秘钥脱敏 |
| 新增 `tests/custom-schema.test.js` | 字段/命令绑定、模板白名单、非法 URL/主题/地址 |
| 新增 `tests/custom-modbus.test.js` | MBAP/CRC/FC/字节序/32 位拼装 |
| 新增 `tests/custom-adapters.test.js` | 假 fetch/socket/mqtt 的 HTTP/TCP/UDP/MQTT 收发、超时、重试 |
| `tests/logger-compat.test.js` | 四家报文按设备来源过滤、身份匹配、HRD 限制 |
| `tests/seat-identity.test.js` | 来源不匹配不抢席位、单实例回落 |
| `tests/switch-link.test.js` | legacy fallback 不回归 |
| 新增 `tests/custom-serial.test.js` | 注入假 `SerialPort`：打开/写/帧边界（delimiter/length/silence）、DTR/RTS 初值、`per_command` 开关、串口唯一校验、`serial_available=false` 拒绝保存、被占用时的错误文案 |
| 新增 `tests/hamlib-catalog.test.js` | 型号表里每条 `hamlib_model` 与 Hamlib `rotlist.h`/`amplist.h` 编号一致（快照常量）、族号×100+序号换算、`support_level='hamlib'` 条目只暴露 rotctld/ampctld host+port 而不暴露原生字段、不出现未实现的 `32701` |
| 新增 `tests/switch-port-plan.test.js` | §4C：vendor 型号端口数只读且手填不符只置 `mismatch`；custom 矩阵几进几出生效、切换器 `in_count` 恒 1；命令 `outlet/port` 越界拒绝；改端口数后位图清空并重读 |
| 新增 `tests/protocol-boundary.test.js` | §4B 三条边界：保留 `topic_prefix`、保留 `route.type`、自定义 HTTP 指向自身 `/api/` 一律拒绝；官方预设与自定义设备共存不串台 |
| 新增 `tests/custom-expr.test.js` | §6.6 解释器：白名单函数/运算符正确求值、未知标识符与未知函数保存期拒绝、长度与节点数超限、步数上限、`eval`/`Function`/`vm` 与循环/赋值一律解析失败、脚本优先于 `transform` |
| `tests/architecture.test.js` | flow.json 新节点/接口接线、`pollCustoms` 调用 |
| `tests/i18n-dictionary.test.mjs` | 新增键中英文对称；字面 `t()` 键允许点号；`public/**` + `lib/**` 里所有 `dev.*` 形态键必须在 11 种语言都有条目 |

浏览器验收（`browser_use`）：

1. 设备页新建自定义设备 → 选 Modbus TCP → 填地址/字段/命令 → 保存；
2. 刷新后字段表、命令表、控制面板都在；
3. 点控制按钮，服务端返回 202，状态卡出现回读值或明确错误；
4. 切「不接入」，通信字段与控制面板消失，席位（电台）仍在；
5. 切「原厂协议」，品牌/型号/协议字段正确显示；
6. 电台改来源后，非对应来源的报文不再挂到该电台；
7. 自定义协议选「通用串口私有协议」→「本地 COM」：无 serialport 时选项置灰并显示原因，
   有时能列出 COM 口且重复占用被拒绝；
8. 原厂协议选一个 `support_level='hamlib'` 型号：只出现 rotctld host/port + 命令示例，
   无任何「未验证」标注，控制面板表现与其他型号一致（决议 12、13）。

---

## 12. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| flow.json 改动大 | 整个 flows 可能起不来 | 只加节点/字段，不改既有 id；改完 `JSON.parse` + `architecture.test.js` |
| 旧配置迁移错误 | 设备突然离线 | 只回填 `access_method=''`；`access_json={}` 走 legacy fallback；先拿旧库副本演练 |
| 串口服务器独占连接 | 同一串口多设备互相打断 | 每串口一条 TCP 连接 + 全局串行队列；配置时提示「同一 serialN 只能接一台」 |
| Modbus 地址口径不一致 | 读写错寄存器 | 界面明确「0-based 地址 / 40001 风格」二选一；保存时回显换算；提供 probe |
| HRD 报文无法区分谱系 | 电台挂错日志 | 允许 `source_ip/port` 补充身份；诊断面板；文档写清限制 |
| 自定义模板被滥用 | 命令注入/SSRF | 白名单占位符、禁 eval、限制 URL scheme/大小/超时 |
| 手动设备语义变化 | 旧用户操作习惯被打断 | `none` 强制 manual；vendor/custom 保留 auto/manual；迁移不强制改 |
| 设备页单文件过大 | 回归风险 | 新增函数分区、事件委托；只重绘局部容器；补浏览器验收 |
| 轮询放大 | 页面变慢/设备压力 | 每设备独立间隔、并发上限、失败退避、只轮询可读字段 |
| 新增原生依赖 `serialport` | 离线站点装不上 / Node 24 无预编译 | 降级为 `optionalDependencies` + 运行时探测；装不上就只禁用「本地 COM」，其余协议照常；先跑 `npm i serialport --no-save` 验证 |
| 自定义脚本变成 RCE | 用户表达式被当代码执行 | 只做受限表达式解释器（§6.6）：不用 `eval`/`Function`/`vm`，函数与标识符白名单、长度/节点/步数上限、保存期即校验；脚本入口藏在高级设置但服务端仍全量校验 |
| COM 口独占与热插拔 | 打开失败、换插口后设备永久离线 | 保存时全表唯一校验；打开失败错误里点名可能的占用者（rotctld）；诊断面板「重新选择串口」；文档写清不自动跟随枚举 |
| rotctld 代理把故障转移给用户进程 | 用户以为「原厂支持」却没人起 daemon | 设备页显示可复制命令行 + 联调按钮只测 TCP 连通性；未连上时状态显示「等待 rotctld」而非「离线」 |
| 自定义 HTTP 回打本机 `/api/` | 控制环路、绕过租约 | SSRF 规则禁止自身 origin 与 `/api/` 前缀（`access.url.self_reference`） |
| 自定义设备与官方 JSON 主题串台 | 两台设备互相冒充在线 | `topic_prefix` 保留模式校验（§4B #2）；官方设备只走 vendor 家族预设 |
| i18n 键漂移 | 中英文不一致 | 逐键对称；跑 `i18n-dictionary.test.mjs` |
| 自定义设备无回读 | 界面显示假状态 | 明确区分「已下发」与「已回读」；无回读只显示 commanded |

---

## 13. 决议记录与剩余问题

### 13.1 已确认（2026-12-15 用户拍板，已并入本方案）

1. **电台不做 CAT 控制**：电台只作为日志/状态来源（N1MM 系报文），不下发频率、模式、PTT。
   因此 Hamlib 的 1235 个 rig 型号与 `rigctld`（4532）全部**不在本项目范围**（§4A.1），
   电台的 `access_method` 存报文来源（`n1mm|hrd|dxlog|tr4w`）但不建控制链路，对下发层恒等价于
   `none`，§3.5 的迁移规则成立。
2. **席位由用户自行绑定电台，本次保持不变**：沿用 `config.seat` + `seatPlan()` 派生链路
   （`docs/seat-radio-binding-refactor-plan.md` 已实施），本次只加「报文来源」过滤，
   不改席位模型、不做自动认领；非电台设备仍没有席位。
3. **摄像头不涉及改动**：保持现状（既有 `access_mode` + RTSP/ONVIF 字段），不进入
   `none/vendor/custom` 三选一。
4. **接受 HRD 的能力限制**：HRD Logbook 不保证连续 `RadioInfo`，按「最近一条 QSO」更新
   频率/模式，界面标注「HRD 来源仅提供事件级状态」，席位活跃继续走 `seat-identity`
   的 `explicit`/`source` 通道（§9.3）。
5. **支持本地 COM 直连**：只支持原生 COM；USB 转 COM 视系统内置驱动是否暴露标准 COM 口。
   → 新增 `serialport` 可选依赖 + 运行时降级 + 串口全局唯一校验 + `resolveFor()`
   新增 `serial_local` 寻址（§5.8），并推翻原「不引入原生依赖」的风险对策（§12）。
6. **Hamlib 已核查**（§4A）：可用范围只有旋转器（60 型号 / 28 后端）与功放（4 款真实机型）；
   切换器 / 矩阵 / 塔 / BPF / 驻波表**没有** Hamlib 后端（Array Solutions 只有未实现的占位宏）。
   本平台不引入 Hamlib 本体、不代管 `rotctld`/`ampctld` 进程，只做「原生实现」或「rotctld 代理」
   两条路径。
7. **官方设备 JSON 协议已核查**（§4B）：与自定义七协议无语义冲突，7 处边界已定规则；
   官方协议改为自定义内核之上的 vendor 预设，不再另开第二条 MQTT/HTTP 链路。

第二轮拍板（2026-12-15 续）：

8. **串口服务器不显示「接入方式」选择器**：`type='serial'` 只作为自定义串口协议的上游端点，
   表单不出三选一（§4.1、§8.2）。
9. **无源设备固定「不接入」**：天线、合路器、BPF、dummy/term 等被动件不出协议下拉，
   `access_method` 恒为 `none`（§3.3、§3.5）；`access_mode` 不在迁移时改写，「等价 manual」
   由 Phase 1 的下发门控表达，避免回填动到存量行为（见 §10 Phase 0 实施记录 1）。
10. **自定义命令保留多字段绑定**：一条命令最多 8 个 `bindings`，绑定顺序即发送顺序
    （矩阵 in/out、波段码 + 锁存选通需要两条写操作，§6.2、§6.3）。
11. **提供脚本能力，入口折叠在「高级设置」内**：字段/命令的值变换允许写表达式脚本，
    默认折叠、不展开就看不到；实现为受限表达式解释器，**不使用 `eval` / `new Function`**（§6.6、§7.5）。
12. **界面不显示「未在本平台验证」与 `support_level` 徽标**：`support_level` 降级为型号表的
    内部元数据（供维护与测试断言），前端不渲染任何等级标识或免责标注（§4.4、§4A.4、§8.3）。
13. **`support_level='hamlib'` 的代理型号在控制面板直接下发**：与其他型号同权同责，
    不加二次确认、不加标注；链路不通就走既有 `comm_error` / 离线诊断（§8.3、§4A）。
14. **`serialport` 写进 `optionalDependencies`**：装不上只禁用「本地 COM」，不影响 `npm install`
    与 flows 启动；运行时探测 + 诊断面板显示「串口能力：可用/不可用」（§5.8、§10 Phase 0）。
15. **切换器 / 矩阵的射频端口数**：原厂协议按型号自带端口数**只读生成**；自定义设备允许用户
    设置——矩阵「几进几出」、切换器固定 1 进只填「几出」（§4C）。

### 13.2 剩余待确认

1. **脚本能力的具体边界**：函数白名单是否够用（`min/max/clamp/round/floor/ceil/abs/mod/band/
   map/bit/bitset/bitclear`）、是否允许读同设备其他字段的当前值（建议只允许 `args.*` 与当前
   字段旧值），在 Phase 2 落 `lib/devices/custom/expr.js` 前定稿即可。
2. **射频端口数上限**：§4C 暂定 switch 出 ≤64、matrix 进 ≤16 且出 ≤32、`in×out ≤256`；
   若基地存在更大规模矩阵需在 Phase 1 前放宽。

（原第 1 项「`serialport` 写在哪个字段」已定：`optionalDependencies`，见决议 14。）

---

## 14. 不做的事（本次范围外）

- 不重写现有原厂协议实现，不做第二套 rotctld/MQTT/继电器代码（Phase 5 的官方 JSON 协议预设
  复用自定义内核同一套适配器，不另开链路，见 §4B、§13.1）；
- 不引入设备自动发现（除现有摄像头 ONVIF）；
- 不做自定义协议的可视化帧编辑器（只做字段表 + JSON 高级模式）；
- 不做电台 CAT 控制（决议 1）：Hamlib 的 rig 后端、`rigctld`、`rigctl` 命令集全部不涉及；
- 不链接 Hamlib C 库、不做 FFI、不由本平台拉起/守护 `rotctld`、`ampctld` 进程（§4A.4）；
- 不捆绑 USB 转串口厂商驱动，也不探测非标准 COM 设备（决议 5）；
- 不改动摄像头配置与播放链路（决议 3）；
- 不改变现有 RF 拓扑、TX 互锁、租约、审计与席位投影规则；
  端口数只影响 `port_plan` 的来源与校验，不改 `outputPortKey()` 的 `ant<N>`/`out<N>` 命名（§4C）；
- 不删除任何旧配置列或旧数据。
