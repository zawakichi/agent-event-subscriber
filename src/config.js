import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const sourceTypes = new Set(['github', 'slack', 'discord', 'google-drive', 'webhook']);
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const envPattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const snowflakePattern = /^\d{1,20}$/;

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assert(condition, location) {
  if (!condition) throw new Error(`Invalid configuration: ${location}`);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function integer(value, fallback, min, max, label) {
  const configured = value ?? fallback;
  assert(Number.isSafeInteger(configured) && configured >= min && configured <= max, label);
  return configured;
}

function envValue(env, name, label, required) {
  assert(typeof name === 'string' && envPattern.test(name), label);
  const value = env[name];
  assert(!required || nonempty(value), `${label} (environment variable ${name} is missing)`);
  return value;
}

function targetConfig(id, target, env, required) {
  const label = `targets.${id}`;
  assert(isRecord(target), label);
  const common = {
    ...target,
    timeoutMs: integer(target.timeoutMs, target.kind === 'command' ? 900_000 : 15_000,
      100, 3_600_000, `${label}.timeoutMs`),
  };
  if (target.kind === 'http') {
    let url;
    try {
      url = new URL(target.url);
    } catch {
      throw new Error(`Invalid configuration: ${label}.url`);
    }
    assert(url.protocol === 'https:' || (url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)), `${label}.url`);
    assert(!url.username && !url.password, `${label}.url credentials`);
    return {
      ...common,
      url,
      authorization: target.authorizationEnv === undefined ? undefined :
        envValue(env, target.authorizationEnv, `${label}.authorizationEnv`, required),
      maxAttempts: integer(target.maxAttempts, 6, 1, 20, `${label}.maxAttempts`),
    };
  }

  assert(target.kind === 'command', `${label}.kind`);
  assert(nonempty(target.command), `${label}.command`);
  assert(nonempty(target.cwd) && isAbsolute(target.cwd), `${label}.cwd must be absolute`);
  assert(Array.isArray(target.args) && target.args.every(arg => typeof arg === 'string'),
    `${label}.args`);
  assert(Array.isArray(target.env ?? []) && (target.env ?? []).every(name => envPattern.test(name)),
    `${label}.env`);
  const envNames = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'SYSTEMROOT', ...(target.env ?? [])];
  return {
    ...common,
    maxAttempts: 1,
    processEnv: Object.fromEntries(envNames.filter(name => env[name] !== undefined)
      .map(name => [name, env[name]])),
  };
}

function connectionConfig(id, connection, env, required) {
  const label = `connections.${id}`;
  assert(isRecord(connection) && sourceTypes.has(connection.source), `${label}.source`);
  if (['github', 'slack', 'webhook'].includes(connection.source)) {
    return {
      ...connection,
      secret: envValue(env, connection.secretEnv, `${label}.secretEnv`, required),
    };
  }
  const common = {
    ...connection,
    intervalMs: integer(connection.intervalMs, 60_000, 1_000, 86_400_000, `${label}.intervalMs`),
  };
  if (connection.source === 'discord') {
    assert(typeof connection.channelId === 'string' && snowflakePattern.test(connection.channelId),
      `${label}.channelId`);
    assert(connection.includeBots === undefined || typeof connection.includeBots === 'boolean',
      `${label}.includeBots`);
    return {
      ...common,
      token: envValue(env, connection.tokenEnv, `${label}.tokenEnv`, required),
    };
  }

  assert(typeof connection.folderId === 'string' && /^[a-zA-Z0-9_-]+$/.test(connection.folderId),
    `${label}.folderId`);
  assert(connection.recursive === undefined || typeof connection.recursive === 'boolean',
    `${label}.recursive`);
  return {
    ...common,
    clientId: envValue(env, connection.clientIdEnv, `${label}.clientIdEnv`, required),
    clientSecret: envValue(env, connection.clientSecretEnv, `${label}.clientSecretEnv`, required),
    refreshToken: envValue(env, connection.refreshTokenEnv, `${label}.refreshTokenEnv`, required),
    maxTextBytes: integer(connection.maxTextBytes, 100_000, 1, 1_000_000, `${label}.maxTextBytes`),
  };
}

export function readConfig(file, { env = process.env, requireSecrets = true } = {}) {
  const input = JSON.parse(readFileSync(file, 'utf8'));
  assert(isRecord(input), 'root');
  assert(isRecord(input.connections), 'connections');
  assert(isRecord(input.targets), 'targets');
  assert(Array.isArray(input.subscriptions), 'subscriptions');
  assert(nonempty(input.database ?? './data/events.sqlite'), 'database');
  assert(nonempty(input.host ?? '127.0.0.1'), 'host');

  const entries = (items, section, normalize) => new Map(Object.entries(items).map(([id, item]) => {
    assert(idPattern.test(id), `${section} ID`);
    return [id, normalize(id, item, env, requireSecrets)];
  }));
  const connections = entries(input.connections, 'connections', connectionConfig);
  const targets = entries(input.targets, 'targets', targetConfig);
  const ids = new Set();
  const subscriptions = input.subscriptions.map(subscription => {
    assert(isRecord(subscription), 'subscription');
    const { id, connection, types, target, instruction, equals = {}, startsWith = {} } = subscription;
    assert(typeof id === 'string' && idPattern.test(id) && !ids.has(id), 'subscription ID');
    ids.add(id);
    const label = `subscriptions.${id}`;
    assert(connections.has(connection), `${label}.connection`);
    assert(targets.has(target), `${label}.target`);
    assert(Array.isArray(types) && types.length > 0 && types.every(nonempty), `${label}.types`);
    assert(nonempty(instruction), `${label}.instruction`);
    assert(isRecord(equals) && Object.values(equals).every(value =>
      ['string', 'number', 'boolean'].includes(typeof value)), `${label}.equals`);
    assert(isRecord(startsWith) && Object.values(startsWith).every(nonempty), `${label}.startsWith`);
    return { id, connection, types, target, instruction, equals, startsWith };
  });

  return {
    host: input.host ?? '127.0.0.1',
    port: integer(input.port, 8787, 1, 65_535, 'port'),
    maxBodyBytes: integer(input.maxBodyBytes, 2_000_000, 1024, 25_000_000, 'maxBodyBytes'),
    database: resolve(input.database ?? './data/events.sqlite'),
    connections,
    targets,
    subscriptions,
  };
}
