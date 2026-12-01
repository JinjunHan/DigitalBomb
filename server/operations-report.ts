import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { serverDateKey } from './daily-leaderboard';

const DAY_MS = 86400000;
const metrics = {
  registered: '新增 / 累计注册人数', active: '活跃人数（去重）', opens: '打开次数', onlineMinutes: '前台在线分钟',
  queueAttempts: '发起匹配次数', queueUsers: '发起匹配人数', pairedHuman: '配到真人次数', pairedBot: '机器人兜底次数',
  cancelled: '主动取消匹配次数', expired: '掉线过期匹配次数', unresolved: '截至期末无结果的匹配', meanWaitSeconds: '配对成功平均等待秒数',
  games: '实际开局数（按局）', publicHuman: '公开真人局', publicBot: '公开人机局', friendGames: '好友对战局',
  unknownMode: '历史模式未知局', players: '开局玩家数（去重）', plays: '真人参局人次',
  friendRooms: '好友建房次数（含再战）', inviteJoins: '从邀请卡成功进房次数',
  shares: '发起微信分享次数', sharers: '发起分享人数', shareMenu: '普通菜单分享', shareInvite: '好友房邀请分享',
  shareBattle: '战绩分享', shareDaily: '每日一题分享', dailyAttempts: '每日一题参与人次', dailySolved: '每日一题通关人次',
} as const;
type Metrics = Record<keyof typeof metrics, number | null>;
type Options = { date: string; allAccounts?: boolean; user?: string; players?: boolean };

const ratio = (n: number, d: number) => d ? Math.round(n / d * 1000) / 10 : null;
const average = (n: number, d: number) => d ? Math.round(n / d * 100) / 100 : null;

export function operationsReport(db: DatabaseSync, options: Options, now = Date.now()) {
  const { date, user } = options;
  const midnight = Date.parse(date + 'T00:00:00+08:00');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(midnight) || serverDateKey(midnight) !== date || midnight > now)
    throw Error('请指定有效且不晚于今天的北京时间日期 YYYY-MM-DD');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_install'").get())
    throw Error('该库尚未启用运营采集，请指定运行过新版服务的 SQLite 数据库');
  const startedAt = Number(db.prepare('SELECT started_at FROM ops_install WHERE id=1').get()?.started_at);
  const since = serverDateKey(startedAt);
  if (date < since) throw Error('精确日报从 ' + since + ' 开始，早期已确认对局可在累计栏查看');
  const audience = `audience AS (
    SELECT u.id FROM users u ${options.allAccounts ? '' : 'JOIN wechat_users w ON w.user_id=u.id'}
    ${user ? 'WHERE u.id=$user' : ''}
  )`;
  const params: Record<string, string | number> = { $day: date };
  if (user) params.$user = user;
  function period(daily: boolean): Metrics {
    const inPeriod = (key: string) => key + (daily ? ' = $day' : ' <= $day');
    const memberRows = (table: string, condition: string) =>
      `SELECT t.* FROM ${table} t JOIN audience a ON a.id=t.user_id WHERE ${condition}`;
    const q = db.prepare(`WITH ${audience},
      visits AS (${memberRows('ops_activity', inPeriod('t.day'))}),
      events AS (${memberRows('ops_events', inPeriod('t.day'))}),
      queue AS (${memberRows('ops_queue', inPeriod('t.day'))}),
      plays AS (${memberRows('ops_plays', inPeriod('t.day') + (daily ? '' : ' OR t.day IS NULL'))}),
      challenges AS (${memberRows('daily_attempts', inPeriod('t.date_key'))})
      SELECT * FROM
        (SELECT COUNT(*) AS registered FROM audience a LEFT JOIN ops_registrations r ON r.user_id=a.id
          WHERE ${inPeriod('r.day')} ${daily ? '' : 'OR r.day IS NULL'}),
        (SELECT COUNT(DISTINCT user_id) AS active, ROUND(COALESCE(SUM(online_ms),0)/60000.0,2) AS onlineMinutes FROM visits),
        (SELECT COUNT(*) FILTER (WHERE kind='open') AS opens, COUNT(*) FILTER (WHERE kind='friend_room') AS friendRooms,
          COUNT(*) FILTER (WHERE kind='invite_join') AS inviteJoins, COUNT(*) FILTER (WHERE kind GLOB 'share_*') AS shares,
          COUNT(DISTINCT user_id) FILTER (WHERE kind GLOB 'share_*') AS sharers,
          COUNT(*) FILTER (WHERE kind='share_menu') AS shareMenu, COUNT(*) FILTER (WHERE kind='share_invite') AS shareInvite,
          COUNT(*) FILTER (WHERE kind='share_battle') AS shareBattle, COUNT(*) FILTER (WHERE kind='share_daily') AS shareDaily FROM events),
        (SELECT COUNT(*) AS queueAttempts, COUNT(DISTINCT user_id) AS queueUsers,
          COUNT(*) FILTER (WHERE outcome='human' AND resolved_at < $end) AS pairedHuman,
          COUNT(*) FILTER (WHERE outcome='bot' AND resolved_at < $end) AS pairedBot,
          COUNT(*) FILTER (WHERE outcome='cancelled' AND resolved_at < $end) AS cancelled,
          COUNT(*) FILTER (WHERE outcome='expired' AND resolved_at < $end) AS expired,
          COUNT(*) FILTER (WHERE resolved_at IS NULL OR resolved_at >= $end) AS unresolved,
          ROUND(AVG(resolved_at-queued_at) FILTER (WHERE outcome IN ('human','bot') AND resolved_at < $end)/1000.0,2) AS meanWaitSeconds FROM queue),
        (SELECT COUNT(DISTINCT game_id) AS games, COUNT(*) AS plays, COUNT(DISTINCT user_id) AS players,
          COUNT(DISTINCT game_id) FILTER (WHERE kind='human') AS publicHuman,
          COUNT(DISTINCT game_id) FILTER (WHERE kind='bot') AS publicBot,
          COUNT(DISTINCT game_id) FILTER (WHERE kind='friend') AS friendGames,
          COUNT(DISTINCT game_id) FILTER (WHERE kind='unknown') AS unknownMode FROM plays),
        (SELECT COUNT(*) AS dailyAttempts, COUNT(*) FILTER (WHERE solved=1) AS dailySolved FROM challenges)`);
    return q.get({ ...params, $end: midnight + DAY_MS }) as Metrics;
  }
  db.exec('BEGIN');
  try {
    if (user && !db.prepare(`WITH ${audience} SELECT id FROM audience`).get({ $user: user }))
      throw Error('当前账号范围中找不到该玩家 ID');
    const daily = period(true), cumulative = period(false);
    const activation = db.prepare(`WITH ${audience}, firstDay AS (
      SELECT r.user_id, COUNT(p.game_id) AS games FROM ops_registrations r JOIN audience a ON a.id=r.user_id
      JOIN ops_plays p ON p.user_id=r.user_id AND p.day=r.day WHERE r.day=$day GROUP BY r.user_id)
      SELECT COUNT(*) AS firstGame, COUNT(*) FILTER (WHERE games >= 2) AS secondGame FROM firstDay`).get(params)!;
    const startedFriendRooms = Number(db.prepare(`WITH ${audience} SELECT COUNT(*) AS n
      FROM ops_events e JOIN audience a ON a.id=e.user_id WHERE e.kind='friend_room' AND e.day=$day
      AND EXISTS (SELECT 1 FROM ops_plays p WHERE p.game_id=e.event_id AND p.day <= $day)`).get(params)!.n);
    const retention = [1, 7, 30].map(days => {
      const cohort = serverDateKey(midnight - days * DAY_MS);
      if (cohort < since) return { days, cohort, registered: null, returned: null, percent: null };
      const row = db.prepare(`WITH ${audience} SELECT COUNT(*) AS registered, COUNT(v.user_id) AS returned
        FROM ops_registrations r JOIN audience a ON a.id=r.user_id
        LEFT JOIN ops_activity v ON v.user_id=r.user_id AND v.day=$day WHERE r.day=$cohort`).get({ ...params, $cohort: cohort })!;
      const registered = Number(row.registered), returned = Number(row.returned);
      return { days, cohort, registered, returned, percent: ratio(returned, registered) };
    });
    const playerRows = options.players ? db.prepare(`WITH ${audience},
      targets AS (SELECT a.id FROM audience a JOIN ops_activity v ON v.user_id=a.id WHERE v.day=$day),
      q AS (SELECT t.user_id, COUNT(*) AS total, COUNT(*) FILTER (WHERE t.day=$day) AS today
        FROM ops_queue t JOIN targets a ON a.id=t.user_id WHERE t.day <= $day GROUP BY t.user_id),
      p AS (SELECT t.user_id, COUNT(*) AS total, COUNT(*) FILTER (WHERE t.day=$day) AS today,
        COUNT(*) FILTER (WHERE t.kind='friend') AS friends, COUNT(*) FILTER (WHERE t.kind='friend' AND t.day=$day) AS friendsToday
        FROM ops_plays t JOIN targets a ON a.id=t.user_id WHERE t.day <= $day OR t.day IS NULL GROUP BY t.user_id)
      SELECT a.id AS userId, COALESCE(q.today,0) AS matchesToday, COALESCE(q.total,0) AS matchesTotal,
        COALESCE(p.today,0) AS gamesToday, COALESCE(p.total,0) AS gamesTotal,
        COALESCE(p.friendsToday,0) AS friendGamesToday, COALESCE(p.friends,0) AS friendGamesTotal
      FROM targets a LEFT JOIN q ON q.user_id=a.id LEFT JOIN p ON p.user_id=a.id
      ORDER BY gamesToday DESC, matchesToday DESC, a.id`).all(params) : undefined;
    const report = {
      date, timezone: 'Asia/Shanghai', audience: options.allAccounts ? 'all' : 'wechat', user, trackingStartedAt: new Date(startedAt).toISOString(),
      partialDay: date === since || date === serverDateKey(now), daily, cumulative, firstDayPlayers: Number(activation.firstGame),
      firstDayPlayPercent: ratio(Number(activation.firstGame), daily.registered!),
      secondGamePercent: ratio(Number(activation.secondGame), Number(activation.firstGame)),
      humanPairPercent: ratio(daily.pairedHuman!, daily.queueAttempts!), cancelPercent: ratio(daily.cancelled!, daily.queueAttempts!),
      startedFriendRooms, friendRoomStartPercent: ratio(startedFriendRooms, daily.friendRooms!),
      gamesPerPlayer: average(daily.plays!, daily.players!), minutesPerActive: average(daily.onlineMinutes!, daily.active!),
      retention, playerRows,
    };
    db.exec('COMMIT');
    return report;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function main() {
  const { values } = parseArgs({ options: {
    date: { type: 'string' }, db: { type: 'string', default: 'data/digital-bomb.sqlite' },
    user: { type: 'string' }, players: { type: 'boolean' }, 'all-accounts': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('npm run stats -- [--date YYYY-MM-DD] [--players] [--user 玩家ID] [--all-accounts] [--db 数据库路径] [--json]');
    return;
  }
  const db = new DatabaseSync(values.db!, { readOnly: true });
  try {
    const report = operationsReport(db, { date: values.date ?? serverDateKey(), allAccounts: values['all-accounts'], user: values.user, players: values.players });
    if (values.json) { console.log(JSON.stringify(report, null, 2)); return; }
    console.log(`${report.date} 北京时间 · ${report.audience === 'wechat' ? '微信账号' : '全部账号'}${report.user ? ' · ' + report.user : ''}${report.partialDay ? ' · 当日数据未覆盖完整自然日' : ''}`);
    console.table((Object.keys(metrics) as (keyof Metrics)[]).map(k => ({
      指标: metrics[k], 当日: report.daily[k] ?? '—', 截至当日累计: report.cumulative[k] ?? '—',
    })));
    console.table([{
      新用户首日开局人数: report.firstDayPlayers, '新用户首日开局率(%)': report.firstDayPlayPercent ?? '—',
      '首局新用户当日再玩率(%)': report.secondGamePercent ?? '—', '当天所建好友房成局率(%)': report.friendRoomStartPercent ?? '—',
      '真人配对率(%)': report.humanPairPercent ?? '—', '匹配取消率(%)': report.cancelPercent ?? '—',
      对战玩家人均局数: report.gamesPerPlayer ?? '—', 活跃用户人均前台分钟: report.minutesPerActive ?? '—',
    }]);
    console.table(report.retention.map(r => ({ 留存: 'D' + r.days, 注册日: r.cohort, 新增: r.registered ?? '—', 当日回访: r.returned ?? '—', '留存率(%)': r.percent ?? '—' })));
    if (report.playerRows) console.table(report.playerRows.map(p => ({
      玩家ID: p.userId, 当日匹配: p.matchesToday, 累计匹配: p.matchesTotal, 当日局数: p.gamesToday,
      累计局数: p.gamesTotal, 当日好友局: p.friendGamesToday, 累计好友局: p.friendGamesTotal,
    })));
    console.log('采集起点 ' + new Date(report.trackingStartedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) +
      '（北京）。累计开局含可确认的历史结算，早期双真人局的模式未知。');
  } finally { db.close(); }
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : '读取报表失败'); process.exitCode = 1; }
}
