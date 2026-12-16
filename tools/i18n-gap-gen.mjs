/* i18n 回落字典生成器
   ------------------------------------------------------------------
   用法：  node tools/i18n-gap-gen.mjs [--check]
   输入：  public/js/i18n.js      （权威 zh/en + 全部回落块合并后的字典）
           public/js/i18n-gap.js  （已有人工译文，本文件的格式与顺序来源）
   输出：  public/js/i18n-gap.js

   --check 只报告将要发生的变化，不写文件。

   规则（刻意保守，只动确实失真的行）：
   1. 主字典里已经不存在的键 -> 删除该条（死键）。
   2. 主字典语义被改写、旧译文已经失真的键（见 STALE）-> 按新语义重写译文。
   3. 其余条目原样保留（包括值恰好与英文相同的条目，避免无意义 diff）。
   4. 主字典新增但这里没有译文的键不写入本文件：i18n.js 末尾的合并逻辑让
      它们回落英文，等补齐译文后再往对应语言块加一行。

   文件头注释、IIFE 包装、缩进、键顺序全部沿用原文件，保证 diff 只包含真实变化。 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const DICT = path.join(ROOT, 'public/js/i18n.js');
const GAP = path.join(ROOT, 'public/js/i18n-gap.js');
const CHECK = process.argv.includes('--check');

/* i18n.js 没有 window/module 导出（顶层 const 是脚本级词法绑定），
   所以先跑 i18n-gap.js（它自己写 globalThis.I18N_GAP），再跑 i18n.js，
   最后把合并完的 I18N 挂到 globalThis 上取回。 */
function loadDictionary() {
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(
        fs.readFileSync(GAP, 'utf8') + '\n'
        + fs.readFileSync(DICT, 'utf8') + '\nglobalThis.__d = I18N;',
        sandbox, { filename: DICT });
    return sandbox.__d;
}

/* 主字典本轮整改中被「通用化 / 中性化」的键，旧译文已失真。
   对应的主字典新值：
     dev.config.host          '地址' / 'Host'                    （原 'rotctld 地址'）
     dev.config.port          '端口' / 'Port'                    （原 'rotctld 端口'）
     op.radio.waiting         '等待日志软件 RadioInfo' / 'Waiting for logger RadioInfo'
     settings.seat.empty      '尚未收到可识别的日志软件报文。' / 'No identifiable logger packet received yet.'
     settings.contest.derived '…由日志软件报文自动判定。' / '… derived from logger packets.'
     dev.error.transport-not-configured
                              '该设备尚未配置接入通道，无法下发命令'（原 '未配置设备地址'）
                              —— 触发点不止"地址"：relay.js:54/56 无 relay_url、
                                 rotator-link.js:414/425/437 取不到链路、switch-link.js:796/957 无地址。
   rotctld 专有文案已迁到 dev.config.rotctldHost / dev.config.rotctldPort。 */
const STALE = {
    'dev.error.transport-not-configured': {
        de: 'Für dieses Gerät ist kein Zugangskanal konfiguriert; Befehl kann nicht gesendet werden',
        fr: "Aucun canal d'accès n'est configuré pour cet appareil ; impossible d'envoyer la commande",
        es: 'Este dispositivo no tiene canal de acceso configurado; no se puede enviar el comando',
        pt: 'Este dispositivo não tem canal de acesso configurado; não é possível enviar o comando',
        ru: 'Для этого устройства не настроен канал доступа; команду невозможно отправить',
        it: 'Per questo dispositivo non è configurato un canale di accesso; impossibile inviare il comando',
        ar: 'لم يتم تكوين قناة وصول لهذا الجهاز؛ لا يمكن إرسال الأمر',
        ko: '이 장치에 접속 채널이 구성되지 않아 명령을 보낼 수 없습니다',
        ja: 'この機器はアクセスチャネルが未設定のため、コマンドを送信できません'
    },
    'dev.config.host': {
        de: 'Host', fr: 'Hôte', es: 'Host', pt: 'Host', ru: 'Хост',
        it: 'Host', ar: 'المضيف', ko: '호스트', ja: 'ホスト'
    },
    'dev.config.port': {
        de: 'Port', fr: 'Port', es: 'Puerto', pt: 'Porta', ru: 'Порт',
        it: 'Porta', ar: 'المنفذ', ko: '포트', ja: 'ポート'
    },
    'op.radio.waiting': {
        de: 'Warten auf Logbuch-RadioInfo',
        fr: 'En attente du RadioInfo du journal',
        es: 'Esperando el RadioInfo del registro',
        pt: 'Aguardando o RadioInfo do registrador',
        ru: 'Жду RadioInfo из журнала',
        it: 'In attesa del RadioInfo del log',
        ar: 'في انتظار معلومات الراديو من السجل',
        ko: '로그 소프트웨어의 RadioInfo를 기다리는 중',
        ja: 'ログソフトの RadioInfo を待っています'
    },
    'settings.seat.empty': {
        de: 'Es wurde noch kein identifizierbares Logbuch-Paket empfangen.',
        fr: "Aucun paquet identifiable du journal n'a encore été reçu.",
        es: 'Aún no se ha recibido ningún paquete identificable del registro.',
        pt: 'Nenhum pacote identificável do registrador foi recebido ainda.',
        ru: 'Опознаваемый пакет журнала ещё не получен.',
        it: 'Nessun pacchetto identificabile del log ancora ricevuto.',
        ar: 'لم يتم تلقي أي حزمة محددة من السجل حتى الآن.',
        ko: '아직 식별 가능한 로그 소프트웨어 패킷이 수신되지 않았습니다.',
        ja: '識別可能なログソフトのパケットはまだ受信されていません。'
    },
    'settings.contest.derived': {
        de: 'Wertungsklasse, Leistungsklasse, erlaubte Modi/Bänder und die Mehrop-Rolle werden aus Logbuch-Paketen abgeleitet.',
        fr: 'Catégorie, classe de puissance, modes et bandes autorisés et rôle multi-op sont dérivés des paquets du journal.',
        es: 'Categoría, clase de potencia, modos y bandas permitidos y rol multioperador se derivan de los paquetes del registro.',
        pt: 'Categoria, classe de potência, modos e bandas permitidos e função multioperador são derivados dos pacotes do registrador.',
        ru: 'Категория, класс мощности, разрешённые режимы и диапазоны, роль в мульти-оп определяются из пакетов журнала.',
        it: 'Categoria, classe di potenza, modi e bande consentiti e ruolo multi-operatore sono derivati dai pacchetti del log.',
        ar: 'الفئة وفئة القدرة والأوضاع والنطاقات المسموحة ودور التعدد تُشتق من حزم السجل.',
        ko: '부문, 출력 등급, 허용 모드/밴드와 다중 운용 역할은 로그 소프트웨어 패킷에서 자동 판정합니다.',
        ja: '部門・出力クラス・許可モード/バンド・マルチオペ役割はすべてログソフトのパケットから自動判定します。'
    }
};

const dict = loadDictionary();
if (!dict || !dict.en || !dict.zh) {
    console.error('无法从 i18n.js 读取合并字典（缺 en/zh）');
    process.exit(1);
}

const src = fs.readFileSync(GAP, 'utf8');
if (!src.includes('\n        de: {\n')) {
    console.error('gap 文件结构与预期不符，拒绝写入');
    process.exit(1);
}

const LANG_LINE = /^ {8}([a-z]{2}): \{$/;
const ENTRY_LINE = /^ {12}"((?:[^"\\]|\\.)*)": ("(?:[^"\\]|\\.)*")(,?)$/;

const lines = src.split('\n');
const changes = [];
const counts = {};
const seen = new Set();
let lang = null;
let removed = 0;
let rewritten = 0;

for (let i = 0; i < lines.length; i += 1) {
    const lm = LANG_LINE.exec(lines[i]);
    if (lm) { lang = lm[1]; counts[lang] = 0; continue; }
    if (lang === null) continue;
    const em = ENTRY_LINE.exec(lines[i]);
    if (!em) continue;
    const key = JSON.parse('"' + em[1] + '"');
    const value = JSON.parse(em[2]);
    seen.add(lang + '\u0000' + key);
    counts[lang] += 1;
    if (dict.en[key] === undefined) {
        changes.push(`- ${lang} ${key} (L${i + 1}) 主字典已无此键，删除`);
        lines[i] = null;
        removed += 1;
        continue;
    }
    const nv = STALE[key] && STALE[key][lang];
    if (nv && nv !== value) {
        changes.push(`~ ${lang} ${key} (L${i + 1})\n    旧: ${value}\n    新: ${nv}`);
        lines[i] = '            ' + JSON.stringify(key) + ': ' + JSON.stringify(nv) + em[3];
        rewritten += 1;
    }
}

const outLines = lines.filter(l => l !== null);

/* gap 里没有条目、且该语言在主字典里仍等于英文 -> 该条回落英文，只报告。 */
const fallbacks = [];
for (const key of Object.keys(dict.en)) {
    const en = dict.en[key];
    for (const l of Object.keys(counts)) {
        if (seen.has(l + '\u0000' + key)) continue;
        if (dict[l] && dict[l][key] !== undefined && dict[l][key] !== en) continue;
        fallbacks.push(`${l}.${key}`);
    }
}

const kept = Object.values(counts).reduce((a, b) => a + b, 0) - removed;
if (CHECK) {
    console.log(changes.join('\n') || '（无变化）');
    console.log(`统计：改写 ${rewritten} 条，删除 ${removed} 条，保留 ${kept} 条。`);
    console.log(`回落英文的缺口条目：${fallbacks.length} 条`);
    console.log(fallbacks.slice(0, 60).join('\n'));
    process.exit(0);
}

fs.writeFileSync(GAP, outLines.join('\n'), 'utf8');
console.log(changes.join('\n') || '（译文无变化）');
console.log(`已重新生成 ${path.relative(ROOT, GAP)}：改写 ${rewritten} 条、删除 ${removed} 条、保留 ${kept} 条。`);
console.log(`回落英文的缺口条目：${fallbacks.length} 条。`);
