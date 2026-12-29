import { AsyncLocalStorage } from 'node:async_hooks';

const requestScope = new AsyncLocalStorage();
export const currentSignal = () => requestScope.getStore()?.signal;
export function runRequest(signal, fn, timeoutMs = 120_000) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  return requestScope.run({ signal: AbortSignal.any(signals) }, fn);
}
export function independentRequest(fn) { return requestScope.run({}, fn); }
export function throwIfAborted() { currentSignal()?.throwIfAborted(); }
export function waitFor(promise, signal = currentSignal()) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error('Request cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export async function boundedFetch(url, options = {}, timeoutMs = 20_000) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (currentSignal()) signals.push(currentSignal());
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();
  const result = await waitFor(fetch(url, { ...options, signal }), signal);
  // The combined signal also governs body consumption for native fetch.
  return result;
}

export async function readBounded(response, maxBytes = 5 * 1024 * 1024) {
  const len = Number(response.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Response exceeds byte limit');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0, finished = false;
  try {
    for (;;) {
      const {done,value} = await waitFor(reader.read());
      if (done) { finished = true; break; }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Response exceeds byte limit');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function boundedText(response, maxBytes = 8 * 1024 * 1024) {
  return (await readBounded(response, maxBytes)).toString('utf8');
}
