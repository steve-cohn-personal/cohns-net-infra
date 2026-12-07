// The build's network calls: the API read (bounded retry) and a media timestamp lookup.
//
// Why this exists. Since #77 let Aurora Serverless scale to zero, the database pauses
// after 5 idle minutes. Prod takes 7-12 requests an hour, so the build's first call to
// the public API usually lands on a cold database. A resume measured ~10.5s, but it can
// outlast a single request: the task never answers, and the ALB returns 504 (which shows
// up as HTTPCode_ELB_5XX_Count, not Target_5XX). build.mjs refuses to publish an empty
// library, so without a retry a perfectly healthy prod deploy fails for no reason other
// than nobody having visited the site for five minutes. The first attempt doubles as the
// wake-up call, which is why the first backoff is short rather than long.
//
// Retried: 5xx, timeouts, connection errors, and a body that stops mid-JSON (a reset
// during a cold start looks exactly like that). Not retried: 4xx. That is the API saying
// the request is wrong -- a moved route or a changed contract -- and waiting never fixes
// it, it only burns minutes of a deploy before failing anyway.

const RETRY_DELAYS_MS = [2_000, 8_000, 20_000]; // 4 attempts; ~150s worst case
const TIMEOUT_MS = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(url, status) {
    super(`GET ${url} -> ${status}`);
    this.status = status;
  }
}

export function isRetryable(err) {
  return !(err instanceof HttpError) || err.status >= 500;
}

// HttpError carries the url in its message so the build's fatal line names it; the retry
// line already has the url, so describe the cause alone and don't print it twice.
function because(err) {
  return err instanceof HttpError ? `HTTP ${err.status}` : err.message;
}

// opts.fetchImpl/sleepImpl are seams for the unit tests, which must not sleep or
// touch the network. opts.delays sets the schedule; [] disables retrying entirely.
export async function getJson(url, opts = {}) {
  const {
    fetchImpl = fetch,
    sleepImpl = sleep,
    delays = RETRY_DELAYS_MS,
    timeoutMs = TIMEOUT_MS,
    log = console.warn,
  } = opts;

  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new HttpError(url, res.status);
      return await res.json();
    } catch (err) {
      const delay = delays[attempt - 1];
      if (delay === undefined || !isRetryable(err)) throw err;
      log(
        `warning: GET ${url} failed (${because(err)}) — retrying in ${delay / 1000}s` +
          ` (attempt ${attempt + 1} of ${delays.length + 1})`,
      );
      await sleepImpl(delay);
    }
  }
}

// When a file on the media CDN was written, as an ISO string, or null if that can't be
// learned. Used for a lesson video's uploadDate: the poster frame is written by the
// transcode minutes after the upload, so its Last-Modified is the upload's day without
// asking the API for a field it doesn't have. Best effort by design -- no retry, and any
// failure is null: a missing uploadDate costs the video rich result, not the page, so it
// must never fail a deploy.
export async function lastModified(url, opts = {}) {
  const { fetchImpl = fetch, timeoutMs = 10_000 } = opts;
  try {
    const res = await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const t = Date.parse(res.headers.get("last-modified") ?? "");
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  } catch {
    return null;
  }
}
