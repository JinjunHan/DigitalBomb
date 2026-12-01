import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { serverDateKey } from './daily-leaderboard';
import type { Match } from './game';
import { SHARE_SOURCES, type ShareSource } from '../assets/scripts/shared/protocol';

export type QueueOutcome = 'human' | 'bot' | 'cancelled' | 'expired';
export interface Presence { visitId: string; at: number }

const dayMs = 86400000;
const utc8 = 8 * 3600000;
const maxPulseGap = 15000;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const playedReasons = new Set(['cracked', 'same_round', 'reply_missed', 'reply_timeout', 'round_limit', 'resigned', 'timeout', 'disconnect', 'both_offline']);

export class OperationsStore {
  constructor(private db: DatabaseSync, now = Date.now()) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ops_install (id INTEGER PRIMARY KEY CHECK (id=1), started_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_registrations (user_id TEXT PRIMARY KEY, day TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ops_registration_day ON ops_registrations(day, user_id);
      CREATE TABLE IF NOT EXISTS ops_activity (
        user_id TEXT NOT NULL, day TEXT NOT NULL, online_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, day)
      );
      CREATE INDEX IF NOT EXISTS ops_activity_day ON ops_activity(day, user_id);
      CREATE TABLE IF NOT EXISTS ops_events (
        user_id TEXT NOT NULL, kind TEXT NOT NULL, event_id TEXT NOT NULL, day TEXT NOT NULL,
        PRIMARY KEY(user_id, kind, event_id)
      );
      CREATE INDEX IF NOT EXISTS ops_event_day ON ops_events(day, kind);
      CREATE UNIQUE INDEX IF NOT EXISTS ops_share_receipt ON ops_events(user_id, event_id) WHERE kind GLOB 'share_*';
      CREATE TABLE IF NOT EXISTS ops_queue (
        user_id TEXT NOT NULL, attempt_id TEXT NOT NULL, day TEXT NOT NULL, queued_at INTEGER NOT NULL,
        outcome TEXT, resolved_at INTEGER, PRIMARY KEY(user_id, attempt_id)
      );
      CREATE INDEX IF NOT EXISTS ops_queue_day ON ops_queue(day);
      CREATE TABLE IF NOT EXISTS ops_plays (
        game_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT, kind TEXT NOT NULL, PRIMARY KEY(game_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS ops_plays_day ON ops_plays(day, user_id);
      CREATE INDEX IF NOT EXISTS ops_plays_user ON ops_plays(user_id, day);
    `);
    // Record activity in the same SQLite statement as its evidence, including both seats of a match.
    for (const table of ['ops_registrations', 'ops_events', 'ops_queue', 'ops_plays']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_active AFTER INSERT ON ${table} WHEN NEW.day IS NOT NULL BEGIN
        INSERT INTO ops_activity(user_id, day) VALUES (NEW.user_id, NEW.day) ON CONFLICT(user_id, day) DO NOTHING;
      END`);
    }
    this.insertQueue = db.prepare('INSERT OR IGNORE INTO ops_queue(user_id, attempt_id, day, queued_at) VALUES (?,?,?,?)');
    this.endQueue = db.prepare('UPDATE ops_queue SET outcome=?, resolved_at=? WHERE user_id=? AND attempt_id=? AND outcome IS NULL');
    this.insertEvent = db.prepare('INSERT OR IGNORE INTO ops_events(user_id, kind, event_id, day) VALUES (?, ?, ?, ?)');
    this.touchDay = db.prepare('INSERT OR IGNORE INTO ops_activity(user_id,day) VALUES (?,?)');
    this.addTime = db.prepare(`INSERT INTO ops_activity(user_id,day,online_ms) VALUES (?,?,?)
      ON CONFLICT(user_id,day) DO UPDATE SET online_ms=online_ms+excluded.online_ms`);
    // Both human seats are recorded atomically. A bot has no player row.
    this.insertPlays = db.prepare(`INSERT OR IGNORE INTO ops_plays(game_id,day,kind,user_id)
      SELECT ?, ?, ?, uid FROM (SELECT ? AS uid UNION ALL SELECT ?) WHERE uid IS NOT NULL`);
    this.initializeHistory(now);
  }
  private readonly insertEvent;
  private readonly insertQueue;
  private readonly endQueue;
  private readonly touchDay;
  private readonly addTime;
  private readonly insertPlays;
  private nextWarningAt = 0;

  private write(statement: StatementSync, ...values: SQLInputValue[]): boolean {
    try { statement.run(...values); return true; }
    catch (error) {
      // Telemetry failure must not change a lock, queue, or WebSocket acknowledgement into a game error.
      if (Date.now() >= this.nextWarningAt) {
        console.warn('Operations statistics write failed', (error as NodeJS.ErrnoException).code);
        this.nextWarningAt = Date.now() + 60000;
      }
      return false;
    }
  }

  private initializeHistory(now: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('INSERT OR IGNORE INTO ops_install VALUES (1, ?)').run(now).changes) {
        for (const row of this.db.prepare('SELECT id, payload FROM results').iterate()) {
          let old;
          try { old = JSON.parse(String(row.payload)); } catch { continue; }
          if (!playedReasons.has(old?.result?.reason) || !Array.isArray(old.players) || old.players.length !== 2) continue;
          const players: { id: string; bot: boolean }[] = old.players;
          if (!players.every(p => typeof p?.id === 'string' && typeof p.bot === 'boolean')) continue;
          const humans = players.filter(p => !p.bot);
          if (humans.length) this.insertPlays.run(row.id, null, humans.length === 1 ? 'bot' : 'unknown', humans[0].id, humans[1]?.id ?? null);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  register(userId: string, at: number) {
    this.db.prepare('INSERT INTO ops_registrations VALUES (?,?)').run(userId, serverDateKey(at));
  }
  active(userId: string, at: number) { this.write(this.touchDay, userId, serverDateKey(at)); }
  event(userId: string, kind: 'friend_room' | 'invite_join', id: string, at: number) {
    this.write(this.insertEvent, userId, kind, id, serverDateKey(at));
  }
  queued(userId: string, attemptId: string, at: number) {
    this.write(this.insertQueue, userId, attemptId, serverDateKey(at), at);
  }
  resolveQueue(userId: string, attemptId: string, outcome: QueueOutcome, at: number) {
    this.write(this.endQueue, outcome, at, userId, attemptId);
  }
  startGame(room: Match, at: number) {
    const humans = room.seats.filter(s => !s.bot).map(s => s.profile.id);
    const kind = room.mode === 'friend' ? 'friend' : humans.length === 1 ? 'bot' : 'human';
    this.write(this.insertPlays, room.id, serverDateKey(at), kind, humans[0], humans[1] ?? null);
  }
  shares(userId: string, batch: unknown, at: number): string[] | undefined {
    if (!Array.isArray(batch) || !batch.length || batch.length > 32) return;
    const accepted: string[] = [];
    for (const item of batch) {
      if (!validId(item?.id) || !SHARE_SOURCES.includes(item.source as ShareSource)) continue;
      if (this.write(this.insertEvent, userId, 'share_' + item.source, item.id, serverDateKey(at))) accepted.push(item.id);
    }
    return accepted;
  }
  pulse(userId: string, previous: Presence | undefined, visitId: unknown, at: number): Presence | undefined {
    if (visitId !== null && !validId(visitId)) return;
    // Only credit time bounded by two signals on this authenticated socket.
    if (previous && (visitId === null || visitId === previous.visitId) && at > previous.at && at - previous.at <= maxPulseGap) {
      const midnight = Math.floor((at + utc8) / dayMs) * dayMs - utc8;
      if (previous.at < midnight) this.write(this.addTime, userId, serverDateKey(previous.at), midnight - previous.at);
      const duration = at - Math.max(previous.at, midnight);
      if (duration > 0) this.write(this.addTime, userId, serverDateKey(at), duration);
    }
    if (visitId === null) return;
    if (visitId !== previous?.visitId && !this.write(this.insertEvent, userId, 'open', visitId, serverDateKey(at))) return;
    if (!previous || previous.visitId !== visitId || at - previous.at > maxPulseGap || serverDateKey(at) !== serverDateKey(previous.at)) this.active(userId, at);
    return { visitId, at };
  }
}
