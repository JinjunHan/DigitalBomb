import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Identity } from '../identity.mjs';
import { readConfig } from '../config.mjs';
import { createPortal } from '../server.mjs';

const random = () => randomBytes(32).toString('base64url');
// Preserve the path scope of the portal, interaction and provider cookies through redirects.
function browser(origin) {
  const jar = new Map();
  return async (path, options = {}) => {
    const url = new URL(path, origin), headers = new Headers(options.headers);
    headers.set('cookie', [...jar.values()].filter(c => url.pathname.startsWith(c.path)).map(c => c.pair).join('; '));
    if (options.body) {
      headers.set('content-type', 'application/json');
      if (!headers.has('origin')) headers.set('origin', origin);
    }
    const res = await fetch(url, {...options, headers, redirect:'manual'});
    for (const raw of res.headers.getSetCookie()) {
      const [pair, ...attrs] = raw.split(';'), name = pair.split('=')[0];
      const path = attrs.find(a => a.trim().toLowerCase().startsWith('path='))?.trim().slice(5) ?? '/';
      const key = name + ':' + path;
      if (!pair.slice(name.length + 1)) jar.delete(key);
      else jar.set(key, {path, pair});
    }
    return res;
  };
}
test('admin lifecycle, project metrics, shared OIDC session and project revocation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-'));
  const socket = join(dir, 'metrics.sock'), secret = random(), callback = 'https://independent.example.test/login/callback';
  const secretFile = join(dir, 'rp.secret'), configFile = join(dir, 'config.json');
  writeFileSync(secretFile, secret, {mode:0o600});
  const listener = createServer();
  const adapter = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ route: req.url }));
  });
  await Promise.all([new Promise(r => listener.listen(0, '127.0.0.1', r)), new Promise(r => adapter.listen(socket, r))]);
  const port = listener.address().port, origin = 'http://127.0.0.1:' + port;
  writeFileSync(configFile, JSON.stringify({port,origin,authDatabase:join(dir, 'identity.sqlite'),
    projects:[{id:'game',name:'测试游戏',socket},{id:'private',name:'另一个项目',socket}],
    oidcClients:[{id:'project-admin',project:'game',secretFile,redirectUris:[callback]}]}));
  const cfg = readConfig(configFile), identity = new Identity(cfg);
  const portal = createPortal(cfg, identity);
  listener.on('request', portal.listeners('request')[0]);
  t.after(async () => {
    await Promise.all([new Promise(r => listener.close(r)), new Promise(r => adapter.close(r))]);
    portal.emit('close'); identity.db.close(); rmSync(dir, {recursive:true,force:true});
  });
  const send = browser(origin), initial = random(), password = random();
  const post = (path, body, headers) => send(path, {method:'POST',headers,body:JSON.stringify(body)});
  const id = await identity.create('operator', initial, false, ['game']);
  assert.equal((await (await send('/api/session')).json()).user, null);
  assert.equal((await send('/api/projects/game/overview')).status, 401);
  assert.equal((await post('/api/login', {username:'operator',password:initial}, {origin:'https://different.example'})).status, 403);
  assert.equal((await post('/api/login', {username:'operator',password:initial})).status, 200);
  assert.equal((await (await send('/api/session')).json()).user.mustChangePassword, true);
  assert.equal((await send('/api/projects/game/overview')).status, 403);
  assert.equal((await post('/api/passkeys/register/options', {})).status, 403);
  assert.equal((await post('/api/password', {currentPassword:initial,newPassword:password})).status, 200);
  assert.deepEqual((await (await send('/api/session')).json()).projects, [{id:'game',name:'测试游戏'}]);
  assert.equal((await send('/api/projects/private/overview')).status, 403);
  const overview = await send('/api/projects/game/overview?date=2026-12-01&days=7&extra=unused');
  assert.equal((await overview.json()).route, '/overview?date=2026-12-01&days=7');
  assert.deepEqual(await (await send('/api/passkeys')).json(), {items:[]});
  const key = await (await post('/api/passkeys/register/options', {})).json();
  assert.equal(key.rp.id, '127.0.0.1');
  assert.equal(key.authenticatorSelection.userVerification, 'required');
  assert.equal((await post('/api/passkeys/register/verify', {})).status, 400);
  assert.equal(identity.db.prepare('SELECT count(*) n FROM challenges').get().n, 0);

  const issuer = origin + '/oidc';
  const metadata = await (await send(issuer + '/.well-known/openid-configuration')).json();
  assert.equal(metadata.issuer, issuer);
  assert.deepEqual(metadata.response_types_supported, ['code']);
  const publicKeys = await (await send(metadata.jwks_uri)).json();
  assert.ok(!('d' in publicKeys.keys[0]));
  async function flow(prompt, beforeToken) {
    const verifier = random(), state = random(), nonce = random(), client = 'project-admin';
    const params = new URLSearchParams({client_id:client,redirect_uri:callback,response_type:'code',scope:'openid',state,nonce,
      code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    if (prompt) params.set('prompt', prompt);
    let address = metadata.authorization_endpoint + '?' + params, reauthed = false;
    for (let n = 0; n < 15; n++) {
      const res = await send(address);
      assert.ok([302,303].includes(res.status), 'unexpected response at '+new URL(address).pathname+' ('+res.status+')');
      const next = new URL(res.headers.get('location'), origin);
      if (next.origin + next.pathname === callback) {
        assert.equal(next.searchParams.get('state'), state);
        if (next.searchParams.has('error')) return next.searchParams.get('error');
        beforeToken?.();
        const token = await fetch(metadata.token_endpoint, {method:'POST',
          headers:{authorization:'Basic '+Buffer.from(client+':'+secret).toString('base64')},
          body:new URLSearchParams({grant_type:'authorization_code',redirect_uri:callback,code:next.searchParams.get('code'),code_verifier:verifier})});
        const value = await token.json();
        if (!token.ok) return value.error;
        const [header, body, signature] = value.id_token.split('.');
        const claims = JSON.parse(Buffer.from(body,'base64url'));
        assert.equal(JSON.parse(Buffer.from(header,'base64url')).alg, 'RS256');
        assert.ok(verify('RSA-SHA256', Buffer.from(header+'.'+body), createPublicKey({key:publicKeys.keys[0],format:'jwk'}), Buffer.from(signature,'base64url')));
        assert.deepEqual([claims.iss,claims.aud,claims.sub,claims.nonce], [issuer,client,id,nonce]);
        assert.ok(claims.exp > Date.now()/1000);
        return reauthed ? 'reauthenticated' : 'authorized';
      }
      assert.equal(next.origin, origin);
      if (next.pathname === '/') {
        assert.equal(next.searchParams.get('reauth'), '1');
        assert.equal((await post('/api/login', {username:'operator',password})).status, 200);
        reauthed = true;
        address = new URL(next.searchParams.get('next'), origin).href;
      } else address = next.href;
    }
    assert.fail('too many redirects');
  }
  assert.equal(await flow(), 'authorized');
  assert.equal(await flow('login'), 'reauthenticated');
  const revoke = () => identity.db.prepare('DELETE FROM project_grants WHERE admin_id=?').run(id);
  assert.equal(await flow(null, revoke), 'invalid_grant');
  assert.equal(await flow(), 'access_denied');
  assert.equal((await send('/api/projects/game/players')).status, 403);
  assert.equal((await post('/api/logout', {})).status, 200);
  assert.equal((await send('/api/passkeys')).status, 401);
});
