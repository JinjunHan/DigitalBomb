import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, get } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

test('deployed service entrypoints start through a release symlink', {timeout:12000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-entry-')), current = join(dir, 'current');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), current, 'dir');
  const children = [];
  t.after(async () => {
    await Promise.all(children.filter(c => c.exitCode === null && c.signalCode === null).map(c => {
      const exited = once(c, 'exit'); c.kill(); return exited;
    }));
    rmSync(dir, {recursive:true,force:true});
  });
  async function start(file, env) {
    const child = spawn(process.execPath, [join(current,file)], {env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
    children.push(child);
    await Promise.race([
      once(child.stdout,'data'),
      once(child,'exit').then(([code]) => { throw Error(file+' exited before listening ('+code+')'); }),
    ]);
  }
  const database = join(dir, 'game.sqlite'), socket = join(dir, 'metrics.sock');
  const stub = join(dir, 'report.mjs');
  writeFileSync(stub, 'export function operationsReport(){ return {}; }');
  const db = new DatabaseSync(database); db.close();
  await start('adapter.mjs', {OPS_GAME_DB:database, OPS_REPORT_MODULE:stub, OPS_METRICS_SOCKET:socket});
  const status = await new Promise((resolve,reject) => {
    get({socketPath:socket,path:'/status'}, r => { r.resume(); resolve(r.statusCode); }).on('error',reject);
  });
  assert.equal(status, 404);
  const reserve = createServer();
  await new Promise(r => reserve.listen(0,'127.0.0.1',r));
  const port = reserve.address().port, origin = 'http://127.0.0.1:'+port;
  await new Promise(r => reserve.close(r));
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({port,origin,authDatabase:join(dir,'auth.sqlite'),projects:[]}));
  await start('server.mjs', {OPS_CONFIG:config});
  assert.equal((await (await fetch(origin+'/api/session')).json()).user, null);
});
