// 生成 ADMIN_PASSWORD_HASH（一次性工具，不进业务代码）。
//
//   node tools/admin-passwd.mjs
//
// 交互输入口令不回显；输出一行 `ADMIN_PASSWORD_HASH=...`，自己粘进 `app/.env`。
// 不写文件、不自动改 .env、不留明文（`M012` Q1）。

import { createInterface } from 'node:readline';
import { hashPassword } from '../app/admin/auth.mjs';

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const onData = (char) => {
      // 回车 / Ctrl+C 交给 readline；其余字符回显换成 *
      if (char === '\r' || char === '\n' || char === '\u0003') return;
      process.stdout.write('\b \b*');
    };
    process.stdin.on('data', onData);
    rl.question(question, (answer) => {
      process.stdin.off('data', onData);
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const password = await askHidden('口令：');
if (!password) {
  console.error('口令为空，什么都没做。');
  process.exit(1);
}
const again = await askHidden('再输一次：');
if (password !== again) {
  console.error('两次输入不一致，什么都没做。');
  process.exit(1);
}
console.log('\n把下面这行加进 app/.env（替换旧的同名行）：\n');
console.log(`ADMIN_PASSWORD_HASH=${hashPassword(password)}\n`);
console.log('再设一个 ADMIN_USER=<登录名>，重启 node app/server.mjs 即可访问 /admin');
