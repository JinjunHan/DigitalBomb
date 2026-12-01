import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const PROJECT_ID = /^[a-z][a-z0-9-]{0,62}$/;
export function readConfig(path = process.env.OPS_CONFIG) {
  if (!path) throw Error('请指定 OPS_CONFIG 配置文件');
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  const origin = new URL(cfg.origin);
  const local = origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname);
  if (origin.origin !== cfg.origin || (!local && origin.protocol !== 'https:')) throw Error('管理入口必须是固定的 HTTPS origin');
  if (!isAbsolute(cfg.authDatabase) || !Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw Error('管理服务路径或端口无效');
  const ids = new Set();
  if (!Array.isArray(cfg.projects)) throw Error('缺少项目清单');
  for (const project of cfg.projects) {
    if (!PROJECT_ID.test(project.id) || ids.has(project.id) || !project.name || (project.socket!=null && !isAbsolute(project.socket))) throw Error('项目清单配置无效');
    ids.add(project.id);
  }
  const clients=new Set();
  for (const client of cfg.oidcClients ?? []) {
    if (!PROJECT_ID.test(client.id) || clients.has(client.id) || !ids.has(client.project) || !isAbsolute(client.secretFile) ||
      !Array.isArray(client.redirectUris) || !client.redirectUris.length) throw Error('单点登录客户端配置无效');
    clients.add(client.id);
    for (const uri of client.redirectUris) {
      const u=new URL(uri);
      if (u.hash || u.username || u.password || uri.includes('*') ||
        (u.protocol!=='https:' && !(local && u.protocol==='http:' && ['localhost','127.0.0.1'].includes(u.hostname)))) throw Error('单点登录回调地址无效');
    }
  }
  return { ...cfg, hostname: origin.hostname, secure: !local };
}
