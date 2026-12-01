import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const DAY = 86400000;
const cnDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0,10);
class Invalid extends Error {}
function filters(query) {
  const now = Date.now(), date = query.get('date') || cnDay(now), end = Date.parse(date+'T00:00:00+08:00');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(end) || cnDay(end)!==date || end>now) throw new Invalid('请选择有效的北京时间日期');
  const audience = query.get('audience') ?? 'wechat';
  if (!['wechat','all'].includes(audience)) throw new Invalid('账号范围无效');
  return { date, end, all:audience==='all' };
}
function trend(db, date, end, days, all, since) {
  const start = cnDay(end - (days-1)*DAY);
  const output = Array.from({length:days},(_,i) => {
    const day=cnDay(end-(days-i-1)*DAY), initial=day<since?null:0;
    return {date:day,active:initial,games:initial,friendGames:initial,opens:initial};
  });
  const byDate = new Map(output.map(day=>[day.date,day]));
  const member = all ? '' : 'JOIN wechat_users w ON w.user_id=t.user_id';
  const group = (table, aggregates, condition='') => db.prepare(`SELECT t.day,${aggregates}
    FROM ${table} t ${member} WHERE t.day BETWEEN ? AND ? ${condition} GROUP BY t.day`).all(start,date);
  const rows = [...group('ops_activity','COUNT(*) active'),...group('ops_events','COUNT(*) opens',"AND t.kind='open'"),
    ...group('ops_plays',"COUNT(DISTINCT t.game_id) games, COUNT(DISTINCT t.game_id) FILTER (WHERE t.kind='friend') friendGames")];
  for (const {day,...counts} of rows) if (day>=since) Object.assign(byDate.get(day),counts);
  return output;
}
function players(db, query, date, all) {
  const search = (query.get('search') ?? '').trim().toLowerCase(), pageSize=25;
  const requested = Number(query.get('page') ?? 1);
  if (search.length>100 || !Number.isSafeInteger(requested) || requested<1) throw new Invalid('玩家查询参数无效');
  const targets = `SELECT u.id FROM users u
    ${all?'':'JOIN wechat_users w ON w.user_id=u.id'}
    LEFT JOIN ops_registrations r ON r.user_id=u.id WHERE (r.day IS NULL OR r.day <= $day)
    AND ${search?'instr(lower(u.id),$search)>0':'EXISTS(SELECT 1 FROM ops_activity a WHERE a.user_id=u.id AND a.day=$day)'}`;
  const params = search?{$day:date,$search:search}:{$day:date};
  db.exec('BEGIN');
  try {
    const total = Number(db.prepare(`SELECT COUNT(*) n FROM (${targets})`).get(params).n);
    const page = Math.min(requested, Math.max(1,Math.ceil(total/pageSize)));
    const rows = db.prepare(`WITH targets AS (${targets}),
      q AS (SELECT t.user_id,COUNT(*) matchesTotal,COUNT(*) FILTER (WHERE t.day=$day) matchesToday FROM ops_queue t
        JOIN targets a ON a.id=t.user_id WHERE t.day <= $day GROUP BY t.user_id),
      p AS (SELECT t.user_id,COUNT(*) gamesTotal,COUNT(*) FILTER (WHERE t.day=$day) gamesToday,
        COUNT(*) FILTER (WHERE t.kind='friend') friendGamesTotal, COUNT(*) FILTER (WHERE t.kind='friend' AND t.day=$day) friendGamesToday
        FROM ops_plays t JOIN targets a ON a.id=t.user_id WHERE t.day <= $day OR t.day IS NULL GROUP BY t.user_id)
      SELECT a.id userId,COALESCE(q.matchesToday,0) matchesToday,COALESCE(q.matchesTotal,0) matchesTotal,
        COALESCE(p.gamesToday,0) gamesToday,COALESCE(p.gamesTotal,0) gamesTotal,
        COALESCE(p.friendGamesToday,0) friendGamesToday,COALESCE(p.friendGamesTotal,0) friendGamesTotal
      FROM targets a LEFT JOIN p ON p.user_id=a.id LEFT JOIN q ON q.user_id=a.id
      ORDER BY gamesToday DESC,matchesToday DESC,a.id LIMIT $limit OFFSET $offset`).all({...params,$limit:pageSize,$offset:(page-1)*pageSize});
    db.exec('COMMIT');
    return { rows, total, page, pageSize };
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}
export function metricsServer(db, operationsReport) {
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000');
  return createServer((req,res)=>{
    res.setHeader('Content-Type','application/json; charset=utf-8');
    res.setHeader('Cache-Control','no-store');
    try {
      const {pathname,searchParams:q}=new URL(req.url,'http://local');
      if (req.method!=='GET' || !['/overview','/players'].includes(pathname)) {res.writeHead(404);res.end('{}');return;}
      const {date,end,all}=filters(q);
      const installed=db.prepare('SELECT started_at FROM ops_install WHERE id=1').get();
      if (!installed) throw Error('stats unavailable');
      const since=cnDay(installed.started_at);
      if (date<since) throw new Invalid('可查询的统计日期从 '+since+' 开始');
      let data;
      if (pathname==='/players') data=players(db,q,date,all);
      else {
        const days=Number(q.get('days')??7);
        if (![7,30].includes(days)) throw new Invalid('趋势支持最近 7 天或 30 天');
        data={report:operationsReport(db,{date,allAccounts:all}),trend:trend(db,date,end,days,all,since)};
      }
      res.end(JSON.stringify(data));
    } catch(e) {
      res.writeHead(e instanceof Invalid?400:503);
      res.end(JSON.stringify({error:e instanceof Invalid?e.message:'项目统计暂时不可用'}));
    }
  });
}
async function main() {
  const {OPS_GAME_DB:database,OPS_REPORT_MODULE:modulePath,OPS_METRICS_SOCKET:socket}=process.env;
  if (![database,modulePath,socket].every(p=>p?.startsWith('/'))) throw Error('请配置游戏库、报表模块和 Unix socket 的绝对路径');
  const {operationsReport}=await import(pathToFileURL(modulePath));
  const db=new DatabaseSync(database,{readOnly:true});
  const previous=lstatSync(socket,{throwIfNoEntry:false});
  if (previous) {
    if (!previous.isSocket()) throw Error('指定路径已被占用');
    const inUse=await new Promise((ok,fail)=>{const s=connect(socket);s.once('connect',()=>{s.end();ok(true);});
      s.once('error',e=>e.code==='ECONNREFUSED'?ok(false):fail(e));});
    if (inUse) throw Error('指标服务已在运行');
    unlinkSync(socket);
  }
  const server=metricsServer(db,operationsReport);
  server.listen(socket,()=>{chmodSync(socket,0o660);console.log('Project metrics socket ready');});
  for (const event of ['SIGTERM','SIGINT']) process.once(event,()=>server.close(()=>{db.close();process.exit(0);}));
}
if (import.meta.main) main().catch(error=>{
  console.error('项目统计适配器启动失败', error.code ?? error.name);
  process.exitCode=1;
});
