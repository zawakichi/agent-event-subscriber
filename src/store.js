import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function matches(subscription, event) {
  const { attributes } = event;
  return subscription.connection === event.connection &&
    (subscription.types.includes('*') || subscription.types.includes(event.type)) &&
    Object.entries(subscription.equals).every(([key, value]) =>
      Object.hasOwn(attributes, key) && attributes[key] === value) &&
    Object.entries(subscription.startsWith).every(([key, value]) =>
      Object.hasOwn(attributes, key) && typeof attributes[key] === 'string' &&
      attributes[key].startsWith(value));
}

export class Store {
  constructor(path, subscriptions = [], targets = new Map()) {
    this.subscriptions = subscriptions;
    this.targets = targets;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS receipts (
        connection TEXT NOT NULL,
        event_id TEXT NOT NULL,
        PRIMARY KEY (connection, event_id)
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        connection TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        target TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        available_at INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS pending_jobs ON jobs(status, available_at);
    `);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  matching(event) {
    return this.subscriptions.filter(subscription => matches(subscription, event));
  }

  seen(connection, id) {
    return Boolean(this.db.prepare(
      'SELECT 1 FROM receipts WHERE connection = ? AND event_id = ?',
    ).get(connection, id));
  }

  checkpoint(connection) {
    return this.db.prepare('SELECT value FROM checkpoints WHERE connection = ?')
      .get(connection)?.value;
  }

  saveCheckpoint(connection, value) {
    this.db.prepare(`
      INSERT INTO checkpoints(connection, value) VALUES (?, ?)
      ON CONFLICT(connection) DO UPDATE SET value = excluded.value
    `).run(connection, value);
  }

  baseline(connection, value, ids = []) {
    this.transaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)');
      for (const id of ids) insert.run(connection, id);
      this.saveCheckpoint(connection, value);
    });
  }

  ingest(event, checkpoint) {
    return this.transaction(() => {
      const receipt = this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)')
        .run(event.connection, event.id);
      if (checkpoint !== undefined) this.saveCheckpoint(event.connection, checkpoint);
      if (receipt.changes === 0) return 0;

      const subscriptions = this.matching(event);
      const insert = this.db.prepare(`
        INSERT INTO jobs(id, subscription_id, target, kind, body, max_attempts, available_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const subscription of subscriptions) {
        const id = createHash('sha256').update(JSON.stringify([
          event.source, event.connection, event.id, subscription.id,
        ])).digest('hex');
        const body = JSON.stringify({
          version: 1,
          id,
          subscriptionId: subscription.id,
          instruction: subscription.instruction,
          event,
        });
        const target = this.targets.get(subscription.target);
        insert.run(id, subscription.id, subscription.target, target.kind, body,
          target.maxAttempts, Date.now());
      }
      return subscriptions.length;
    });
  }

  recover() {
    this.db.prepare(`
      UPDATE jobs
      SET status = CASE WHEN kind = 'http' AND attempts < max_attempts THEN 'pending' ELSE 'failed' END,
          available_at = ?, error = 'Worker interrupted'
      WHERE status = 'running'
    `).run(Date.now());
  }

  claim() {
    return this.db.prepare(`
      UPDATE jobs SET status = 'running', attempts = attempts + 1
      WHERE id = (
        SELECT id FROM jobs WHERE status = 'pending' AND available_at <= ?
        ORDER BY available_at, rowid LIMIT 1
      )
      RETURNING *
    `).get(Date.now());
  }

  complete(id) {
    this.db.prepare("UPDATE jobs SET status = 'done', error = NULL WHERE id = ?").run(id);
  }

  fail(job, error, retryAt) {
    const canRetry = job.attempts < job.max_attempts && retryAt !== undefined;
    this.db.prepare('UPDATE jobs SET status = ?, error = ?, available_at = ? WHERE id = ?')
      .run(canRetry ? 'pending' : 'failed', error, retryAt ?? Date.now(), job.id);
  }

  status() {
    return this.db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all();
  }

  failures() {
    return this.db.prepare(`
      SELECT id, subscription_id, target, attempts, error FROM jobs
      WHERE status = 'failed' ORDER BY rowid DESC
    `).all();
  }

  retry(id) {
    return this.db.prepare(`
      UPDATE jobs SET status = 'pending', attempts = 0, available_at = ?, error = NULL
      WHERE id = ? AND status = 'failed'
    `).run(Date.now(), id).changes === 1;
  }

  close() {
    this.db.close();
  }
}
