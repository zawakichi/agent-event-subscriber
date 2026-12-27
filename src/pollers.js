import { eventEnvelope } from './webhooks.js';
import { retryDelay } from './worker.js';

const DISCORD = 'https://discord.com/api/v10';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const DOC = 'application/vnd.google-apps.document';
const FOLDER = 'application/vnd.google-apps.folder';

async function request(fetchImpl, service, url, { signal, ...options }) {
  const timeout = AbortSignal.timeout(15_000);
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    throw new Error(`${service} request failed or timed out`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const error = new Error(`${service} HTTP status ${response.status}`);
    error.delay = retryDelay(response.headers.get('retry-after'));
    throw error;
  }
  return response;
}

function discordIdCompare(left, right) {
  const first = BigInt(left);
  const second = BigInt(right);
  return first === second ? 0 : first > second ? 1 : -1;
}

export function discordPoller(id, connection, store, fetchImpl = fetch, log = () => {}) {
  return async signal => {
    const last = store.checkpoint(id);
    const pending = [];
    let before;
    do {
      const query = new URLSearchParams({ limit: last === undefined ? '1' : '100' });
      if (before) query.set('before', before);
      const response = await request(fetchImpl, 'Discord',
        `${DISCORD}/channels/${connection.channelId}/messages?${query}`, {
          headers: { authorization: `Bot ${connection.token}` },
          signal,
        });
      const messages = await response.json();
      if (!Array.isArray(messages) || messages.some(message =>
        typeof message?.id !== 'string' || !/^\d{1,20}$/.test(message.id))) {
        throw new Error('Invalid Discord response');
      }
      messages.sort((a, b) => discordIdCompare(b.id, a.id));
      if (last === undefined) {
        store.baseline(id, messages[0]?.id ?? '0');
        log('baseline_ready', { connection: id });
        return;
      }
      for (const message of messages) {
        if (discordIdCompare(message.id, last) <= 0) break;
        pending.push(message);
      }
      const oldest = messages.at(-1)?.id;
      before = messages.length === 100 && discordIdCompare(oldest, last) > 0 ? oldest : undefined;
    } while (before);

    for (const message of pending.reverse()) {
      const attributes = {
        channelId: connection.channelId,
        authorId: message.author?.id,
        content: message.content,
        bot: Boolean(message.author?.bot || message.webhook_id),
      };
      if (attributes.bot && !connection.includeBots) {
        store.saveCheckpoint(id, message.id);
        continue;
      }
      store.ingest(eventEnvelope(id, 'discord', message.id, 'message.created',
        attributes, message.content, message), message.id);
    }
  };
}

async function driveFiles(fetchImpl, connection, headers, signal) {
  const folders = new Set([connection.folderId]);
  const documents = new Map();
  for (const folder of folders) {
    let pageToken;
    do {
      const mimes = connection.recursive ? `(mimeType = '${DOC}' or mimeType = '${FOLDER}')` :
        `mimeType = '${DOC}'`;
      const query = new URLSearchParams({
        q: `'${folder}' in parents and trashed = false and ${mimes}`,
        pageSize: '100',
        fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,webViewLink)',
        includeItemsFromAllDrives: 'true',
        supportsAllDrives: 'true',
      });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request(fetchImpl, 'Google Drive', `${DRIVE}/files?${query}`,
        { headers, signal });
      const page = await response.json();
      if (!Array.isArray(page.files) || page.incompleteSearch) {
        throw new Error('Incomplete Google Drive folder listing');
      }
      for (const file of page.files) {
        if (typeof file?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(file.id)) {
          throw new Error('Invalid Google Drive file ID');
        }
        if (file.mimeType === DOC) documents.set(file.id, { ...file, parentFolderId: folder });
        if (connection.recursive && file.mimeType === FOLDER) folders.add(file.id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  }
  return documents;
}

async function readText(response, limit) {
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  if (response.body) {
    for await (const chunk of response.body) {
      const remaining = limit - bytes;
      text += decoder.decode(chunk.subarray(0, remaining), { stream: true });
      if (chunk.length > remaining) return { text, truncated: true };
      bytes += chunk.length;
    }
  }
  return { text: text + decoder.decode(), truncated: false };
}

export function drivePoller(id, connection, store, fetchImpl = fetch, log = () => {}) {
  let token;
  let tokenUntil = 0;

  return async signal => {
    if (tokenUntil <= Date.now()) {
      const response = await request(fetchImpl, 'Google OAuth', 'https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: connection.clientId,
          client_secret: connection.clientSecret,
          refresh_token: connection.refreshToken,
        }),
        signal,
      });
      const auth = await response.json();
      if (typeof auth.access_token !== 'string' || !auth.access_token) {
        throw new Error('Google OAuth returned no access token');
      }
      token = auth.access_token;
      tokenUntil = Date.now() + Math.max(0, (Number(auth.expires_in || 0) - 60) * 1000);
    }
    const headers = { authorization: `Bearer ${token}` };
    const documents = await driveFiles(fetchImpl, connection, headers, signal);
    if (store.checkpoint(id) === undefined) {
      store.baseline(id, 'initialized', documents.keys());
      log('baseline_ready', { connection: id });
      return;
    }

    for (const [fileId, file] of documents) {
      if (signal?.aborted) return;
      if (store.seen(id, fileId)) continue;
      const event = eventEnvelope(id, 'google-drive', fileId, 'document.added', {
        folderId: connection.folderId,
        parentFolderId: file.parentFolderId,
        name: file.name,
        url: file.webViewLink ?? `https://docs.google.com/document/d/${fileId}/edit`,
      }, undefined, file);
      if (store.matching(event).length) {
        try {
          const response = await request(fetchImpl, 'Google Drive export',
            `${DRIVE}/files/${fileId}/export?mimeType=text%2Fplain`, { headers, signal });
          const { text, truncated } = await readText(response, connection.maxTextBytes);
          event.text = text;
          event.data = { ...file, textTruncated: truncated };
        } catch (error) {
          if (error.delay) throw error;
          log('document_export_error', { connection: id, fileId, reason: error.message });
          continue;
        }
      }
      store.ingest(event);
    }
  };
}
