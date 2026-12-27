import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isRecord } from './config.js';

const validLabel = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function eventEnvelope(connectionId, source, id, type, attributes, text, data) {
  return {
    version: 1,
    source,
    connection: connectionId,
    id,
    type,
    receivedAt: new Date().toISOString(),
    attributes,
    ...(typeof text === 'string' && { text }),
    data,
  };
}

function verify(request, body, connection) {
  const headers = request.headers;
  const hmac = createHmac('sha256', connection.secret);
  let actual;
  let prefix;
  if (connection.source === 'github') {
    actual = headers['x-hub-signature-256'];
    prefix = 'sha256=';
  } else {
    const slack = connection.source === 'slack';
    const timestamp = headers[slack ? 'x-slack-request-timestamp' : 'x-event-timestamp'];
    if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
      return false;
    }
    actual = headers[slack ? 'x-slack-signature' : 'x-event-signature'];
    prefix = slack ? 'v0=' : 'sha256=';
    hmac.update(slack ? `v0:${timestamp}:` : `${timestamp}.`);
  }
  const expected = Buffer.from(prefix + hmac.update(body).digest('hex'));
  return typeof actual === 'string' && Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), expected);
}

function githubEvent(headers, body, connectionId) {
  const id = headers['x-github-delivery'];
  const type = headers['x-github-event'];
  if (type === 'ping') return null;
  if (!validLabel(id) || !validLabel(type)) throw new RequestError(400, 'Missing delivery headers');
  const action = typeof body.action === 'string' ? body.action : undefined;
  return eventEnvelope(connectionId, 'github', id, action ? `${type}.${action}` : type, {
    repository: body.repository?.full_name,
    sender: body.sender?.login,
    action,
  }, body.comment?.body ?? body.issue?.body ?? body.pull_request?.body, body);
}

function slackEvent(body, connectionId) {
  if (body.type !== 'event_callback') return null;
  const event = body.event;
  if (!isRecord(event) || !validLabel(body.event_id) || !validLabel(event.type)) {
    throw new RequestError(400, 'Invalid Slack event');
  }
  return eventEnvelope(connectionId, 'slack', body.event_id, event.type, {
    teamId: body.team_id,
    channelId: event.channel,
    userId: event.user,
    subtype: event.subtype,
  }, event.text, event);
}

function genericEvent(body, connectionId) {
  const { id, type, attributes = {}, text, data = {} } = body;
  if (!validLabel(id) || !validLabel(type) || !isRecord(attributes) ||
    !Object.values(attributes).every(value => ['string', 'number', 'boolean'].includes(typeof value)) ||
    (text !== undefined && typeof text !== 'string')) {
    throw new RequestError(400, 'Invalid event');
  }
  return eventEnvelope(connectionId, 'webhook', id, type, attributes, text, data);
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    throw new RequestError(413, 'Event too large');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, 'Event too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function webhookServer(config, store, log) {
  return createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (request, response) => {
    try {
      if (request.url === '/healthz' && request.method === 'GET') {
        json(response, 200, { ok: true });
        return;
      }
      const connectionId = /^\/hooks\/([a-zA-Z0-9_-]+)$/.exec(request.url)?.[1];
      const connection = config.connections.get(connectionId);
      if (!connection?.secret || request.method !== 'POST') {
        json(response, 404, { error: 'Not found' });
        return;
      }
      const raw = await readBody(request, config.maxBodyBytes);
      if (!verify(request, raw, connection)) throw new RequestError(401, 'Invalid signature');

      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new RequestError(400, 'Invalid JSON');
      }
      if (!isRecord(body)) throw new RequestError(400, 'Expected a JSON object');
      if (connection.source === 'slack' && body.type === 'url_verification') {
        if (typeof body.challenge !== 'string') throw new RequestError(400, 'Invalid challenge');
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(body.challenge);
        return;
      }
      const event = connection.source === 'github' ? githubEvent(request.headers, body, connectionId) :
        connection.source === 'slack' ? slackEvent(body, connectionId) :
          genericEvent(body, connectionId);
      const enqueued = event ? store.ingest(event) : 0;
      json(response, 200, { enqueued });
    } catch (error) {
      if (error.status === 413) {
        response.setHeader('connection', 'close');
        request.resume();
      }
      if (!error.status) log('webhook_error', { code: error.code ?? 'INTERNAL' });
      if (!response.destroyed) json(response, error.status ?? 500, {
        error: error.status ? error.message : 'Could not store event',
      });
    }
  });
}
