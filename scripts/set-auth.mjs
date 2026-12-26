#!/usr/bin/env node
/**
 * 设置 / 重置管理员密码。
 *
 * 用法：
 *   npm run auth:set
 *   node scripts/set-auth.mjs --user admin
 *   node scripts/set-auth.mjs --user admin --password '至少6位'
 *   npm run auth:set -- --user admin --password '至少6位'
 *
 * 结果写入 var/auth.json（已在 .gitignore 内，权限 0600）。
 * 忘记密码时重跑本脚本覆盖即可；旧会话会全部失效。
 */

import process from 'node:process';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const auth = require('../lib/auth/service.js');

const MIN_LEN = 6;

function argValue(name) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

/*
 * 统一的行读取器：TTY 下整个提问过程只切换一次 raw 模式并全程保持，
 * 避免在 readline 与隐藏输入之间来回切换 TTY 模式时丢字符
 * （切换模式会丢弃缓冲里尚未读取的按键，快速输入/粘贴时尤其明显）。
 */
function createPrompter(stdin, stdout) {
    if (stdin.isTTY) {
        let rawOn = false;
        let value = '';
        let onData = null;
        let skipNextNewline = false;

        const enterRaw = () => {
            if (rawOn) return;
            rawOn = true;
            stdin.setRawMode(true);
            stdin.setEncoding('utf8');
            stdin.resume();
        };
        const detach = () => {
            /* 每行结束时 detach 已把 onData 置空；退出时不能再把 null 交给
             * removeListener，否则 Node 会抛 ERR_INVALID_ARG_TYPE 并覆盖真正的结果。 */
            if (!onData) return;
            stdin.removeListener('data', onData);
            onData = null;
        };
        const exitRaw = () => {
            if (!rawOn) return;
            rawOn = false;
            detach();
            stdin.setRawMode(false);
            stdin.pause();
        };
        const line = (query, mask) => new Promise((resolve, reject) => {
            stdout.write(query);
            enterRaw();
            const finish = cancelled => {
                detach();
                stdout.write('\n');
                const result = value;
                value = '';
                if (cancelled) reject(new Error('cancelled'));
                else resolve(result);
            };
            onData = chunk => {
                for (const ch of chunk) {
                    // 某些终端一次回车发送 \r\n：行尾后的第一个换行符要吞掉。
                    if (skipNextNewline) {
                        skipNextNewline = false;
                        if (ch === '\n' || ch === '\r') continue;
                    }
                    if (ch === '\r' || ch === '\n') {
                        skipNextNewline = ch === '\r';
                        finish(false);
                        return;
                    }
                    if (ch === '\u0003') { finish(true); return; }
                    if (ch === '\u007f' || ch === '\b') {
                        if (value) {
                            value = value.slice(0, -1);
                            stdout.write('\b \b');
                        }
                        continue;
                    }
                    value += ch;
                    stdout.write(mask ? '*' : ch);
                }
            };
            stdin.on('data', onData);
        });
        return {line, exit: exitRaw};
    }

    // 管道 / 重定向输入：一次性读完，按行分发。
    return (async () => {
        let data = '';
        stdin.setEncoding('utf8');
        for await (const chunk of stdin) data += chunk;
        const lines = data.split(/\r?\n/);
        let index = 0;
        return {
            line: async query => {
                process.stdout.write(query);
                const value = lines[index++] !== undefined ? lines[index - 1] : '';
                process.stdout.write(`${value}\n`);
                return value;
            },
            exit: () => {}
        };
    })();
}

async function main() {
    const userArg = argValue('--user');
    const passwordArg = argValue('--password');
    let prompter = null;
    try {
        let user = userArg;
        if (user === undefined) {
            prompter = await createPrompter(process.stdin, process.stdout);
            user = (await prompter.line('Admin username [admin]: ', false)).trim() || 'admin';
        }
        let password = passwordArg;
        if (password === undefined) {
            if (!prompter) prompter = await createPrompter(process.stdin, process.stdout);
            for (let attempt = 0; attempt < 5; attempt += 1) {
                const first = await prompter.line('New password: ', true);
                if (first.length < MIN_LEN) {
                    process.stdout.write(
                        `Too short: got ${first.length} character(s), need at least ${MIN_LEN}. Try again.\n`);
                    continue;
                }
                const again = await prompter.line('Repeat password: ', true);
                if (first !== again) {
                    process.stdout.write('Passwords do not match. Try again.\n');
                    continue;
                }
                password = first;
                break;
            }
            if (password === undefined) throw new Error('giving up after 5 attempts');
        }
        const result = await auth.setCredentials(user, password);
        console.log(`\nAdministrator "${result.user}" saved.`);
        console.log(`Credentials file: ${result.file}`);
        console.log('Restart is not required, but existing sessions are now invalid.');
    } finally {
        if (prompter) prompter.exit();
    }
}

main().catch(error => {
    console.error(String(error && error.message ? error.message : error));
    process.exit(1);
});
