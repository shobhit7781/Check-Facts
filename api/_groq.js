// Shared by the API routes. Files in api/ that start with "_" are not
// exposed as endpoints by Vercel.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const MODEL = 'openai/gpt-oss-120b';
export const SECOND_MODEL = 'openai/gpt-oss-20b';

export class ApiError extends Error {
  // fatal: retrying or moving to the next claim cannot help.
  constructor(status, message, { fatal = false, retryAfter, garbled = false, retry = true } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal;
    this.retryAfter = retryAfter;
    this.retry = retry; // false when every fallback has already been tried
    this.garbled = garbled; // the model's output was malformed; another try may work
  }
}

// Best-effort throttle. Memory is per instance and resets on cold start; use a
// shared store such as Upstash if you need a hard limit.
const hits = new Map();
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;

// Groq's free plan allows a fixed number of tokens a day, shared by every
// visitor. Finding claims costs 1 point and checking one costs 3, so a document
// takes up to 18 and this is about three documents each. Best effort, for the same reason as above.
const usedToday = new Map();
const MAX_PER_DAY = 54;

const visitor = (req) => req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';

function charge(ip, points) {
  const today = new Date().toISOString().slice(0, 10);
  if (usedToday.day !== today) {
    usedToday.clear();
    usedToday.day = today;
  }
  const used = usedToday.get(ip) || 0;
  if (used + points > MAX_PER_DAY) {
    throw new ApiError(429, "You've reached today's limit for checking documents. Come back tomorrow.", { fatal: true });
  }
  usedToday.set(ip, used + points);
}

function throttle(ip) {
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

// Wraps a route: same-site JSON POSTs only, throttled, errors returned as JSON.
export function route(points, handle) {
  return async (req, res) => {
    const ip = visitor(req);
    let charged = false;
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        throw new ApiError(405, 'Method not allowed.');
      }
      // Stops other websites from spending the allowance through their visitors.
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new ApiError(403, 'Not allowed from another site.');
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new ApiError(415, 'Send JSON.');
      throttle(ip);
      const body = readBody(req);
      charge(ip, points); // before the work, so parallel requests can't slip past
      charged = true;
      res.status(200).json(await handle(body));
    } catch (err) {
      if (!(err instanceof ApiError)) console.error(err);
      const known = err instanceof ApiError;
      // Nothing was spent on requests that were refused.
      if (charged && known && (err.fatal || [400, 413, 429].includes(err.status))) {
        usedToday.set(ip, Math.max(0, (usedToday.get(ip) || 0) - points));
      }
      res.status(known ? err.status : 500).json({
        error: known ? err.message : 'Something went wrong on the server.',
        fatal: known && err.fatal,
        retry: !known || err.retry,
        retryAfter: err.retryAfter,
      });
    }
  };
}

// Vercel parses the body when it is first read, and throws if it isn't JSON.
function readBody(req) {
  try {
    return req.body || {};
  } catch {
    throw new ApiError(400, 'The request was not valid JSON.');
  }
}

export function requireText(value, name, max) {
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, `"${name}" is required.`);
  if (value.length > max) throw new ApiError(413, `"${name}" is longer than ${max} characters.`);
  return value.trim();
}

export function optionalText(value, name, max) {
  return value ? requireText(value, name, max) : '';
}

// Each model has its own daily allowance, so when the first has run out, or
// returns something malformed, the second is asked instead.
const resting = new Map(); // model -> time to try it again
const REST = 30 * 60; // seconds; the daily allowance trickles back, so give it time to build up
export const isResting = (model) => resting.get(model) > Date.now();

export async function withFallback(ask) {
  let failure;
  let garbled;
  // The last try is warmer, since a repeat at the same setting tends to fail the same way.
  for (const [model, temperature] of [[MODEL, 0.1], [SECOND_MODEL, 0.1], [SECOND_MODEL, 0.7]]) {
    if (isResting(model)) continue;
    try {
      return await ask(model, temperature);
    } catch (err) {
      failure = err;
      if (err.garbled) garbled = err;
      if (err.retryAfter > 60) resting.set(model, Date.now() + err.retryAfter * 1000);
      else if (!err.garbled) throw err;
    }
  }
  // A malformed answer is worth reporting as just that, even if the second
  // model turned out to be exhausted.
  if (garbled) throw new ApiError(garbled.status, garbled.message, { retry: false });
  throw failure || new ApiError(429, 'The AI service is at its usage limit.', {
    retryAfter: Math.ceil((Math.min(...resting.values()) - Date.now()) / 1000),
  });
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

  console.error('Groq error', res.status, data?.error?.code, data?.error?.message?.replace(/org_\w+/g, 'org'));
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(503, "Groq rejected the server's API key.", { fatal: true });
  }
  if (res.status === 404 || data?.error?.code === 'model_decommissioned') {
    throw new ApiError(503, `The AI model (${body.model || MODEL}) is no longer available.`, { fatal: true });
  }
  if (res.status === 429) {
    const wait = Math.ceil(Number(res.headers.get('retry-after'))) || 20;
    const daily = /per day/.test(data?.error?.message);
    throw new ApiError(429, 'The AI service is at its usage limit.', { retryAfter: daily ? Math.max(wait, REST) : wait });
  }
  throw new ApiError(502, 'The AI service returned an error.', { garbled: ['output_parse_failed', 'tool_use_failed'].includes(data?.error?.code) });
}
