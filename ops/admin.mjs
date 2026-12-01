import { readConfig } from './config.mjs';
import { Identity, normalizedName } from './identity.mjs';

process.umask(0o077);
const cfg = readConfig(), identity = new Identity(cfg), db = identity.db;
async function passwordFromStdin() {
  if (process.stdin.isTTY) throw Error('请通过隐藏输入或管道传入密码');
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1024) throw Error('密码过长');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString().replace(/\r?\n$/, '');
}
async function main() {
  const [command, name, ...arguments_] = process.argv.slice(2);
  const username = normalizedName(name);
  const projects = new Set(cfg.projects.map(p => p.id));
  if (command === 'list') {
    for (const user of db.prepare('SELECT id,username,owner,disabled FROM admins ORDER BY username').all()) {
      const grants = db.prepare('SELECT project_id FROM project_grants WHERE admin_id=? ORDER BY project_id').all(user.id);
      console.log(user.username, user.disabled ? '已停用' : '启用', user.owner ? '全部项目' : grants.map(p => p.project_id).join(',') || '尚未授权');
    }
    return;
  }
  if (command === 'create') {
    const ids = [...new Set(arguments_.filter(s => s !== '--owner'))];
    if (ids.some(id => !projects.has(id))) throw Error('项目编号无效');
    if (db.prepare('SELECT 1 FROM admins WHERE username=?').get(username)) throw Error('账号已存在');
    await identity.create(username, await passwordFromStdin(), arguments_.includes('--owner'), ids);
    return;
  }
  if (!['grant','revoke','reset','disable','enable'].includes(command))
    throw Error('用法：list | create 账号 [--owner|项目...] | grant/revoke 账号 项目 | reset/disable/enable 账号');
  const user = db.prepare('SELECT id,owner FROM admins WHERE username=?').get(username);
  if (!user) throw Error('找不到此账号');
  if (command === 'reset') { await identity.reset(user.id, await passwordFromStdin()); return; }
  if (command === 'grant' || command === 'revoke') {
    const [id] = arguments_;
    if (arguments_.length !== 1 || !projects.has(id) || user.owner) throw Error('仅可对普通管理员设置已注册项目的权限');
    if (command === 'grant') db.prepare('INSERT OR IGNORE INTO project_grants VALUES (?,?)').run(user.id, id);
    else db.prepare('DELETE FROM project_grants WHERE admin_id=? AND project_id=?').run(user.id, id);
    return;
  }
  identity.transaction(() => {
    if (command === 'disable' && user.owner && !db.prepare('SELECT 1 FROM admins WHERE owner=1 AND disabled=0 AND id!=?').get(user.id))
      throw Error('必须保留一个启用的全项目管理员');
    db.prepare('UPDATE admins SET disabled=?,revision=revision+1 WHERE id=?').run(Number(command === 'disable'), user.id);
    db.prepare('DELETE FROM sessions WHERE admin_id=?').run(user.id);
  });
}
try { await main(); }
catch (error) { console.error(error.message); process.exitCode=1; }
finally { db.close(); }
