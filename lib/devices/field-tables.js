'use strict';

/**
 * 12 类设备的预置字段表（B1，服务端唯一真值源）。
 *
 * 起因：`config_json` 有哪些键、每个键怎么填，此前只存在于两处手写代码里 ——
 * `model.js` 的 `CONFIG_ALLOWED` 白名单（只管落库放行）与
 * `devices-page.mjs` 的 `if (value.type === 'camera') {…}` 渲染/提交分支（只管界面）。
 * 两侧没有对账，于是出现「前端 maxlength=60、后端上限 100」「白名单里有 swr 的 port、
 * 界面早就不产出」这类静默漂移（docs/device-field-matrix.md §5 cfg_port、§12.1 #4）。
 *
 * 本模块把「每个类型有哪些 config 字段」升格成一张可读、可下发、可断言的表：
 *   - 键集合必须 ⊆ `model.js` 的 `CONFIG_ALLOWED[type]`（装载即自检，写错直接报）；
 *   - 长度 / 数值范围取自 `model.js` 的真实校验常量与判定，界面不再自持数字；
 *   - 每个字段登记 `consumers`（真实读它的 file:line），填不出消费者的字段不进表；
 *   - 快照按 `snapshot.field_tables` 下发，界面按表产出控件与提交体；
 *   - 门禁 T15 逐格对账（tests/device-field-matrix.test.mjs）。
 *
 * 只管 `config_json`。独立列在 `COL_FIELDS`（B3，§1.1）；
 * 电台身份 / 自定义协议的字段在 `access_json`，由 §4 / §7 的 schema 下发，同样是服务端表驱动。
 *
 * 两种形态：
 *   1) 固定字段表（radio/swr/serial/camera/antenna/tower/bpf/combiner）——
 *      本表逐字段列出，界面完全按表渲染；
 *   2) 原厂型号表派生（amp/rotator/switch/matrix）——
 *      随型号变化的字段由各自型号表的 `definition.fields` 决定（那本身就是服务端下发的表），
 *      本表用 `derived: 'vendor_catalog'` 标注品牌/型号两个入口，
 *      并登记型号表之外那几条固定附加字段（进/出点数、通道映射、天线波段表等）。
 */

const model = require('./model.js');
const ampModels = require('./amp-models.js');
const rotatorModels = require('./rotator-models.js');
const switchModels = require('./switch-models.js');

/* ============================================================ 提交语义 */
/**
 * 界面提交时怎么处理这个控件的值。分成这几类而不是「全部一样」，
 * 是因为后端判定与既有修复确实要求不同（每条都在 consumers 里指到出处）：
 *   present      —— 控件在就取值（含空串，空串由服务端删键）；控件不在就不写该键
 *   flag         —— 复选框必须显式提交 true/false，缺键会被服务端当「不变」（§12.1 #5）
 *   password     —— 留空 = 沿用库里的旧值，不能写空串覆盖（投影时口令被剥掉）
 *   json-object  —— 文本域按 JSON 对象解析，失败抛 invalid-config-<key>
 *   json-array   —— 文本域按 JSON 数组解析，同上
 *   vendor-field —— 由原厂型号表决定，提交走型号表那条路径（不在本表的通用循环里）
 */

/** 文本长度上限直接引用 model.js 的真实校验表，界面不再自持数字。 */
function len(key) {
    return model.CONFIG_TEXT_LIMITS[key];
}

/* ============================================================ 型号表派生 */

/**
 * 四类原厂设备的「连接项」出处。这些字段随型号变化（`definition.fields`），
 * 手写进本表等于把 `*-models.js` 抄第三遍 —— 抄来的东西必然漂移。
 * 所以装载时直接从型号表派生成表行：长度取 `model.js` 的常量，
 * 型号表自己声明的那份由自检逐格对账，不一致就报在启动期。
 */
const VENDOR_SOURCES = {
    amp: {file: 'lib/devices/amp-models.js', catalog: () => ampModels.catalog()},
    rotator: {file: 'lib/devices/rotator-models.js', catalog: () => rotatorModels.catalog()},
    switch: {file: 'lib/devices/switch-models.js', catalog: () => switchModels.catalog('switch')},
    matrix: {file: 'lib/devices/switch-models.js', catalog: () => switchModels.catalog('matrix')}
};

/** 型号表里出现过的全部连接项定义（含 generic 兜底型号），按原序、允许重复。 */
function catalogFieldsFor(type) {
    const source = VENDOR_SOURCES[type];
    if (!source) return [];
    const out = [];
    const push = models => {
        for (const item of models || []) {
            for (const field of item.fields || []) out.push(field);
        }
    };
    const catalog = source.catalog();
    for (const brand of catalog.brands || []) push(brand.models);
    // switch-models 的 generic 按 type 分档（{switch:{...}, matrix:{...}}），amp/rotator 是单个型号。
    const generic = catalog.generic;
    push(Array.isArray(generic) ? generic : [generic && generic[type] ? generic[type] : generic]);
    return out;
}

/** 单个型号表字段定义 → 字段表行。 */
function vendorRow(type, field) {
    const source = VENDOR_SOURCES[type];
    const row = {
        key: field.key,
        // 控件名由渲染模块按 `cfg_${key}` 模板产出（D1 起 ampFieldHtml 已删除），这里不写死静态名字。
        control: null,
        label: field.label,
        group: 'vendor',
        input: field.type,
        derived: 'vendor_catalog',
        submit: field.type === 'password' ? 'password' : 'vendor-field',
        consumers: [`${source.file} catalog() ${type} 型号自带连接项`,
            'public/shared/field-table-render.mjs renderFieldRow 按 definition.fields 产出的行渲染控件',
            `lib/devices/model.js CONFIG_ALLOWED.${type} 落库放行`]
    };
    if (field.type === 'number') {
        if (typeof field.min === 'number') row.min = field.min;
        if (typeof field.max === 'number') row.max = field.max;
        if (typeof field.step === 'number') row.step = field.step;
    } else if (field.type === 'select') {
        row.options = (field.options || []).map(item => String(item.value));
        row.optionLabels = (field.options || []).map(item => item.label);
    } else {
        row.maxlength = len(field.key);
    }
    if (field.default !== undefined) row.display = field.default;
    if (field.placeholder) row.placeholder = field.placeholder;
    if (field.required) row.required = true;
    return row;
}

/** 该类型型号表连接项的去重表行（本表已手写登记的键不再重复派生）。 */
function vendorRows(type, handwritten) {
    const rows = new Map();
    for (const field of catalogFieldsFor(type)) {
        if (handwritten.includes(field.key) || rows.has(field.key)) continue;
        rows.set(field.key, vendorRow(type, field));
    }
    return [...rows.values()];
}

/**
 * 后端白名单放行、界面却不产出控件的键。
 * 这类键必须逐条登记，否则就是「落库路径通着、没人认领」的静默字段（B1 要杀的正是它）：
 * `input:'none'` 表示不渲染，`consumers` 写清真实读它的代码和「为什么不放界面上」。
 */
function internalRow(key, consumers, extra) {
    return Object.assign({key, control: null, group: 'vendor', input: 'none', consumers}, extra || {});
}

/* ============================================================ 字段表 */

const FIELD_TABLES = {
    /* -------- 电台：config 只剩席位归属；身份在 access_json.identity（§4），不在本表 -------- */
    radio: [
        {
            key: 'seat',
            control: 'cfg_seat',
            label: 'dev.seat.assign',
            group: 'identity',
            input: 'select',
            optionsFrom: 'seats',
            submit: 'present',
            consumers: ['lib/devices/model.js:276 席位号 1..99 校验',
                'lib/devices/ownership.js:144 seatForRadio 按席位取实体（identity 已迁 access_json 后的关联途径）',
                'lib/devices/service.js:542 快照按 seat 挂电台实体',
                'public/js/pages/op-page.mjs:174 席位下拉与命令归属']
        }
    ],

    /* -------- 驻波比：只填 Node-RED 上报的主机；config.port 已按 §5 摘除（零消费者） -------- */
    swr: [
        {
            key: 'host',
            control: 'cfg_host',
            label: 'dev.config.reportHost',
            group: 'report',
            input: 'text',
            maxlength: len('host'),
            submit: 'present',
            consumers: ['lib/devices/service.js:158 有 host 才算已配置',
                'lib/devices/service.js:222 上报源按 host 对账',
                'lib/devices/service.js:225 缺 host 投影 no-source']
        },
        {
            key: 'port',
            control: null,
            group: 'report',
            input: 'none',
            legacy: true,
            consumers: ['lib/devices/model.js:70 CONFIG_ALLOWED.swr 仍允许存（存量行不报错）',
                '全 lib 零消费者，界面已不产出该控件（§5）']
        }
    ],

    /* -------- 串口服务器：七个字段全在 physical，取值域直接来自 model.js 常量 -------- */
    serial: [
        {
            key: 'host',
            control: 'cfg_host',
            label: 'dev.config.host',
            group: 'physical',
            input: 'text',
            maxlength: len('host'),
            submit: 'present',
            consumers: ['lib/devices/control.js:172 串口服务器地址建链', 'lib/devices/custom/tcp.js:25 TCP 连接目标']
        },
        {
            key: 'port',
            control: 'cfg_port',
            label: 'dev.config.listenPort',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 65535,
            submit: 'present',
            consumers: ['lib/devices/control.js:173 端口建链', 'lib/devices/model.js:263 端口 1..65535 校验']
        },
        {
            key: 'port_count',
            control: 'cfg_port_count',
            label: 'dev.config.serialPorts',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 16,
            display: 4,
            submit: 'present',
            consumers: ['lib/devices/model.js:342 端口数 1..16 校验', 'lib/devices/rf.js:159 串口服务器端口面板']
        },
        {
            key: 'baud',
            control: 'cfg_baud',
            label: 'dev.config.baud',
            group: 'physical',
            input: 'select',
            options: model.SERIAL_BAUD.map(String),
            display: 9600,
            submit: 'present',
            consumers: ['lib/devices/model.js:229 baud ∈ SERIAL_BAUD 校验',
                'lib/devices/custom/serial.js:31 baudRate',
                'lib/devices/control.js:157 建链参数']
        },
        {
            key: 'data_bits',
            control: 'cfg_data_bits',
            label: 'dev.config.dataBits',
            group: 'physical',
            input: 'select',
            options: ['5', '6', '7', '8'],
            display: 8,
            submit: 'present',
            consumers: ['lib/devices/model.js:237 数据位 5..8 校验', 'lib/devices/custom/serial.js:32 dataBits']
        },
        {
            key: 'stop_bits',
            control: 'cfg_stop_bits',
            label: 'dev.config.stopBits',
            group: 'physical',
            input: 'select',
            options: ['1', '2'],
            display: 1,
            submit: 'present',
            consumers: ['lib/devices/model.js:245 停止位只允许 1/2 校验', 'lib/devices/custom/serial.js:33 stopBits']
        },
        {
            key: 'parity',
            control: 'cfg_parity',
            label: 'dev.config.parity',
            group: 'physical',
            input: 'select',
            options: model.SERIAL_PARITY,
            display: 'none',
            submit: 'present',
            consumers: ['lib/devices/model.js:252 parity ∈ SERIAL_PARITY 校验',
                'lib/devices/custom/serial.js:34 parity',
                'lib/devices/control.js:160 缺省 none']
        }
    ],

    /* -------- 摄像头：取流地址表；protocol 取值域 = CONFIG_PROTOCOLS.camera -------- */
    camera: [
        {
            key: 'host',
            control: 'cfg_host',
            label: 'dev.cam.host',
            group: 'physical',
            input: 'text',
            maxlength: len('host'),
            submit: 'present',
            consumers: ['lib/cameras/hub.js:48 取流地址签名', 'lib/cameras/ingest-snapshot.js:19 抓帧主机']
        },
        {
            key: 'port',
            control: 'cfg_port',
            label: 'dev.cam.port',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 65535,
            submit: 'present',
            consumers: ['lib/cameras/ingest-snapshot.js:19 缺省 80', 'lib/cameras/ingest-rtsp.js:52 缺省 554']
        },
        {
            key: 'protocol',
            control: 'cfg_protocol',
            label: 'dev.cam.protocol',
            group: 'physical',
            input: 'select',
            options: model.CONFIG_PROTOCOLS.camera,
            display: 'onvif',
            submit: 'present',
            submitDefault: 'onvif',
            consumers: ['lib/devices/model.js:114 CONFIG_PROTOCOLS.camera 取值域',
                'lib/cameras/hub.js:43 按协议取默认帧率']
        },
        {
            key: 'username',
            control: 'cfg_username',
            label: 'dev.cam.user',
            group: 'physical',
            input: 'text',
            maxlength: len('username'),
            submit: 'present',
            consumers: ['lib/cameras/net.js:152 Basic/Digest 鉴权用户名', 'lib/cameras/onvif.js:53 WSSE 用户名']
        },
        {
            key: 'password',
            control: 'cfg_password',
            label: 'dev.cam.pass',
            group: 'physical',
            input: 'password',
            maxlength: len('password'),
            placeholder: 'dev.config.keepPassword',
            submit: 'password',
            consumers: ['lib/cameras/net.js:133 Basic 口令',
                'lib/cameras/onvif.js:43 WSSE 摘要（快照投影剥掉，见 §4 摄像头）']
        },
        {
            key: 'snapshot_url',
            control: 'cfg_snapshot_url',
            label: 'dev.cam.snapshotUrl',
            group: 'physical',
            input: 'text',
            maxlength: len('snapshot_url'),
            submit: 'present',
            consumers: ['lib/devices/model.js:206 必须 http(s):// 开头',
                'lib/cameras/ingest-snapshot.js:20 优先于 host 拼装']
        },
        {
            key: 'stream_url',
            control: 'cfg_stream_url',
            label: 'dev.cam.streamUrl',
            group: 'physical',
            input: 'text',
            maxlength: len('stream_url'),
            submit: 'present',
            consumers: ['lib/devices/model.js:206 必须 http(s)/rtsp/rtmp 开头',
                'lib/cameras/ingest-rtsp.js:52 优先于 host 拼装']
        },
        {
            key: 'fps',
            control: 'cfg_fps',
            label: 'dev.cam.fps',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 30,
            submit: 'present',
            consumers: ['lib/devices/model.js:310 fps 1..30 校验',
                'lib/cameras/ingest-snapshot.js:22 抓帧频率',
                'lib/cameras/ingest-rtsp.js:51 ffmpeg fps 滤镜']
        },
        {
            key: null,
            control: 'data-cam-discover',
            label: 'dev.cam.discover',
            group: 'physical',
            input: 'widget',
            widget: 'camera-discover',
            consumers: ['public/js/pages/devices-page.mjs discoverCameras → POST /api/devices/cameras/discover']
        }
    ],

    /* -------- 天线：波段 / 安装偏移是独立列（COL_FIELDS），这里只有两个 config 属性 -------- */
    antenna: [
        {
            key: 'preferred',
            control: 'cfg_preferred',
            label: 'dev.form.preferred',
            group: 'physical',
            input: 'checkbox',
            submit: 'flag',
            consumers: ['lib/devices/band-link.js:184 波段链路读 preferred',
                'lib/devices/ownership.js:321 三色归属投影',
                'lib/devices/model.js:350 勾上落 true、取消删键']
        },
        {
            key: 'camera',
            control: 'cfg_camera',
            label: 'dev.cam.bind',
            group: 'physical',
            input: 'devices-select',
            pickType: 'camera',
            noneLabel: 'dev.cam.bindNone',
            maxlength: len('camera'),
            submit: 'present',
            consumers: ['public/js/pages/op-page.mjs:1813 视频面板按绑定换源',
                'public/js/pages/op-page.mjs:1847 摄像头卡片按 id 取流']
        }
    ],

    /* -------- 塔：连接项归 conn（§6 U4：不接入 / 手动时整组不产出，提交侧同样按元素存在取值） -------- */
    tower: [
        {
            key: 'relay_url',
            control: 'cfg_relay_url',
            label: 'dev.config.relayUrl',
            group: 'conn',
            input: 'text',
            maxlength: len('relay_url'),
            submit: 'present',
            consumers: ['lib/devices/relay.js:36 POST 目标', 'lib/devices/model.js:201 必须是 http(s) URL']
        },
        {
            key: 'relay_token',
            control: 'cfg_relay_token',
            label: 'dev.config.relayToken',
            group: 'conn',
            input: 'password',
            maxlength: len('relay_token'),
            placeholder: 'dev.config.keepToken',
            submit: 'password',
            consumers: ['lib/devices/relay.js:60 X-Relay-Token 头（快照投影剥掉，留空即不改）']
        },
        {
            key: 'pulse_ms',
            control: 'cfg_pulse_ms',
            label: 'dev.config.pulse',
            group: 'conn',
            input: 'number',
            min: 50,
            max: 5000,
            submit: 'present',
            consumers: ['lib/devices/model.js:298 脉冲 50..5000 校验',
                'lib/devices/relay.js:104 请求体 pulse_ms',
                'lib/devices/commands.js:209 下发链路']
        },
        {
            key: 'limit_switch_type',
            control: 'cfg_limit_switch_type',
            label: 'dev.config.limitSwitchType',
            group: 'conn',
            input: 'select',
            options: ['NO', 'NC'],
            optionLabels: ['dev.config.limitNO', 'dev.config.limitNC'],
            display: 'NO',
            submit: 'present',
            submitDefault: 'NO',
            consumers: ['lib/devices/model.js:322 只接受 NO/NC', 'lib/devices/tower.js:75 限位判定读塔自己的配置']
        },
        {
            key: 'up_channel',
            control: 'cfg_up_channel',
            label: 'dev.config.upChannel',
            group: 'conn',
            input: 'number',
            min: 0,
            max: 255,
            submit: 'present',
            consumers: ['lib/devices/model.js:330 CONFIG_CHANNEL_KEYS 校验', 'lib/devices/tower.js 升塔通道']
        },
        {
            key: 'down_channel',
            control: 'cfg_down_channel',
            label: 'dev.config.downChannel',
            group: 'conn',
            input: 'number',
            min: 0,
            max: 255,
            submit: 'present',
            consumers: ['lib/devices/model.js:330 CONFIG_CHANNEL_KEYS 校验', 'lib/devices/tower.js 降塔通道']
        },
        {
            key: 'channels',
            control: null,
            label: 'dev.config.channels',
            group: 'conn',
            input: 'none',
            legacy: true,
            consumers: ['lib/devices/commands.js:215 通道名展示（塔用 up/down_channel 命名，界面不产出该文本域）']
        }
    ],

    /* -------- 无源件：波段走 COL_FIELDS 的 bands 列，config 一个键都不该有 -------- */
    bpf: [],
    combiner: [],

    /* -------- 以下四类的可变字段由原厂型号表 definition.fields 决定 -------- */
    amp: [
        {
            key: 'brand',
            control: 'cfg_amp_brand',
            label: 'dev.config.brand',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/amp-models.js:105 品牌表定义型号清单（切品牌清空型号）',
                '控件名带 amp_ 前缀，与自定义区的 cfg_brand 区分（§12.1 #8）']
        },
        {
            key: 'model',
            control: 'cfg_amp_model',
            label: 'dev.config.ampModel',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/amp-models.js definition.fields 随型号产出控件',
                'lib/devices/amp-link.js:74 建链判定读型号']
        },
        ...vendorRows('amp', ['brand', 'model']),
        /* 白名单放行但界面不产出控件的三个键 —— 逐条认领，不留静默字段 */
        internalRow('protocol', [
            'lib/devices/model.js:212 protocol 取值域 = CONFIG_PROTOCOLS.amp ∪ ampModels.protocols()',
            'lib/devices/amp-models.js transportOf() 协议由型号 definition 决定，界面只显示解析结果']),
        internalRow('hamlib_model', [
            'lib/devices/custom/vendor.js:37 hamlibMeta() 取型号自带编号（用户不填）']),
        internalRow('hamlib_backend', [
            'lib/devices/custom/vendor.js:40 同上，决定 rigctl/rotctl 后端名'])
    ],
    rotator: [
        {
            key: 'brand',
            control: 'cfg_rotator_brand',
            label: 'dev.config.brand',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/rotator-models.js catalog() 品牌清单（含 C1 实测的 hamlib 编号）']
        },
        {
            key: 'model',
            control: 'cfg_rotator_model',
            label: 'dev.config.rotatorModel',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/rotator-models.js definition.fields 随型号产出控件',
                'lib/devices/rotator-link.js:353 按型号建链']
        },
        {
            key: 'protocol',
            control: 'cfg_rotator_protocol',
            label: 'dev.config.protocol',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'present',
            consumers: ['lib/devices/model.js:114 CONFIG_PROTOCOLS.rotator ∪ rotatorModels.protocols() 取值域',
                'lib/devices/rotator-link.js:353 按协议建链']
        },
        ...vendorRows('rotator', ['brand', 'model', 'protocol']),
        /* 转子走串口服务器/型号自带串口参数：界面只出 host/port/link_access/serial_port，
           波特率四项由建链侧按串口服务器配置或型号默认取值，不在设备面板重复一份。 */
        internalRow('baud', ['lib/devices/control.js:157 建链串口参数（缺省 9600）',
            'lib/devices/model.js:229 白名单放行时仍按 SERIAL_BAUD 校验']),
        internalRow('data_bits', ['lib/devices/control.js:158 建链串口参数（缺省 8）',
            'lib/devices/model.js:237 数据位 5..8 校验']),
        internalRow('stop_bits', ['lib/devices/control.js:159 建链串口参数（缺省 1）',
            'lib/devices/model.js:245 停止位只允许 1/2 校验']),
        internalRow('parity', ['lib/devices/control.js:160 建链串口参数（缺省 none）',
            'lib/devices/model.js:252 parity ∈ SERIAL_PARITY 校验']),
        internalRow('hamlib_model', ['lib/devices/rotator-models.js:254 catalog() 下发 C1 实测编号',
            'lib/devices/custom/vendor.js:37 hamlibMeta() 起 rotctl 用']),
        internalRow('hamlib_backend', ['lib/devices/rotator-models.js:255 同上',
            'lib/devices/custom/vendor.js:40 后端名'])
    ],
    switch: [
        {
            key: 'brand',
            control: 'cfg_switch_brand',
            label: 'dev.config.brand',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/switch-models.js catalog("switch") 品牌清单']
        },
        {
            key: 'model',
            control: 'cfg_switch_model',
            label: 'dev.config.switchModel',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/switch-models.js definition.fields 随型号产出控件',
                'lib/devices/switch-models.js:355 手填路数与型号对账']
        },
        {
            key: 'out_count',
            control: 'cfg_out_count',
            label: 'dev.config.outCount',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 16,
            submit: 'present',
            consumers: ['lib/devices/model.js:342 端口数 1..16 校验',
                'lib/devices/access.js:455 路数上限校验',
                'lib/devices/rf.js:141 端口面板按路数生成',
                'lib/devices/commands.js:250 出口越界拒绝',
                'lib/devices/switch-link.js:920 读取路数']
        },
        {
            key: 'channels',
            control: 'cfg_channels',
            label: 'dev.config.channels',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-object',
            consumers: ['lib/devices/model.js:367 channels 键值清洗', 'lib/devices/commands.js:215 通道名展示']
        },
        {
            // 选了具体型号（非通用继电器板）才出该文本域，值=真实波段，键=型号定义端口。
            key: 'antenna_bands',
            control: 'cfg_antenna_bands',
            label: 'dev.switch.antennaBands',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-object',
            consumers: ['lib/devices/model.js:447 键=通道号 / 值=波段 校验',
                'lib/devices/switch-models.js:466 型号自带映射兜底']
        },
        {
            key: 'key_map',
            control: 'cfg_key_map',
            label: 'dev.switch.keyMap',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-array',
            consumers: ['lib/devices/model.js:467 数组校验',
                'lib/devices/switch-link.js:358 按键位取端口']
        },
        ...vendorRows('switch', ['brand', 'model', 'out_count', 'channels', 'antenna_bands', 'key_map']),
        internalRow('protocol', [
            'lib/devices/model.js:212 protocol 取值域 = CONFIG_PROTOCOLS.switch ∪ switchModels.protocols("switch")',
            'lib/devices/switch-models.js definition.protocol 由型号决定，界面只显示解析结果'])
    ],
    matrix: [
        {
            key: 'brand',
            control: 'cfg_switch_brand',
            label: 'dev.config.brand',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/switch-models.js catalog("matrix") 品牌清单（与 switch 共用一张表）']
        },
        {
            key: 'model',
            control: 'cfg_switch_model',
            label: 'dev.config.switchModel',
            group: 'vendor',
            input: 'select',
            derived: 'vendor_catalog',
            submit: 'vendor-field',
            consumers: ['lib/devices/switch-models.js definition.fields 随型号产出控件']
        },
        {
            key: 'in_count',
            control: 'cfg_in_count',
            label: 'dev.config.inCount',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 16,
            submit: 'present',
            consumers: ['lib/devices/model.js:342 端口数 1..16 校验',
                'lib/devices/access.js:431 几进校验（切换器恒 1）',
                'lib/devices/custom/schema.js:466 端口位图按 in×out 对账']
        },
        {
            key: 'out_count',
            control: 'cfg_out_count',
            label: 'dev.config.outCount',
            group: 'physical',
            input: 'number',
            min: 1,
            max: 16,
            submit: 'present',
            consumers: ['lib/devices/model.js:342 端口数 1..16 校验',
                'lib/devices/access.js:455 几出校验',
                'lib/devices/custom/schema.js:467 端口位图对账']
        },
        {
            key: 'antenna_bands',
            control: 'cfg_antenna_bands',
            label: 'dev.switch.antennaBands',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-object',
            consumers: ['lib/devices/model.js:450 key ∈ 通道号 / value ∈ BAND_PATTERN 校验',
                'lib/devices/switch-models.js:466 型号自带映射兜底']
        },
        {
            key: 'key_map',
            control: 'cfg_key_map',
            label: 'dev.switch.keyMap',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-array',
            consumers: ['lib/devices/model.js:469 [{key,band,antenna_id}] 校验',
                'lib/devices/switch-link.js:358 按键位取端口']
        },
        {
            key: 'channels',
            control: 'cfg_channels',
            label: 'dev.config.channels',
            group: 'vendor',
            input: 'textarea',
            submit: 'json-object',
            consumers: ['lib/devices/model.js:367 channels 键值清洗', 'lib/devices/commands.js:215 通道名展示']
        },
        ...vendorRows('matrix',
            ['brand', 'model', 'in_count', 'out_count', 'antenna_bands', 'key_map', 'channels']),
        internalRow('protocol', [
            'lib/devices/model.js:212 protocol 取值域 = CONFIG_PROTOCOLS.matrix ∪ switchModels.protocols("matrix")',
            'lib/devices/switch-models.js definition.protocol 由型号决定，界面只显示解析结果'])
    ]
};

/* ============================================================ 查询与自检 */

const FIELD_TABLE_TYPES = Object.keys(FIELD_TABLES);

/** 该类型的字段表，原序返回（界面按表序渲染）。 */
function fieldsFor(type) {
    return FIELD_TABLES[String(type || '').toLowerCase()] || [];
}

/** 界面真正产出的控件字段（剔除 input='none' 的存量遗留行与型号表派生行）。 */
function editableFieldsFor(type) {
    return fieldsFor(type).filter(field => field.input !== 'none' && field.submit !== 'vendor-field');
}

/**
 * 该类型的 config 键是否由本表完全覆盖（覆盖 = 界面可以整段按表渲染，不需要类型分支）。
 * 无 config 字段的类型（bpf / combiner）也算覆盖 —— 本表说的就是「一个控件都不出」。
 */
function isTableDriven(type) {
    const fields = fieldsFor(type);
    if (!(type in FIELD_TABLES)) return false;
    return !fields.some(field => field.submit === 'vendor-field');
}

/**
 * 每格的读写口径（B2）——真值来源都是投影代码，不是表里拍脑袋写的标记：
 *   'wo' 只写不回显：`model.js:WRITE_ONLY_CONFIG_KEYS` 的键，`publicDevice()` 投影时删掉原值、
 *        派生 `has_<key>`，所以界面只能用「留空 = 沿用库里旧值」的口令控件（`submit:'password'`）；
 *   'ro' 只读：`input:'none'` 的存量键，界面不产出可编辑控件；
 *   'rw' 可读可写：其余（回显走 config，提交走 present/number/text 等常规口径）。
 */
function rwOf(field) {
    if (model.WRITE_ONLY_CONFIG_KEYS.includes(field.key)) return 'wo';
    if (field.input === 'none') return 'ro';
    return 'rw';
}

/** 下发给界面的紧凑表：只留渲染与提交要用的键，消费者出处留在服务端。 */
function fieldTableContract() {
    const out = {};
    for (const type of FIELD_TABLE_TYPES) {
        out.table_driven = out.table_driven || [];
        out[type] = fieldsFor(type).map(field => {
            const item = {};
            for (const key of ['key', 'control', 'label', 'group', 'input', 'options', 'optionLabels',
                'min', 'max', 'step', 'maxlength', 'display', 'submitDefault', 'submit', 'placeholder',
                'noneLabel', 'pickType', 'optionsFrom', 'derived', 'legacy', 'widget', 'required', 'rw']) {
                if (field[key] !== undefined) item[key] = field[key];
            }
            item.rw = rwOf(field);
            return item;
        });
        if (isTableDriven(type)) out.table_driven.push(type);
    }
    return out;
}

/** 受 `model.js CONFIG_TEXT_LIMITS` 约束的输入类型（长度只有一个出处）。 */
const TEXT_INPUTS = new Set(['text', 'password', 'url', 'textarea']);

/**
 * 装载即自检：表里写的键必须是该类型白名单真允许的键，反之白名单里界面能填的键也必须在表里。
 * 这条是 B1 的根 —— 白名单改了、表没改（或反过来），启动就该报，而不是等用户点保存。
 */
function selfCheck() {
    const problems = [];
    for (const type of FIELD_TABLE_TYPES) {
        const allowed = model.CONFIG_ALLOWED[type] || [];
        const fields = FIELD_TABLES[type];
        const seen = new Set();
        for (const field of fields) {
            if (field.input === 'widget') continue;
            if (!field.key) {
                problems.push(`${type}: 有一条既不是 widget 也没有 key`);
                continue;
            }
            if (!allowed.includes(field.key)) {
                problems.push(`${type}.${field.key} 不在 model.CONFIG_ALLOWED 白名单里`);
            }
            if (seen.has(field.key)) problems.push(`${type}.${field.key} 重复登记`);
            seen.add(field.key);
            // 型号表派生行的控件名由界面按 `cfg_${key}` 模板产出，这里不要求静态名字。
            const dynamic = field.derived === 'vendor_catalog' && !field.control;
            if (field.input !== 'none' && !field.control && !dynamic) {
                problems.push(`${type}.${field.key} 缺 control`);
            }
            // `input:'none'` 的存量行界面不渲染，因此不要求 label（label 是用户可见文案）。
            if (field.input !== 'none' && !field.label) problems.push(`${type}.${field.key} 缺 label`);
            if (!field.group) problems.push(`${type}.${field.key} 缺 group`);
            if (!field.consumers || !field.consumers.length) problems.push(`${type}.${field.key} 没有消费者出处`);
            // 读写口径（B2）：只写不回显的键必须是口令控件、且必须走「留空即不提交」的提交口径，
            // 否则界面会出一个「填进去却永不回显、留空还把库里旧值清掉」的假文本框。
            const rw = rwOf(field);
            if (rw === 'wo' && field.input !== 'password') {
                problems.push(`${type}.${field.key} 是只写不回显键，控件却不是 password`);
            }
            if (rw === 'wo' && field.submit !== 'password') {
                problems.push(`${type}.${field.key} 只写不回显，提交口径却不是 password（留空会覆盖库里旧值）`);
            }
            if (field.input === 'password' && rw !== 'wo') {
                problems.push(`${type}.${field.key} 用口令控件，却不在 model.WRITE_ONLY_CONFIG_KEYS 里`);
            }
            if (field.input === 'select' && !field.options && !field.optionsFrom &&
                field.derived !== 'vendor_catalog') {
                problems.push(`${type}.${field.key} 下拉既无 options 也无 optionsFrom`);
            }
            if (dynamic) {
                if (TEXT_INPUTS.has(field.input) && typeof field.maxlength !== 'number') {
                    problems.push(`${type}.${field.key} 型号表是文本项，model.js 却查无该键长度表`);
                }
                if (field.input === 'number' && (typeof field.min !== 'number' || typeof field.max !== 'number')) {
                    problems.push(`${type}.${field.key} 型号表的数值项缺 min/max`);
                }
                if (field.input === 'select' && !(field.options || []).length) {
                    problems.push(`${type}.${field.key} 型号表的下拉项为空`);
                }
            }
        }
        // 型号表自己写的长度必须等于 model.js 的长度表：两份数字并存必然漂移（界面按型号表渲染，
        // 后端按 CONFIG_TEXT_LIMITS 收，用户看到能填却报 invalid-config-<key>）。
        for (const field of catalogFieldsFor(type)) {
            if (!allowed.includes(field.key)) {
                problems.push(`${type} 型号表产出 ${field.key}，CONFIG_ALLOWED 却不收（保存即静默丢弃）`);
            }
            if (!TEXT_INPUTS.has(field.type)) continue;
            if (field.maxlength !== model.CONFIG_TEXT_LIMITS[field.key]) {
                problems.push(`${type} 型号表 ${field.key}.maxlength=${field.maxlength} ≠ model.js ${model.CONFIG_TEXT_LIMITS[field.key]}`);
            }
        }
        // 白名单里有、表里没登记 = 界面产不出、落库路径却通着（静默字段）。
        // 型号表派生行已并入本表，所以四类原厂设备同样要求全覆盖。
        const missing = allowed.filter(key => !seen.has(key));
        if (missing.length) problems.push(`${type} 白名单里的 ${missing.join('/')} 未在字段表登记`);
    }
    return problems;
}

const SELF_CHECK_PROBLEMS = selfCheck();

module.exports = {
    FIELD_TABLES,
    FIELD_TABLE_TYPES,
    SELF_CHECK_PROBLEMS,
    catalogFieldsFor,
    fieldsFor,
    editableFieldsFor,
    isTableDriven,
    rwOf,
    fieldTableContract
};
