import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { readConfig } from './config.js';
import { discordPoller, drivePoller } from './pollers.js';
import { Store } from './store.js';
import { webhookServer } from './webhooks.js';
import { deliverOne } from './worker.js';

function log(event, fields = {}) {
  process.stdout.write(JSON.stringify({
    time: new Date().toISOString(), event, ...fields,
  }) + '\n');
}

async function pause(ms, signal) {
  await sleep(ms, undefined, { signal }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  });
}

async function serve(config, store) {
  const server = webhookServer(config, store, log);
  server.listen(config.port, config.host);
  await once(server, 'listening');
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  log('listening', { host: config.host, port: config.port });

  const tasks = [];
  try {
    store.recover();
    for (const [id, connection] of config.connections) {
      const poller = connection.source === 'discord' ? discordPoller(id, connection, store, fetch, log) :
        connection.source === 'google-drive' ? drivePoller(id, connection, store, fetch, log) :
          null;
      if (!poller) continue;
      tasks.push((async () => {
        while (!signal.aborted) {
          let delay = connection.intervalMs;
          try {
            await poller(signal);
          } catch (error) {
            if (!signal.aborted) log('poll_error', { connection: id, reason: error.message });
            delay = Math.max(delay, error.delay ?? 0);
          }
          await pause(delay, signal);
        }
      })());
    }
    tasks.push((async () => {
      while (!signal.aborted) {
        const delivered = await deliverOne(store, config.targets, log, fetch, signal);
        if (!delivered) await pause(250, signal);
      }
    })());
    await Promise.race([once(signal, 'abort'), ...tasks]);
  } finally {
    controller.abort();
    await Promise.allSettled(tasks);
    await new Promise(resolve => server.close(resolve));
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

async function main() {
  const [command = 'serve', configFile = 'config.local.json', jobId] = process.argv.slice(2);
  if (!['serve', 'status', 'failures', 'retry'].includes(command) || (command === 'retry' && !jobId)) {
    throw new Error('Usage: node src/cli.js serve|status|failures|retry [config.json] [job-id]');
  }
  process.umask(0o077);
  const config = readConfig(configFile, { requireSecrets: command === 'serve' });
  const store = new Store(config.database, config.subscriptions, config.targets);
  try {
    if (command === 'serve') await serve(config, store);
    if (command === 'status') console.log(JSON.stringify(store.status(), null, 2));
    if (command === 'failures') console.log(JSON.stringify(store.failures(), null, 2));
    if (command === 'retry' && !store.retry(jobId)) throw new Error('Failed job not found');
  } finally {
    store.close();
  }
}

main().catch(error => {
  const message = error instanceof SyntaxError ? 'Invalid JSON configuration' : error.message;
  console.error(message);
  process.exitCode = 1;
});
