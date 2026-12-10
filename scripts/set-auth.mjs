#!/usr/bin/env node
/**
 * 设置 / 重置管理员密码。
 *
 * 用法：
 *   npm run auth:set
 *   node scripts/set-auth.mjs --user admin
 *   node scripts/set-auth.mjs --user admin --password '至少6位'
 *
 * 结果写入 var/auth.json（已在 .gitignore 内，权限 0600）。
 * 忘记密码时重跑本脚本覆盖即可；旧会话会全部失效。
 */

import readline from 'node:readline/promises';
import process from 'node:process';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const auth = require('../lib/auth/service.js');

function argValue(name) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

function askHidden(query) {
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        if (!stdin.isTTY) {
            let data = '';
            stdin.setEncoding('utf8');
            stdin.on('data', chunk => { data += chunk; });
            stdin.on('end', () => resolve(String(data).split(/\r?\n/)[0] || ''));
            stdin.resume();
            return;
        }
        process.stdout.write(query);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        let value = '';
        const finish = cancelled => {
            stdin.removeListener('data', onData);
            stdin.setRawMode(false);
            stdin.pause();
            process.stdout.write('\n');
            if (cancelled) reject(new Error('cancelled'));
            else resolve(value);
        };
        const onData = chunk => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') { finish(false); return; }
                if (ch === '\u0003') { finish(true); return; }
                if (ch === '\u007f' || ch === '\b') {
                    if (value) {
                        value = value.slice(0, -1);
                        process.stdout.write('\b \b');
                    }
                    continue;
                }
                value += ch;
                process.stdout.write('*');
            }
        };
        stdin.on('data', onData);
    });
}

async function askLine(query, fallback = '') {
    const rl = readline.createInterface({input: process.stdin, output: process.stdout});
    try {
        const answer = (await rl.question(query)).trim();
        return answer || fallback;
    } finally {
        rl.close();
    }
}

async function main() {
    const userArg = argValue('--user');
    const passwordArg = argValue('--password');
    const user = userArg || await askLine('Admin username [admin]: ', 'admin');
    let password = passwordArg;
    if (password === undefined) {
        password = await askHidden('New password: ');
        const again = await askHidden('Repeat password: ');
        if (password !== again) throw new Error('passwords do not match');
    }
    const result = await auth.setCredentials(user, password);
    console.log(`\nAdministrator "${result.user}" saved.`);
    console.log(`Credentials file: ${result.file}`);
    console.log('Restart is not required, but existing sessions are now invalid.');
}

main().catch(error => {
    console.error(String(error && error.message ? error.message : error));
    process.exit(1);
});
