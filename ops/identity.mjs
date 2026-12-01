import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import {
  generateRegistrationOptions, generateAuthenticationOptions,
  verifyRegistrationResponse, verifyAuthenticationResponse,
} from '@simplewebauthn/server';

const derive = promisify(scrypt);
const dummySalt = randomBytes(16), dummyHash = randomBytes(32);
const minute = 60_000, sessionLifetime = 12 * 60 * minute, ceremonyLifetime = 5 * minute;
const token = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const normalizedName = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const validName = name => /^[a-z0-9][a-z0-9._-]{1,63}$/.test(name);
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function validatePassword(value) {
  const length = typeof value === 'string' ? Array.from(value).length : 0;
  if (length < 12 || length > 128) throw new HttpError(400, '密码长度须为 12 至 128 个字符');
}
let hashing = 0;
async function hashPassword(password, salt) {
  if (hashing >= 2) throw new HttpError(429, '登录请求较多，请稍后再试');
  hashing++;
  try { return await derive(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }); }
  finally { hashing--; }
}
export class Identity {
  constructor(cfg) {
    this.cfg = cfg;
    this.db = new DatabaseSync(cfg.authDatabase);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS admins (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, password_hash BLOB NOT NULL,
        must_change INTEGER NOT NULL DEFAULT 1, owner INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS project_grants (
        admin_id TEXT NOT NULL REFERENCES admins(id), project_id TEXT NOT NULL, PRIMARY KEY(admin_id,project_id));
      CREATE TABLE IF NOT EXISTS sessions (
        digest TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id), issued INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id), name TEXT NOT NULL, public_key BLOB NOT NULL,
        counter INTEGER NOT NULL, transports TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (
        digest TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL, session_digest TEXT, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(admin_id);
      CREATE INDEX IF NOT EXISTS passkeys_by_user ON passkeys(admin_id);
      CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges(expires);
    `);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  clean() {
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    this.db.prepare('DELETE FROM challenges WHERE expires<=?').run(Date.now());
  }
  async create(username, password, owner = false, projects = []) {
    username = normalizedName(username);
    if (!validName(username)) throw Error('账号需使用 2 至 64 位小写字母、数字、点、下划线或连字符');
    validatePassword(password);
    const salt = randomBytes(16), hashed = await hashPassword(password, salt), id = token();
    this.transaction(() => {
      this.db.prepare('INSERT INTO admins(id,username,salt,password_hash,owner) VALUES (?,?,?,?,?)').run(id, username, salt, hashed, Number(owner));
      for (const project of projects) this.db.prepare('INSERT INTO project_grants VALUES (?,?)').run(id, project);
    });
    return id;
  }
  getSession(raw) {
    if (!raw || !/^[\w-]{43}$/.test(raw)) return null;
    return this.db.prepare(`SELECT a.id,a.username,a.must_change,a.owner,a.revision,s.digest,s.issued FROM sessions s
      JOIN admins a ON a.id=s.admin_id WHERE s.digest=? AND s.expires>? AND a.disabled=0`).get(digest(raw), Date.now()) ?? null;
  }
  publicUser(s) { return s ? { id: s.id, username: s.username, mustChangePassword: !!s.must_change } : null; }
  allowed(s, project) {
    return !!s && !s.must_change && (!!s.owner || !!this.db.prepare('SELECT 1 FROM project_grants WHERE admin_id=? AND project_id=?').get(s.id, project));
  }
  issue(id) {
    const raw = token(), now = Date.now();
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(digest(raw), id, now, now + sessionLifetime);
    return raw;
  }
  logout(raw) { if (raw) this.db.prepare('DELETE FROM sessions WHERE digest=?').run(digest(raw)); }
  async login(username, password) {
    const name = normalizedName(username), denied = () => new HttpError(401, '账号或密码不正确');
    if (!validName(name) || typeof password !== 'string' || Array.from(password).length > 128) throw denied();
    const a = this.db.prepare('SELECT * FROM admins WHERE username=? AND disabled=0').get(name);
    const hash = await hashPassword(password, a?.salt ?? dummySalt);
    if (!timingSafeEqual(hash, a?.password_hash ?? dummyHash) || !a) throw denied();
    if (!this.db.prepare('SELECT 1 FROM admins WHERE id=? AND revision=? AND disabled=0').get(a.id,a.revision)) throw denied();
    return this.issue(a.id);
  }
  async password(s, current, next) {
    validatePassword(next);
    if (typeof current !== 'string' || Array.from(current).length > 128 || next === current) throw new HttpError(400, '请确认当前密码，并使用不同的新密码');
    const a = this.db.prepare('SELECT salt,password_hash FROM admins WHERE id=?').get(s.id);
    if (!timingSafeEqual(await hashPassword(current, a.salt), a.password_hash)) throw new HttpError(403, '当前密码不正确');
    const salt = randomBytes(16), hash = await hashPassword(next,salt);
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM sessions WHERE digest=? AND expires>?').get(s.digest, Date.now())) throw new HttpError(401, '请重新登录');
      const change = this.db.prepare('UPDATE admins SET salt=?,password_hash=?,must_change=0,revision=revision+1 WHERE id=? AND revision=? AND disabled=0')
        .run(salt, hash, s.id, s.revision);
      if (!change.changes) throw new HttpError(401, '请重新登录');
      this.db.prepare('DELETE FROM sessions WHERE admin_id=?').run(s.id);
      return this.issue(s.id);
    });
  }
  async reset(id, password) {
    validatePassword(password);
    const salt = randomBytes(16), hash = await hashPassword(password,salt);
    this.transaction(() => {
      this.db.prepare('UPDATE admins SET salt=?,password_hash=?,must_change=1,revision=revision+1 WHERE id=?').run(salt,hash,id);
      this.db.prepare('DELETE FROM sessions WHERE admin_id=?').run(id);
      this.db.prepare('DELETE FROM passkeys WHERE admin_id=?').run(id);
    });
  }
  fresh(s) {
    if (!s || s.must_change || s.issued < Date.now() - 10 * minute ||
        !this.db.prepare('SELECT 1 FROM sessions WHERE digest=? AND expires>?').get(s.digest, Date.now()))
      throw new HttpError(403, '管理通行密钥前，请重新登录');
  }
  listKeys(s) {
    return this.db.prepare('SELECT id,name,created FROM passkeys WHERE admin_id=? ORDER BY created DESC').all(s.id)
      .map(k => ({ id:k.id, name:k.name, createdAt:new Date(k.created).toISOString() }));
  }
  removeKey(s,id) {
    this.fresh(s);
    if (typeof id !== 'string' || !this.db.prepare('DELETE FROM passkeys WHERE admin_id=? AND id=?').run(s.id,id).changes)
      throw new HttpError(404, '找不到这枚通行密钥');
  }
  async options(kind,s,previous) {
    let options;
    if (kind === 'register') {
      this.fresh(s);
      const keys = this.listKeys(s);
      if (keys.length >= 12) throw new HttpError(400, '请先移除一枚旧通行密钥');
      options = await generateRegistrationOptions({ rpName:'项目运营中心', rpID:this.cfg.hostname,
        userID:Buffer.from(s.id,'base64url'), userName:s.username, attestationType:'none', timeout:ceremonyLifetime,
        excludeCredentials:keys.map(k => ({ id:k.id })), authenticatorSelection:{ residentKey:'required', userVerification:'required' } });
    } else {
      options = await generateAuthenticationOptions({ rpID:this.cfg.hostname, userVerification:'required', timeout:ceremonyLifetime });
    }
    if (previous) this.db.prepare('DELETE FROM challenges WHERE digest=?').run(digest(previous));
    const ticket = token();
    this.db.prepare('INSERT INTO challenges VALUES (?,?,?,?,?)').run(digest(ticket),kind,options.challenge,kind==='register'?s.digest:null,Date.now()+ceremonyLifetime);
    return { ticket, options };
  }
  async verify(kind,s,ticket,body) {
    if (kind === 'register') this.fresh(s);
    const challenge = ticket && this.db.prepare('DELETE FROM challenges WHERE digest=? AND kind=? AND expires>? RETURNING *').get(digest(ticket),kind,Date.now());
    if (!challenge || (kind==='register' && challenge.session_digest!==s.digest)) throw new HttpError(400, '验证已过期，请重试');
    const response = body.response;
    if (!response || typeof response.id !== 'string' || response.id.length > 2048) throw new HttpError(400, '通行密钥响应无效');
    const check = { response, expectedChallenge:challenge.challenge, expectedOrigin:this.cfg.origin, expectedRPID:this.cfg.hostname, requireUserVerification:true };
    const denied = () => new HttpError(400, '通行密钥验证未完成，请重试');
    if (kind === 'register') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 48) throw new HttpError(400, '请填写 1 至 48 个字符的设备名称');
      let result;
      try { result = await verifyRegistrationResponse(check); } catch { throw denied(); }
      if (!result.verified || !result.registrationInfo) throw denied();
      this.fresh(s);
      const key=result.registrationInfo.credential;
      if (this.listKeys(s).length >= 12) throw new HttpError(400, '请先移除一枚旧通行密钥');
      const inserted = this.db.prepare('INSERT OR IGNORE INTO passkeys VALUES (?,?,?,?,?,?,?)')
        .run(key.id,s.id,name,key.publicKey,key.counter,JSON.stringify(key.transports ?? []),Date.now());
      if (!inserted.changes) throw new HttpError(409, '这枚通行密钥已经绑定');
      return;
    }
    const key = this.db.prepare(`SELECT k.*,a.revision FROM passkeys k JOIN admins a ON a.id=k.admin_id
      WHERE k.id=? AND a.disabled=0 AND a.must_change=0`).get(response.id);
    if (!key || response.response?.userHandle!==key.admin_id) throw denied();
    let result;
    try { result = await verifyAuthenticationResponse({...check, credential:{id:key.id,publicKey:new Uint8Array(key.public_key),counter:key.counter,transports:JSON.parse(key.transports)}}); }
    catch { throw denied(); }
    if (!result.verified) throw denied();
    return this.transaction(() => {
      const updated=this.db.prepare(`UPDATE passkeys SET counter=? WHERE id=? AND counter=?
        AND EXISTS(SELECT 1 FROM admins a WHERE a.id=passkeys.admin_id AND a.disabled=0 AND a.must_change=0 AND a.revision=?)`)
        .run(result.authenticationInfo.newCounter,key.id,key.counter,key.revision);
      if (!updated.changes) throw denied();
      return this.issue(key.admin_id);
    });
  }
}
