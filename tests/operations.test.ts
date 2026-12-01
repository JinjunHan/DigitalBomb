import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AppActivity } from '../assets/scripts/shared/app-activity';
import { WechatFlow } from '../assets/scripts/shared/wechat-flow';
import { DailyLeaderboardStore } from '../server/daily-leaderboard';
import { OperationsStore } from '../server/operations';
import { operationsReport } from '../server/operations-report';
import { Service, type User } from '../server/service';

const time = (day: string, hour = '12:00:00') => Date.parse(day + 'T' + hour + '+08:00');
function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY);
    CREATE TABLE wechat_users (openid TEXT PRIMARY KEY, user_id TEXT UNIQUE);
    CREATE TABLE results (id TEXT PRIMARY KEY, payload TEXT, created INTEGER)`);
  new DailyLeaderboardStore(db);
  return db;
}
function account(db: DatabaseSync, id: string, wechat = true) {
  db.prepare('INSERT INTO users VALUES (?)').run(id);
  if (wechat) db.prepare('INSERT INTO wechat_users VALUES (?,?)').run('wx-' + id, id);
}

test('accepted queue attempts, each public opponent type, friend rematch and empty rooms have distinct counts', () => {
  const db = database(), date = '2026-11-01';
  let now = time(date);
  const ops = new OperationsStore(db, now), service = new Service(() => now, ops);
  service.wechatSharingEnabled = true;
  const add = (id: string, wechat = true) => {
    account(db, id, wechat); ops.register(id, now); ops.active(id, now);
    return service.add({ id, avatar: 0, name: id }, id);
  };
  const a = add('a'), b = add('b'), c = add('c'), guest = add('web', false);
  let seq = 0;
  const command = (u: User, action: string, payload = {}, id = String(++seq)) =>
    service.command(u, { action, id, payload: { roomId: u.roomId, ...payload } }).error;
  const ok = (u: User, action: string, payload = {}, id?: string) => assert.equal(command(u, action, payload, id), undefined);
  const lock = (u: User, id?: string) => ok(u, 'lock', { digits: '1234' }, id);
  ok(a, 'queue', {}, 'try1'); ok(a, 'queue', {}, 'try1');
  assert.ok(command(a, 'queue')); ok(a, 'cancelQueue'); ok(a, 'cancelQueue');
  ok(a, 'queue'); now += 1700; ok(b, 'queue'); lock(a); lock(b); ok(a, 'resign');
  ok(a, 'create'); const room = service.room(a)!;
  ok(b, 'join', { code: room.code, inviteRoomId: room.id }, 'card'); ok(b, 'join', {}, 'card');
  lock(b); lock(a, 'last-lock'); lock(a, 'last-lock'); ok(b, 'resign');
  ok(b, 'returnToRoom'); ok(a, 'returnToRoom'); lock(a); lock(b);
  ok(c, 'queue'); now += 8001; service.tick(); lock(c);
  now += 5001; service.tick(); ok(c, 'resign');
  ok(c, 'create'); ok(c, 'leave'); // Opened an empty room; never started a game.
  ok(guest, 'queue'); now += 16000; service.tick(); // Dropped before pairing.
  const report = operationsReport(db, { date, players: true }, now);
  assert.deepEqual([report.daily.queueAttempts, report.daily.pairedHuman, report.daily.pairedBot, report.daily.cancelled], [4, 2, 1, 1]);
  assert.deepEqual([report.daily.games, report.daily.publicHuman, report.daily.publicBot, report.daily.friendGames, report.daily.plays], [4, 1, 1, 2, 7]);
  assert.deepEqual([report.daily.friendRooms, report.daily.inviteJoins, report.startedFriendRooms, report.friendRoomStartPercent], [3, 1, 2, 66.7]);
  assert.deepEqual([report.firstDayPlayPercent, report.secondGamePercent, report.humanPairPercent], [100, 66.7, 50]);
  assert.equal(report.daily.registered, 3);
  assert.deepEqual({ ...report.playerRows!.find(r => r.userId === 'a') }, {
    userId: 'a', matchesToday: 2, matchesTotal: 2, gamesToday: 3, gamesTotal: 3, friendGamesToday: 2, friendGamesTotal: 2,
  });
  assert.equal(operationsReport(db, { date, allAccounts: true }, now).daily.expired, 1);
  assert.equal(operationsReport(db, { date, user: 'c' }, now).cumulative.games, 1);
  assert.throws(() => operationsReport(db, { date, user: 'web' }, now), /账号范围/);
  db.close();
});

test('foreground activity splits at Beijing midnight, deduplicates opens on reconnect and excludes background and long gaps', () => {
  const db = database();
  const start = time('2026-11-01', '23:59:58'), midnight = start + 2000;
  const ops = new OperationsStore(db, start);
  account(db, 'a'); ops.register('a', start);
  let p = ops.pulse('a', undefined, 'first', start);
  p = ops.pulse('a', p, 'first', midnight + 3000);
  p = ops.pulse('a', p, null, midnight + 4000);
  p = ops.pulse('a', p, null, midnight + 30000);
  p = ops.pulse('a', p, 'second', midnight + 60000);
  p = ops.pulse('a', undefined, 'second', midnight + 62000);
  p = ops.pulse('a', p, 'second', midnight + 120000);
  ops.pulse('a', p, null, midnight + 122000);
  assert.deepEqual(db.prepare('SELECT day,online_ms FROM ops_activity ORDER BY day').all().map(r => [r.day, r.online_ms]),
    [['2026-11-01', 2000], ['2026-11-02', 6000]]);
  const report = operationsReport(db, { date: '2026-11-02' }, midnight + 130000);
  assert.deepEqual([report.daily.opens, report.cumulative.opens, report.daily.active, report.cumulative.active], [1, 2, 1, 1]);
  assert.deepEqual(report.retention[0], { days: 1, cohort: '2026-11-01', registered: 1, returned: 1, percent: 100 });
  assert.equal(report.retention[1].registered, null);
  db.close();
});

test('retention uses actual registrations on D1/D7/D30, unique returners, and historical cutoffs', () => {
  const db = database(), ops = new OperationsStore(db, time('2026-10-01'));
  for (const [id, day] of [['a', '2026-11-30'], ['b', '2026-11-30'], ['c', '2026-11-24'], ['d', '2026-11-01'], ['later', '2026-12-02']]) {
    account(db, id); ops.register(id, time(day)); ops.active(id, time(day));
  }
  account(db, 'old');
  for (const id of ['a', 'a', 'c', 'old']) ops.active(id, time('2026-12-01'));
  ops.queued('a', 'q', time('2026-12-01', '23:59:59'));
  ops.resolveQueue('a', 'q', 'bot', time('2026-12-02', '00:00:03'));
  const r = operationsReport(db, { date: '2026-12-01' }, time('2026-12-03'));
  assert.deepEqual(r.retention.map(c => [c.registered, c.returned, c.percent]), [[2, 1, 50], [1, 1, 100], [1, 0, 0]]);
  assert.deepEqual([r.daily.registered, r.cumulative.registered, r.daily.unresolved, r.daily.pairedBot], [0, 5, 1, 0]);
  assert.equal(operationsReport(db, { date: '2026-12-02' }, time('2026-12-03')).cumulative.pairedBot, 1);
  assert.throws(() => operationsReport(db, { date: '2026-02-30' }), /有效/);
  assert.throws(() => operationsReport(db, { date: '2026-09-01' }, time('2026-12-01')), /精确日报/);
  db.close();
});

test('historical results recover confirmed games once without inventing friend mode or a start day', () => {
  const db = database(), at = time('2026-12-01');
  account(db, 'wx'); account(db, 'web', false);
  const save = (id: string, reason: string, bot = false) => db.prepare('INSERT INTO results VALUES (?,?,?)').run(id,
    JSON.stringify({ result: { reason }, players: [{ id: 'wx', bot: false }, { id: bot ? 'bot-x' : 'web', bot }] }), at - 90000);
  save('forfeit', 'resigned'); save('vs-bot', 'both_offline', true); save('empty', 'room_expired'); save('left', 'player_left'); save('unready', 'prepare_timeout');
  db.prepare('INSERT INTO results VALUES (?,?,?)').run('invalid', '{', at);
  new OperationsStore(db, at); new OperationsStore(db, at + 1000);
  const r = operationsReport(db, { date: '2026-12-01' }, at);
  assert.deepEqual([r.daily.games, r.cumulative.games, r.cumulative.unknownMode, r.cumulative.publicBot, r.cumulative.friendGames], [0, 2, 1, 1, 0]);
  assert.deepEqual([r.daily.registered, r.cumulative.registered, r.cumulative.plays], [0, 1, 2]);
  assert.equal(operationsReport(db, { date: '2026-12-01', allAccounts: true }, at).cumulative.plays, 3);
  db.close();
});

test('shares track a real menu or explicit handoff, reuse receipts after reconnect, and isolate users', () => {
  const db = database(), date = '2026-12-01', at = time(date);
  const ops = new OperationsStore(db, at), activity = new AppActivity();
  account(db, 'a'); account(db, 'b');
  const first = activity.visitId;
  assert.equal(activity.setVisible(true), false); assert.equal(activity.visitId, first);
  activity.setVisible(false); assert.equal(activity.visitId, null);
  activity.setVisible(true); assert.notEqual(activity.visitId, first);
  let menu!: () => unknown;
  let inRoom = false;
  const flow = new WechatFlow({ onShareAppMessage(f: typeof menu) { menu = f; }, shareAppMessage() {} },
    () => inRoom ? { code: '0101', roomId: 'room' } : undefined, () => {}, source => activity.share('a', source));
  assert.equal(flow.shareCustom('日题'), false); assert.equal(activity.sharesFor('a'), undefined);
  flow.setSharingEnabled(true); menu(); inRoom = true; flow.share(); menu();
  flow.shareCustom('战绩'); flow.shareCustom('日题', '', 'daily');
  const batch = activity.sharesFor('a')!;
  assert.deepEqual(batch.map(s => s.source), ['menu', 'invite', 'invite', 'battle', 'daily']);
  assert.equal(activity.sharesFor('b'), undefined);
  ops.shares('a', [...batch, { id: 'invalid', source: 'unknown' }], at);
  ops.shares('a', [{ id: batch[0].id, source: 'daily' }], at);
  const ack = ops.shares('a', batch, at)!;
  activity.acknowledge('b', ack); assert.equal(activity.sharesFor('a')!.length, 5);
  activity.acknowledge('a', ack); assert.equal(activity.sharesFor('a'), undefined);
  const r = operationsReport(db, { date }, at);
  assert.deepEqual([r.daily.shares, r.daily.shareInvite, r.daily.sharers], [5, 2, 1]);
  db.close();
});
