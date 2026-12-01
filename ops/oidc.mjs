import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Provider, errors, interactionPolicy } from 'oidc-provider';

// All clients are explicitly registered by the server operator and attached to a portal project.
export function singleSignOn(cfg, identity, sessionFor) {
  const db=identity.db;
  db.exec(`CREATE TABLE IF NOT EXISTS oidc_keys(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oidc_records(model TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,
      expires INTEGER,consumed INTEGER,uid TEXT,user_code TEXT,grant_id TEXT,created_ms INTEGER NOT NULL,PRIMARY KEY(model,id));
    CREATE INDEX IF NOT EXISTS oidc_uid ON oidc_records(model,uid);
    CREATE INDEX IF NOT EXISTS oidc_code ON oidc_records(model,user_code);
    CREATE INDEX IF NOT EXISTS oidc_grant ON oidc_records(grant_id);
    CREATE INDEX IF NOT EXISTS oidc_expiry ON oidc_records(expires);`);
  if (!db.prepare('SELECT 1 FROM oidc_keys WHERE id=1').get()) {
    const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'jwk'});
    Object.assign(key,{kid:randomBytes(16).toString('hex'),alg:'RS256',use:'sig'});
    db.prepare('INSERT OR IGNORE INTO oidc_keys VALUES (1,?)')
      .run(JSON.stringify({key,cookie:randomBytes(64).toString('base64url')}));
  }
  const keys=JSON.parse(db.prepare('SELECT data FROM oidc_keys WHERE id=1').get().data);
  const lookup=new Map((cfg.oidcClients??[]).map(c=>[c.id,c]));
  const clients=[...lookup.values()].map(c=>{
    const secret=readFileSync(c.secretFile,'utf8').trim();
    if (secret.length<32) throw Error('单点登录客户端密钥长度不足');
    return {client_id:c.id,client_secret:secret,redirect_uris:c.redirectUris,grant_types:['authorization_code'],
      response_types:['code'],token_endpoint_auth_method:'client_secret_basic',id_token_signed_response_alg:'RS256'};
  });
  const now=()=>Math.floor(Date.now()/1000);
  class Adapter {
    constructor(model){this.model=model;}
    async upsert(id,data,ttl){
      db.prepare(`INSERT INTO oidc_records(model,id,data,expires,consumed,uid,user_code,grant_id,created_ms) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(model,id) DO UPDATE SET data=excluded.data,expires=excluded.expires,uid=excluded.uid,
        user_code=excluded.user_code,grant_id=excluded.grant_id,consumed=coalesce(oidc_records.consumed,excluded.consumed)`)
        .run(this.model,id,JSON.stringify(data),ttl?now()+ttl:null,data.consumed??null,data.uid??null,data.userCode??null,data.grantId??null,Date.now());
    }
    lookup(column,value) {
      const row=db.prepare(`SELECT data,consumed FROM oidc_records WHERE model=? AND ${column}=? AND (expires IS NULL OR expires>?)`).get(this.model,value,now());
      if (!row) return;
      const data=JSON.parse(row.data);if(row.consumed)data.consumed=row.consumed;return data;
    }
    async find(id){return this.lookup('id',id);}
    async findByUid(uid){return this.lookup('uid',uid);}
    async findByUserCode(code){return this.lookup('user_code',code);}
    async destroy(id){db.prepare('DELETE FROM oidc_records WHERE model=? AND id=?').run(this.model,id);}
    async consume(id){
      if (!db.prepare('UPDATE oidc_records SET consumed=? WHERE model=? AND id=? AND consumed IS NULL AND expires>?').run(now(),this.model,id,now()).changes)
        throw new errors.InvalidGrant('Grant source unavailable');
    }
    async revokeByGrantId(id){db.prepare('DELETE FROM oidc_records WHERE grant_id=?').run(id);}
  }
  const allowed=(s,clientId)=>lookup.has(clientId) && identity.allowed(s,lookup.get(clientId).project);
  const policy=interactionPolicy.base();
  policy.get('login').checks.add(new interactionPolicy.Check('portal_access','A current project session is required',ctx=>{
    const s=sessionFor(ctx.req);
    if (s && !s.must_change && !allowed(s,ctx.oidc.client?.clientId)) throw new errors.AccessDenied('Project access denied');
    return !s || !!s.must_change || ctx.oidc.session.accountId!==s.id;
  }));
  const provider=new Provider(cfg.origin+'/oidc',{
    adapter:Adapter,clients,responseTypes:['code'],clientAuthMethods:['client_secret_basic'],scopes:['openid'],
    pkce:{required:()=>true}, claims:{openid:['sub']},
    jwks:{keys:[keys.key]},cookies:{keys:[keys.cookie],long:{secure:cfg.secure},short:{secure:cfg.secure}},
    features:{devInteractions:{enabled:false}, registration:{enabled:false}, rpInitiatedLogout:{enabled:false}},
    ttl:{AuthorizationCode:60,Interaction:300,IdToken:300,AccessToken:300,Session:43200,Grant:43200},
    interactions:{policy,url:(_ctx,interaction)=>'/connect/'+interaction.uid},
    findAccount:async(ctx,id)=>{
      const s=db.prepare('SELECT id,owner,must_change FROM admins WHERE id=? AND disabled=0').get(id);
      if (!allowed(s,ctx.oidc.client?.clientId)) return;
      return {accountId:id,claims:async()=>({sub:id})};
    },
  });
  provider.proxy=cfg.secure;
  const dispatch=provider.callback();
  async function interact(req,res,uid) {
    let details;
    try { details=await provider.interactionDetails(req,res); } catch { res.writeHead(400);res.end('授权请求已失效，请回到原项目重新登录');return; }
    if(details.uid!==uid) {res.writeHead(400);res.end('授权请求与浏览器会话不匹配');return;}
    const s=sessionFor(req);
    const started=db.prepare("SELECT created_ms FROM oidc_records WHERE model='Interaction' AND id=?").get(uid)?.created_ms;
    const maxAge=details.params.max_age;
    const force=details.params.prompt?.split(' ').includes('login') || Number(maxAge)===0 && maxAge!=null;
    const expired=s && maxAge!=null && Number(maxAge)>0 && Date.now()-s.issued>Number(maxAge)*1000;
    const reauth=s && details.prompt.name==='login' && ((force && s.issued<=started) || expired);
    if(!s || s.must_change || reauth) {
      res.writeHead(303,{Location:'/?next='+encodeURIComponent('/connect/'+uid)+(reauth?'&reauth=1':'')});res.end();return;
    }
    const finish=(result,merge=false)=>provider.interactionFinished(req,res,result,{mergeWithLastSubmission:merge});
    const client=details.params.client_id;
    if(!allowed(s,client)) return finish({error:'access_denied'});
    if(details.prompt.name==='login') return finish({login:{accountId:s.id,ts:Math.floor(s.issued/1000)}});
    if(details.prompt.name!=='consent' || details.session.accountId!==s.id) return finish({error:'access_denied'});
    const grant=details.grantId ? await provider.Grant.find(details.grantId) : new provider.Grant({accountId:s.id,clientId:client});
    if (!grant || grant.accountId!==s.id || grant.clientId!==client) return finish({error:'access_denied'});
    for(const scope of details.prompt.details.missingOIDCScope??[]) {
      if(scope!=='openid')return finish({error:'invalid_scope'});
      grant.addOIDCScope(scope);
    }
    return finish({consent:{grantId:await grant.save()}},true);
  }
  return {
    interact,
    handle(req,res){
      req.originalUrl=req.url;req.baseUrl='/oidc';req.url=req.url.slice('/oidc'.length);
      req.headers['x-forwarded-proto']=cfg.secure?'https':'http';
      req.headers['x-forwarded-host']=new URL(cfg.origin).host;
      return dispatch(req,res);
    },
    clean(){db.prepare('DELETE FROM oidc_records WHERE expires<=?').run(now());},
  };
}
