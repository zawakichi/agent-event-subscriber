import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discordPoller, drivePoller } from '../src/pollers.js';
import { Store } from '../src/store.js';
import { eventEnvelope, webhookServer } from '../src/webhooks.js';
import { deliverOne } from '../src/worker.js';

const log = () => {};
const secret = 'test-credential';
const routes = (...names) => names.map(connection => ({
  id: connection, connection, types: ['*'], target: 'agent',
  instruction: 'Check acceptance criteria.',
  equals: {}, startsWith: {},
}));
const httpTargets = new Map([['agent', {
  kind: 'http', url: 'http://127.0.0.1/job', timeoutMs: 1000, maxAttempts: 2,
}]]);

function sign(body, prefix = '') {
  return createHmac('sha256', secret).update(prefix).update(body).digest('hex');
}

test('validates signatures, handles Slack setup, filters GitHub, and deduplicates deliveries', async t => {
  const subscriptions = routes('git', 'slack', 'generic');
  subscriptions[0].equals = { repository: 'team/app' };
  subscriptions.push({ ...subscriptions[0], id: 'another-git-route', types: ['issues.opened'] });
  const store = new Store(':memory:', subscriptions, httpTargets);
  const server = webhookServer({
    maxBodyBytes: 1024,
    connections: new Map([
      ['git', { source: 'github', secret }],
      ['slack', { source: 'slack', secret }],
      ['generic', { source: 'webhook', secret }],
    ]),
  }, store, log);
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(() => { store.close(); resolve(); })));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, headers) => fetch(`${origin}/hooks/${route}`, { method: 'POST', body, headers });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const event = JSON.stringify({ action: 'opened', repository: { full_name: 'team/app' } });
  const ghHeaders = {
    'x-github-event': 'issues',
    'x-github-delivery': 'test-id',
    'x-hub-signature-256': `sha256=${sign(event)}`,
  };
  assert.equal((await post('git', event + ' ', ghHeaders)).status, 401);
  assert.equal((await post('git', 'a'.repeat(1025), ghHeaders)).status, 413);
  assert.deepEqual(await (await post('git', event, ghHeaders)).json(), { enqueued: 2 });
  assert.deepEqual(await (await post('git', event, ghHeaders)).json(), { enqueued: 0 });
  const denied = JSON.stringify({ action: 'opened', repository: { full_name: 'other/app' } });
  assert.deepEqual(await (await post('git', denied, {
    ...ghHeaders,
    'x-github-delivery': 'another-event',
    'x-hub-signature-256': `sha256=${sign(denied)}`,
  })).json(), { enqueued: 0 });

  const challenge = JSON.stringify({ type: 'url_verification', challenge: 'example-token' });
  assert.equal(await (await post('slack', challenge, {
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': `v0=${sign(challenge, `v0:${timestamp}:`)}`,
  })).text(), 'example-token');
  const slackEvent = JSON.stringify({
    type: 'event_callback', event_id: 'slack-id', team_id: 'team',
    event: { type: 'app_mention', text: 'hello', channel: 'channel' },
  });
  assert.deepEqual(await (await post('slack', slackEvent, {
    'x-slack-request-timestamp': timestamp,
    'x-slack-signature': `v0=${sign(slackEvent, `v0:${timestamp}:`)}`,
  })).json(), { enqueued: 1 });

  const generic = JSON.stringify({ id: 'generic-id', type: 'task.created', attributes: { from: 'test' } });
  assert.equal((await post('generic', generic, {
    'x-event-timestamp': '17',
    'x-event-signature': `sha256=${sign(generic, '17.')}`,
  })).status, 401);
  assert.deepEqual(await (await post('generic', generic, {
    'x-event-timestamp': timestamp,
    'x-event-signature': `sha256=${sign(generic, `${timestamp}.`)}`,
  })).json(), { enqueued: 1 });
  assert.equal(store.status()[0].count, 4);
});

test('finds a newly placed Meet document in a nested folder after restart and delivers its text', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'subscriber-drive-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = join(scratch, 'events.sqlite');
  const mime = 'application/vnd.google-apps.document';
  const subscriptions = routes('meet');
  subscriptions[0].types = ['document.added'];
  subscriptions[0].startsWith = { name: '開発定例' };
  const connection = {
    folderId: 'folder', recursive: true, clientId: 'oauth-id', clientSecret: secret,
    refreshToken: 'refresh', maxTextBytes: 64,
  };
  let added = false;
  let exports = 0;
  const fakeDrive = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'oauth2.googleapis.com') {
      assert.equal(options.body.get('grant_type'), 'refresh_token');
      return Response.json({ access_token: 'token', expires_in: 3600 });
    }
    assert.equal(options.headers.authorization, 'Bearer token');
    if (url.pathname.endsWith('/files') && url.searchParams.get('q').startsWith("'folder'")) {
      return Response.json({ files: [
        { id: 'meeting-child', mimeType: 'application/vnd.google-apps.folder' },
      ] });
    }
    if (url.pathname.endsWith('/files')) {
      assert.match(url.searchParams.get('q'), /meeting-child/);
      return Response.json({ files: [
        { id: 'old', name: '開発定例 先週', mimeType: mime },
        ...(added ? [
          { id: 'skip', name: 'Other meeting', mimeType: mime },
          { id: 'next', name: '開発定例 次回', mimeType: mime },
        ] : []),
      ] });
    }
    assert.equal(url.pathname, '/drive/v3/files/next/export');
    assert.equal(url.searchParams.get('mimeType'), 'text/plain');
    exports += 1;
    return new Response('バグ修正とテストを追加');
  };

  const first = new Store(db, subscriptions, httpTargets);
  await drivePoller('meet', connection, first, fakeDrive)();
  assert.deepEqual(first.status(), []);
  first.close();

  const store = new Store(db, subscriptions, httpTargets);
  t.after(() => store.close());
  const poll = drivePoller('meet', connection, store, fakeDrive);
  added = true;
  await poll();
  await poll();
  assert.equal(exports, 1);
  await deliverOne(store, httpTargets, log, async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.event.text, 'バグ修正とテストを追加');
    assert.equal(body.event.attributes.parentFolderId, 'meeting-child');
    assert.equal(body.instruction, 'Check acceptance criteria.');
    assert.equal(options.headers['idempotency-key'], body.id);
    return new Response(null, { status: 204 });
  });
  assert.equal(store.status()[0].status, 'done');
});

test('Discord baselines old messages, reads back through pagination, and ignores bot posts', async () => {
  const store = new Store(':memory:', routes('discord'), httpTargets);
  try {
    const sample = (n, bot = false) => ({ id: String(n), content: `message ${n}`, author: { bot } });
    let messages = [sample(100)];
    const poll = discordPoller('discord', { channelId: '42', token: secret }, store, async input => {
      const query = new URL(input).searchParams;
      const limit = Number(query.get('limit'));
      const before = Number(query.get('before') ?? Infinity);
      return Response.json(messages.filter(message => Number(message.id) < before).slice(0, limit));
    });
    await poll();
    assert.deepEqual(store.status(), []);
    messages = Array.from({ length: 108 }, (_, index) => sample(207 - index, index === 0));
    await poll();
    await poll();
    assert.equal(store.checkpoint('discord'), '207');
    assert.equal(store.status()[0].count, 106);
    assert.equal(JSON.parse(store.claim().body).event.id, '101');
  } finally {
    store.close();
  }
});

test('retries HTTP errors with the original job ID and requeues failed jobs explicitly', async () => {
  const store = new Store(':memory:', routes('source'), httpTargets);
  try {
    store.ingest(eventEnvelope('source', 'webhook', 'delivery', 'test', {}, 'data', {}));
    let id;
    const unavailable = async (_url, options) => {
      id ??= options.headers['idempotency-key'];
      assert.equal(options.headers['idempotency-key'], id);
      return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
    };
    await deliverOne(store, httpTargets, log, unavailable);
    assert.equal(store.status()[0].status, 'pending');
    assert.equal(await deliverOne(store, httpTargets, log, unavailable), false);
    store.db.prepare('UPDATE jobs SET available_at = 0 WHERE id = ?').run(id);
    await deliverOne(store, httpTargets, log, unavailable);
    assert.equal(store.failures()[0].error, 'Agent HTTP status 429');
    assert.equal(store.failures()[0].attempts, 2);
    assert.equal(store.retry(id), true);
    assert.equal(store.status()[0].status, 'pending');
  } finally {
    store.close();
  }
});

test('runs a command in its configured workspace with literal JSON and a restricted environment', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'subscriber-command-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const targets = new Map([['agent', {
    kind: 'command', timeoutMs: 1000, maxAttempts: 1, cwd: scratch,
    command: process.execPath,
    args: ['--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      if (process.env.PATH || !process.env.AGENT_EVENT_JOB_ID) process.exit(9);
      writeFileSync('result.json', readFileSync(0));
    `],
    processEnv: {},
  }]]);
  const store = new Store(':memory:', routes('source'), targets);
  t.after(() => store.close());
  const text = 'Literal $(touch unexpected-file)';
  store.ingest(eventEnvelope('source', 'webhook', 'delivery', 'test', {}, text, {}));
  assert.equal(await deliverOne(store, targets, log), true);
  assert.equal(store.status()[0].status, 'done');
  assert.equal(JSON.parse(readFileSync(join(scratch, 'result.json'))).event.text, text);
});

test('recovering an interrupted command requires explicit redrive', () => {
  const store = new Store(':memory:', routes('source'), new Map([
    ['agent', { kind: 'command', maxAttempts: 1 }],
  ]));
  try {
    store.ingest(eventEnvelope('source', 'webhook', 'delivery', 'test', {}, '', {}));
    const { id } = store.claim();
    store.recover();
    assert.equal(store.failures()[0].id, id);
    assert.equal(store.claim(), undefined);
    assert.equal(store.retry(id), true);
    assert.equal(store.claim().id, id);
  } finally {
    store.close();
  }
});
