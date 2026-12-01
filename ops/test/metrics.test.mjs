import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { metricsServer } from '../adapter.mjs';

test('trends and player totals respect audience, historical unknown dates and report cutoff', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); CREATE TABLE wechat_users(user_id TEXT);
    CREATE TABLE ops_install(id INTEGER,started_at INTEGER); CREATE TABLE ops_registrations(user_id TEXT,day TEXT);
    CREATE TABLE ops_activity(user_id TEXT,day TEXT); CREATE TABLE ops_events(user_id TEXT,day TEXT,kind TEXT);
    CREATE TABLE ops_queue(user_id TEXT,day TEXT); CREATE TABLE ops_plays(user_id TEXT,day TEXT,kind TEXT,game_id TEXT);
    INSERT INTO ops_install VALUES (1,1704038400000);
    INSERT INTO users VALUES ('alpha'),('beta'),('guest'),('future');
    INSERT INTO wechat_users VALUES ('alpha'),('beta'),('future');
    INSERT INTO ops_registrations VALUES ('future','2024-01-04');
    INSERT INTO ops_activity VALUES ('alpha','2024-01-02'),('beta','2024-01-02'),('guest','2024-01-02');
    INSERT INTO ops_events VALUES ('alpha','2024-01-02','open'),('guest','2024-01-02','open');
    INSERT INTO ops_queue VALUES ('alpha','2024-01-01'),('alpha','2024-01-02'),('alpha','2024-01-03');
    INSERT INTO ops_plays VALUES ('alpha',NULL,'unknown','old'),('alpha','2024-01-02','friend','g1'),
      ('beta','2024-01-02','friend','g1'),('guest','2024-01-02','bot','guest-only'),('alpha','2024-01-03','friend','g2');
  `);
  const service = metricsServer(db, (_db, options) => options);
  await new Promise(r => service.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => service.close(r)); db.close(); });
  const get = (path, query = '') => fetch('http://127.0.0.1:' + service.address().port + '/' + path + '?date=2024-01-02' + query);
  const overview = await (await get('overview')).json();
  assert.equal(overview.report.allAccounts, false);
  assert.equal(overview.trend.length, 7);
  assert.equal(overview.trend[0].games, null);
  assert.equal(overview.trend.at(-2).games, 0);
  assert.deepEqual(overview.trend.at(-1), {date:'2024-01-02', active:2, games:1, friendGames:1, opens:1});
  assert.equal((await (await get('overview','&audience=all&days=30')).json()).trend.at(-1).games, 2);
  const players = await (await get('players')).json();
  assert.equal(players.total, 2);
  assert.deepEqual(players.rows[0], {userId:'alpha',matchesToday:1,matchesTotal:2,gamesToday:1,gamesTotal:2,friendGamesToday:1,friendGamesTotal:1});
  assert.equal((await (await get('players','&search=future')).json()).total, 0);
  assert.equal((await (await get('players','&search=guest&audience=all')).json()).total, 1);
  assert.equal((await get('overview','&days=15')).status, 400);
});
