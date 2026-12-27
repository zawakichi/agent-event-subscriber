import { spawn } from 'node:child_process';

export function retryDelay(value, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  const duration = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(duration) ? Math.min(86_400_000, Math.max(0, duration)) : 0;
}

function retryAt(job, delay = 0) {
  const backoff = Math.min(300_000, 1000 * 2 ** (job.attempts - 1));
  return Date.now() + Math.max(backoff, delay);
}

function deliverySignal(timeoutMs, shutdown) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return shutdown ? AbortSignal.any([timeout, shutdown]) : timeout;
}

async function sendWebhook(target, job, fetchImpl, shutdown) {
  let response;
  try {
    response = await fetchImpl(target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': job.id,
        ...(target.authorization && { authorization: target.authorization }),
      },
      body: job.body,
      signal: deliverySignal(target.timeoutMs, shutdown),
      redirect: 'manual',
    });
  } catch {
    return { error: 'HTTP delivery failed or timed out', retryAt: retryAt(job) };
  }
  if (response.body) await response.body.cancel().catch(() => {});
  if (response.ok) return null;
  const retryable = [408, 425, 429].includes(response.status) || response.status >= 500;
  return {
    error: `Agent HTTP status ${response.status}`,
    ...(retryable && { retryAt: retryAt(job, retryDelay(response.headers.get('retry-after'))) }),
  };
}

function runCommand(target, job, shutdown) {
  return new Promise(resolve => {
    const child = spawn(target.command, target.args, {
      cwd: target.cwd,
      env: { ...target.processEnv, AGENT_EVENT_JOB_ID: job.id },
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      signal: deliverySignal(target.timeoutMs, shutdown),
      killSignal: 'SIGKILL',
    });
    let processError;
    let inputError;
    child.on('error', error => {
      processError = error.name === 'AbortError' ? 'Agent command timed out' :
        `Agent command error ${error.code ?? 'UNKNOWN'}`;
    });
    child.stdin.on('error', () => {
      inputError = 'Could not write the job to the agent command';
    });
    child.on('close', (code, signal) => {
      const error = processError ?? (code === 0 ? inputError : `Agent command exited with ${code ?? signal}`);
      resolve(error ? { error } : null);
    });
    child.stdin.end(job.body + '\n');
  });
}

export async function deliverOne(store, targets, log, fetchImpl = fetch, shutdown) {
  const job = store.claim();
  if (!job) return false;
  const target = targets.get(job.target);
  let failure;
  if (target?.kind !== job.kind) {
    failure = { error: 'Delivery target missing or changed kind' };
  } else {
    failure = target.kind === 'http' ? await sendWebhook(target, job, fetchImpl, shutdown) :
      await runCommand(target, job, shutdown);
  }
  if (failure) store.fail(job, failure.error, failure.retryAt);
  else store.complete(job.id);
  log(failure ? 'delivery_error' : 'delivered', {
    jobId: job.id,
    subscriptionId: job.subscription_id,
    attempt: job.attempts,
    ...(failure && { reason: failure.error }),
  });
  return true;
}
