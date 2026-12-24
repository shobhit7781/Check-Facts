// Shared by the API routes. Files in api/ that start with "_" are not
// exposed as endpoints by Vercel.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const MODEL = 'openai/gpt-oss-120b';

export class ApiError extends Error {
  // fatal: retrying or moving to the next claim cannot help.
  constructor(status, message, { fatal = false, retryAfter } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal;
    this.retryAfter = retryAfter;
  }
}

// Best-effort throttle. Memory is per instance and resets on cold start; use a
// shared store such as Upstash if you need a hard limit.
const hits = new Map();
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;

function throttle(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  for (const [key, e] of hits) if (now - e.start > WINDOW_MS) hits.delete(key);
  const entry = hits.get(ip) || { start: now, count: 0 };
  hits.set(ip, entry);
  entry.count += 1;
  if (entry.count > MAX_PER_WINDOW) {
    throw new ApiError(429, 'Too many requests.', {
      retryAfter: Math.ceil((entry.start + WINDOW_MS - now) / 1000),
    });
  }
}

// Wraps a route: POST only, throttled, errors returned as JSON.
export function route(handle) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        throw new ApiError(405, 'Method not allowed.');
      }
      throttle(req);
      res.status(200).json(await handle(req.body || {}));
    } catch (err) {
      if (!(err instanceof ApiError)) console.error(err);
      const known = err instanceof ApiError;
      res.status(known ? err.status : 500).json({
        error: known ? err.message : 'Something went wrong on the server.',
        fatal: known && err.fatal,
        retryAfter: err.retryAfter,
      });
    }
  };
}

export function requireText(value, name, max) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, `"${name}" is required.`);
  if (value.length > max) throw new ApiError(413, `"${name}" is longer than ${max} characters.`);
  return value.trim();
}

export function optionalText(value, name, max) {
  return value ? requireText(value, name, max) : '';
}

export async function askGroq(body, timeout = 52_000) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new ApiError(503, 'The server has no Groq API key set.', { fatal: true });

  let res, data;
  try {
    res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: MODEL, ...body }),
      signal: AbortSignal.timeout(timeout),
    });
    data = await res.json();
  } catch (err) {
    console.error('Groq request failed:', err);
    throw new ApiError(502, 'The AI service did not respond in time.');
  }

  if (res.ok) return data.choices?.[0]?.message || {};

  console.error('Groq error', res.status, data?.error);
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(503, "Groq rejected the server's API key.", { fatal: true });
  }
  if (res.status === 404 || data?.error?.code === 'model_decommissioned') {
    throw new ApiError(503, `The AI model (${body.model || MODEL}) is no longer available.`, { fatal: true });
  }
  if (res.status === 429) {
    throw new ApiError(429, 'The AI service is at its usage limit.', {
      retryAfter: Math.ceil(Number(res.headers.get('retry-after'))) || 20,
    });
  }
  throw new ApiError(502, 'The AI service returned an error.');
}
