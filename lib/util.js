const SECRET_ASSIGNMENT = /((?:app[ _-]?secret|access[ _-]?token|refresh[ _-]?token|authorization|credential)\s*[:=]\s*)([^\s,;]+)/giu;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/giu;

export function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

export function bounded(value, max = 240) {
  const source = text(value);
  return source.length <= max ? source : source.slice(0, Math.max(0, max - 1)) + '…';
}

export function safeError(error, max = 240) {
  const raw = error && typeof error === 'object' && typeof error.safeMessage === 'string'
    ? error.safeMessage
    : error instanceof Error
      ? error.message
      : String(error || 'unknown error');
  return bounded(raw.replace(SECRET_ASSIGNMENT, '$1[redacted]').replace(BEARER, '$1[redacted]'), max);
}

export function messageTime(message) {
  const raw = message?.create_time ?? message?.createTime ?? message?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const milliseconds = Math.abs(raw) < 1e12 ? raw * 1000 : raw;
    return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.trunc(milliseconds) : 0;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      const milliseconds = Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric;
      return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.trunc(milliseconds) : 0;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

export function isoWithOffset(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new Error('invalid message timestamp');
  return new Date(milliseconds).toISOString().replace(/\.000Z$/, '+00:00').replace(/Z$/, '+00:00');
}

export function truncateUtf8(input, maxBytes) {
  const source = text(input);
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return { text: source, truncated: false };
  const marker = '…[truncated]';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let used = 0;
  let output = '';
  for (const character of source) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > budget) break;
    output += character;
    used += size;
  }
  return { text: output + marker, truncated: true };
}

export function abortableDelay(milliseconds, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, Math.max(0, milliseconds));
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function linkedSignal(...signals) {
  const present = signals.filter(Boolean);
  if (!present.length) return { signal: undefined, dispose() {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  for (const signal of present) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const signal of present) signal.removeEventListener('abort', abort);
    },
  };
}

export class BoundedSet {
  constructor(limit = 2000) {
    this.limit = limit;
    this.values = new Set();
  }

  add(value) {
    if (!value) return;
    this.values.delete(value);
    this.values.add(value);
    while (this.values.size > this.limit) this.values.delete(this.values.values().next().value);
  }

  has(value) {
    return this.values.has(value);
  }
}

export function assertNever(value) {
  throw new Error(`unexpected value: ${String(value)}`);
}
