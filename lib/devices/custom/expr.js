'use strict';

/**
 * 受限表达式解释器（§6.6，决议 11）。
 *
 * 自定义帧格式里总有声明式管线表达不了的换算：Prosistel 的 0..1000 反算、
 * 按波段查表选继电器码、把 az/el 打包进同一条四字节帧。这里给一段**纯表达式**
 * 作为高级设置里的逃生口，但用户输入绝不能变成服务端任意代码执行：
 *
 *   - 不用 eval / new Function / node:vm；
 *   - 词法 → Pratt 解析 → AST → 带步数上限的求值，全部在本文件内；
 *   - 未知标识符与未知函数在**保存时**就拒绝，不留到运行期才发现拼错。
 *
 * 语法：数字/字符串/数组字面量、变量、函数调用、静态成员（args.outlet）、
 *      下标（a[0]）、一元 + - !、二元 + - * / % ** 比较 && ||、三元 ?:。
 * 明确不支持：赋值、new、函数定义、箭头函数、循环、import、Date、Math.random。
 */

const MAX_LENGTH = 512;
const MAX_NODES = 128;
const MAX_STEPS = 10000;

/** 允许出现的变量名；args/fields 只读。 */
const VARIABLES = ['value', 'args', 'old', 'fields'];
const CONSTANTS = {true: true, false: false, null: null};
/** 反射入口一律不给：即使拿不到也没法调，但没有理由让它们出现在公式里。 */
const FORBIDDEN_MEMBERS = ['constructor', '__proto__', 'prototype'];

/** 函数白名单：全部是纯函数，不接受回调，不做 I/O。 */
const FUNCTIONS = {
    min: (...list) => Math.min(...list.map(toNumber)),
    max: (...list) => Math.max(...list.map(toNumber)),
    clamp: (value, low, high) => {
        const v = toNumber(value);
        const lo = toNumber(low);
        const hi = toNumber(high);
        return Math.min(Math.max(v, Math.min(lo, hi)), Math.max(lo, hi));
    },
    round: (value, digits) => {
        const v = toNumber(value);
        const d = Number.isFinite(Number(digits)) ? Math.max(0, Math.min(6, Number(digits))) : 0;
        const factor = Math.pow(10, d);
        return Math.round(v * factor) / factor;
    },
    floor: value => Math.floor(toNumber(value)),
    ceil: value => Math.ceil(toNumber(value)),
    abs: value => Math.abs(toNumber(value)),
    mod: (value, base) => {
        const v = toNumber(value);
        const b = toNumber(base);
        return b === 0 ? 0 : ((v % b) + b) % b;
    },
    sign: value => Math.sign(toNumber(value)),
    /** 波段查表：band('20m', ['160m','80m','20m'], [1,2,3]) → 3；查不到给 fallback。 */
    band: (key, keys, values, fallback) => {
        const list = Array.isArray(keys) ? keys : [];
        const outs = Array.isArray(values) ? values : [];
        const index = list.findIndex(item => String(item).toLowerCase() === String(key).toLowerCase());
        if (index < 0 || index >= outs.length) {
            return fallback === undefined ? 0 : fallback;
        }
        return outs[index];
    },
    map: (value, ...pairs) => {
        // map(x, 0, 'off', 1, 'on') → 命中即返回，未命中返回 null。
        for (let i = 0; i + 1 < pairs.length; i += 2) {
            if (toNumber(pairs[i]) === toNumber(value)) return pairs[i + 1];
        }
        return null;
    },
    bit: (value, index) => (Number(toNumber(value)) >> Number(toNumber(index))) & 1,
    bitset: (value, index) => Number(toNumber(value)) | (1 << Number(toNumber(index))),
    bitclear: (value, index) => Number(toNumber(value)) & ~(1 << Number(toNumber(index))),
    concat: (...list) => list.map(item => String(item)).join(''),
    hex: (value, width) => {
        const n = Math.trunc(toNumber(value));
        const w = Number.isFinite(Number(width)) ? Math.max(0, Math.min(8, Number(width))) : 2;
        const sign = n < 0;
        const body = Math.abs(n).toString(16).toUpperCase().padStart(w, '0');
        return (sign ? '-' : '') + body;
    }
};

function toNumber(value) {
    if (Array.isArray(value)) return value.length;
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function fail(error, detail) {
    return {ok: false, error, detail: detail || ''};
}

/* ------------------------------------------------------------------ 词法 */

const PUNCTUATORS = [
    '**', '==', '!=', '>=', '<=', '&&', '||',
    '+', '-', '*', '/', '%', '>', '<', '!', '?', ':', '(', ')', '[', ']', ',', '.'
];

function tokenize(source) {
    const src = String(source === undefined || source === null ? '' : source);
    const tokens = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
            const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
            tokens.push({type: 'number', value: Number(match[0])});
            i += match[0].length;
            continue;
        }
        if (/[A-Za-z_$]/.test(ch)) {
            const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
            tokens.push({type: 'name', value: match[0]});
            i += match[0].length;
            continue;
        }
        if (ch === '"' || ch === "'") {
            let j = i + 1;
            let body = '';
            while (j < src.length && src[j] !== ch) {
                if (src[j] === '\\') {
                    const next = src[j + 1];
                    body += next === 'n' ? '\n' : next === 't' ? '\t' : next === undefined ? '' : next;
                    j += 2;
                    continue;
                }
                body += src[j];
                j++;
            }
            if (j >= src.length) return fail('access-expr-syntax', '字符串未闭合');
            tokens.push({type: 'string', value: body});
            i = j + 1;
            continue;
        }
        const punct = PUNCTUATORS.find(item => src.startsWith(item, i));
        if (!punct) return fail('access-expr-syntax', '非法字符 ' + ch);
        tokens.push({type: 'punct', value: punct});
        i += punct.length;
    }
    if (!tokens.length) return fail('access-expr-syntax', '空表达式');
    return {ok: true, tokens};
}

/* ------------------------------------------------------------------ 语法 */

const PRECEDENCE = {
    '||': 1,
    '&&': 2,
    '==': 3, '!=': 3,
    '>': 4, '>=': 4, '<': 4, '<=': 4,
    '+': 5, '-': 5,
    '*': 6, '/': 6, '%': 6,
    '**': 7
};

/** Pratt 解析：优先级 + 结合性（** 右结合，其余左结合）。 */
function parseTokens(tokens) {
    let pos = 0;
    let nodes = 0;
    const failParse = detail => fail('access-expr-syntax', detail);

    function bump() { return tokens[pos++]; }
    function peek() { return tokens[pos]; }
    function isPunct(value) {
        const token = peek();
        return !!token && token.type === 'punct' && token.value === value;
    }
    function expect(value) {
        if (!isPunct(value)) throw {parse: true, detail: '缺少 ' + value};
        pos++;
    }
    function grow() {
        nodes++;
        if (nodes > MAX_NODES) throw {parse: true, tooComplex: true};
    }

    function parsePrimary() {
        const token = peek();
        if (!token) throw {parse: true, detail: '表达式意外结束'};
        if (token.type === 'number') { bump(); grow(); return {type: 'literal', value: token.value}; }
        if (token.type === 'string') { bump(); grow(); return {type: 'literal', value: token.value}; }
        if (isPunct('(')) {
            bump();
            const inner = parseExpression(0);
            expect(')');
            return inner;
        }
        if (isPunct('[')) {
            bump();
            const items = [];
            while (!isPunct(']')) {
                items.push(parseExpression(0));
                if (isPunct(',')) bump();
                else break;
            }
            expect(']');
            grow();
            return {type: 'array', items};
        }
        if (token.type === 'name') {
            bump();
            const name = token.value;
            if (isPunct('(')) {
                if (!Object.prototype.hasOwnProperty.call(FUNCTIONS, name)) {
                    throw {unknown: '函数 ' + name};
                }
                bump();
                const args = [];
                while (!isPunct(')')) {
                    args.push(parseExpression(0));
                    if (isPunct(',')) bump();
                    else break;
                }
                expect(')');
                grow();
                return {type: 'call', name, args};
            }
            if (Object.prototype.hasOwnProperty.call(CONSTANTS, name)) {
                grow();
                return {type: 'literal', value: CONSTANTS[name]};
            }
            if (!VARIABLES.includes(name)) throw {unknown: '标识符 ' + name};
            grow();
            return {type: 'variable', name};
        }
        throw {parse: true, detail: '无法识别 ' + token.value};
    }

    function parsePostfix(node) {
        let current = node;
        for (;;) {
            if (isPunct('.')) {
                bump();
                const token = bump();
                if (!token || token.type !== 'name') throw {parse: true, detail: '成员名缺失'};
                // 静态成员也过一遍黑名单：value.constructor / __proto__ 这类反射入口一律不给。
                if (FORBIDDEN_MEMBERS.includes(token.value)) throw {unknown: '成员 ' + token.value};
                grow();
                current = {type: 'member', object: current, name: token.value};
                continue;
            }
            if (isPunct('[')) {
                bump();
                const index = parseExpression(0);
                expect(']');
                grow();
                current = {type: 'index', object: current, index};
                continue;
            }
            return current;
        }
    }

    function parseUnary() {
        if (isPunct('-') || isPunct('+') || isPunct('!')) {
            const op = bump().value;
            grow();
            return {type: 'unary', op, value: parseUnary()};
        }
        return parsePostfix(parsePrimary());
    }

    function parseBinary(minPrecedence) {
        let left = parseUnary();
        for (;;) {
            const token = peek();
            if (!token || token.type !== 'punct') break;
            const op = token.value;
            const precedence = PRECEDENCE[op];
            if (precedence === undefined || precedence < minPrecedence) break;
            bump();
            const rightAssoc = op === '**';
            const right = parseBinary(rightAssoc ? precedence : precedence + 1);
            grow();
            left = {type: 'binary', op, left, right};
        }
        return left;
    }

    function parseExpression(minPrecedence) {
        const condition = parseBinary(minPrecedence);
        if (minPrecedence === 0 && isPunct('?')) {
            bump();
            const yes = parseExpression(0);
            expect(':');
            const no = parseExpression(0);
            grow();
            return {type: 'ternary', condition, yes, no};
        }
        return condition;
    }

    try {
        const ast = parseExpression(0);
        if (pos !== tokens.length) return failParse('多余内容 ' + (tokens[pos] && tokens[pos].value));
        if (nodes > MAX_NODES) return fail('access-expr-too-complex', String(nodes));
        return {ok: true, ast, nodes};
    } catch (error) {
        if (error && error.unknown) return fail('access-expr-unknown-symbol', error.unknown);
        if (error && error.tooComplex) return fail('access-expr-too-complex', '节点> ' + MAX_NODES);
        return failParse(error && error.detail ? error.detail : '语法错误');
    }
}

/* ------------------------------------------------------------------ 求值 */

function evalNode(node, scope, state) {
    state.steps++;
    if (state.steps > MAX_STEPS) throw new Error('access-expr-too-complex');
    switch (node.type) {
        case 'literal':
            return node.value;
        case 'array':
            return node.items.map(item => evalNode(item, scope, state));
        case 'variable': {
            const value = scope ? scope[node.name] : undefined;
            return value === undefined ? 0 : value;
        }
        case 'member': {
            const object = evalNode(node.object, scope, state);
            if (!object || typeof object !== 'object') return 0;
            if (!Object.prototype.hasOwnProperty.call(object, node.name)) return 0;
            return object[node.name];
        }
        case 'index': {
            const object = evalNode(node.object, scope, state);
            const index = evalNode(node.index, scope, state);
            if (Array.isArray(object)) {
                const at = Math.trunc(toNumber(index));
                return at >= 0 && at < object.length ? object[at] : 0;
            }
            if (object && typeof object === 'object') {
                return Object.prototype.hasOwnProperty.call(object, index) ? object[index] : 0;
            }
            return 0;
        }
        case 'unary': {
            const value = evalNode(node.value, scope, state);
            if (node.op === '-') return -toNumber(value);
            if (node.op === '+') return toNumber(value);
            return value ? false : true;
        }
        case 'binary': {
            // && / || 短路：右侧只在需要时求值，步数上限照样生效。
            if (node.op === '&&') {
                const left = evalNode(node.left, scope, state);
                return left ? evalNode(node.right, scope, state) : left;
            }
            if (node.op === '||') {
                const left = evalNode(node.left, scope, state);
                if (left) return left;
                return evalNode(node.right, scope, state);
            }
            const a = evalNode(node.left, scope, state);
            const b = evalNode(node.right, scope, state);
            switch (node.op) {
                case '+': return (typeof a === 'string' || typeof b === 'string')
                    ? String(a) + String(b) : toNumber(a) + toNumber(b);
                case '-': return toNumber(a) - toNumber(b);
                case '*': return toNumber(a) * toNumber(b);
                case '/': {
                    const divisor = toNumber(b);
                    return divisor === 0 ? 0 : toNumber(a) / divisor;
                }
                case '%': {
                    const divisor = toNumber(b);
                    return divisor === 0 ? 0 : toNumber(a) % divisor;
                }
                case '**': return Math.pow(toNumber(a), toNumber(b));
                case '==': return a === b || toNumber(a) === toNumber(b);
                case '!=': return !(a === b || toNumber(a) === toNumber(b));
                case '>': return toNumber(a) > toNumber(b);
                case '>=': return toNumber(a) >= toNumber(b);
                case '<': return toNumber(a) < toNumber(b);
                case '<=': return toNumber(a) <= toNumber(b);
                default: return 0;
            }
        }
        case 'ternary':
            return evalNode(node.condition, scope, state) ? evalNode(node.yes, scope, state)
                : evalNode(node.no, scope, state);
        case 'call': {
            const fn = FUNCTIONS[node.name];
            const args = node.args.map(item => evalNode(item, scope, state));
            return fn(...args);
        }
        default:
            return 0;
    }
}

/**
 * 编译一段表达式；失败返回错误码，成功返回可直接调用的 evaluate。
 * @param {string} source 表达式文本
 * @returns {{ok: true, evaluate: Function, nodes: number}|{ok: false, error: string, detail: string}}
 */
function compile(source) {
    const raw = String(source === undefined || source === null ? '' : source).trim();
    if (!raw) return fail('access-expr-empty');
    if (raw.length > MAX_LENGTH) return fail('access-expr-too-complex', '长度> ' + MAX_LENGTH);
    const lexed = tokenize(raw);
    if (!lexed.ok) return lexed;
    const parsed = parseTokens(lexed.tokens);
    if (!parsed.ok) return parsed;
    return {
        ok: true,
        nodes: parsed.nodes,
        evaluate(scope) {
            const state = {steps: 0};
            return evalNode(parsed.ast, scope || {}, state);
        }
    };
}

/** 保存期校验：只关心能不能编译，不执行。 */
function validate(source) {
    const result = compile(source);
    return result.ok ? {ok: true} : {ok: false, error: result.error, detail: result.detail};
}

/** 运行期求值：失败不抛，交给调用方写 comm_error。 */
function evaluate(source, scope) {
    const compiled = compile(source);
    if (!compiled.ok) return {ok: false, error: compiled.error};
    try {
        return {ok: true, value: compiled.evaluate(scope)};
    } catch (error) {
        const message = String(error && error.message || error);
        return {ok: false, error: message === 'access-expr-too-complex' ? message : 'access-expr-eval'};
    }
}

module.exports = {
    MAX_LENGTH,
    MAX_NODES,
    MAX_STEPS,
    VARIABLES,
    FUNCTIONS: Object.keys(FUNCTIONS),
    tokenize,
    compile,
    validate,
    evaluate
};
