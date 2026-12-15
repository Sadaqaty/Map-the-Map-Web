// /api/metrics — compact, geocoded-only pin feed for the map.
//
// Why the request looks like this (the old one read the whole table with OFFSET):
//
// * Keyset windows on the primary key `id`, never OFFSET. A deep OFFSET makes
//   Postgres read and discard every preceding row; that is what the query log was
//   flagging and what made this endpoint time out.
// * A real filter. The map only ever draws geocoded pins, so we ask PostgREST for
//   exactly that subset instead of pulling every lead and dropping rows here.
// * Supabase caps `limit` at the project's "Max rows" setting — on this project it is
//   1000 — so a page can never be bigger than that. We PROBE for the cap rather than
//   assuming it, then fan out over disjoint `id` windows of exactly that width. Over
//   integer primary keys a window of width N contains at most N rows, so `limit = N`
//   can never silently truncate one. Raising "Max rows" in the dashboard therefore
//   makes this handler use fewer, larger windows with no code change.
// * Windows are read through a small pool. Measured against this project: concurrency
//   above ~8 returns errors and is not faster.
//
// No indexes are added. The range + ORDER BY is served by the existing primary key,
// and the latitude/longitude filter only ever evaluates the ~1000 rows already in a
// window, so it never decides the plan. If this endpoint is still slow, run
// `EXPLAIN (ANALYZE, BUFFERS)` before creating anything.

import { gunzipSync } from 'node:zlib';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

// Asking for more rows than the project allows is harmless (the server clamps it), and
// it doubles as the probe: however many rows come back IS the cap.
const LIMIT_PROBE = 100000;

// See header: 8 is the point where extra connections start erroring instead of helping.
const CONCURRENCY = 8;
const ATTEMPTS = 3;

// The map renders geocoded pins only, so request exactly that subset.
const GEO_FILTER =
  'latitude=not.is.null&latitude=neq.0&longitude=not.is.null&longitude=neq.0';

// If `id` is so sparse that width-`cap` windows would need more requests than this,
// fall back to plain sequential keyset pagination instead of hammering the API.
const MAX_WINDOWS = 1200;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // Pure environment variables — strictly no hardcoded credentials.
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({
      error:
        'Missing environment variables. Please set SUPABASE_URL and SUPABASE_KEY in Vercel project environment settings.',
    });
  }

  const wantMeta = new URL(req.url, 'http://localhost').searchParams.get('meta') === '1';

  try {
    if (wantMeta) {
      // One cheap row: the client polls this to learn whether a full read is warranted.
      const meta = await loadMeta();
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      return res.status(200).json(meta);
    }

    const payload = await loadPins();

    // The full read is expensive (~200 round trips), so cache it hard. The browser
    // revalidates on every request (max-age=0) while the edge may serve a copy for a
    // minute and refresh behind the scenes — a stale-but-instant map beats a 20s one.
    res.setHeader(
      'Cache-Control',
      'public, max-age=0, s-maxage=60, stale-while-revalidate=600'
    );
    return res.status(200).json(payload);
  } catch (err) {
    console.error('[metrics] failed:', err);
    return res.status(502).json({ error: 'Failed to read leads: ' + (err && err.message) });
  }
}

/* -------------------------------------------------------------------------- */
/* Supabase access                                                            */
/* -------------------------------------------------------------------------- */

async function sb(path, { method = 'GET', prefer } = {}) {
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
  };
  if (prefer) headers.Prefer = prefer;

  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { method, headers });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = decodeBody(buf);

  if (!res.ok) {
    const err = new Error(`Supabase ${res.status} on ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return { text, contentRange: res.headers.get('content-range') };
}

// undici normally decodes gzip for us; this covers runtimes that hand back the raw
// bytes so we never try to JSON.parse compressed data.
function decodeBody(buf) {
  if (buf.length > 1 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return gunzipSync(buf).toString('utf8');
  }
  return buf.toString('utf8');
}

function rows(result) {
  if (!result.text) return [];
  const value = JSON.parse(result.text);
  if (!Array.isArray(value)) throw new Error('Unexpected Supabase response shape');
  return value;
}

/** `Content-Range: 0-999/208962` -> 208962 (null when the server could not say). */
function countFrom(contentRange) {
  if (!contentRange) return null;
  const match = /\/(\d+|\*)\s*$/.exec(contentRange);
  if (!match || match[1] === '*') return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn) {
  let last;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i < ATTEMPTS - 1) await sleep(200 * (i + 1));
    }
  }
  throw last;
}

/** Run `fn` over `items` with at most `limit` in flight, preserving input order. */
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

/* -------------------------------------------------------------------------- */
/* Reads                                                                       */
/* -------------------------------------------------------------------------- */

async function loadMeta() {
  const result = await withRetry(() => sb('leads?select=id&order=id.desc&limit=1'));
  const top = rows(result);
  return { maxId: top.length ? top[0].id : null };
}

/**
 * Total lead count.
 *
 * `count=exact` needs a full pass over a very wide table and reliably blows the
 * statement timeout here, so we take Postgres' planner estimate instead: it is a single
 * cheap lookup, it is stable between ANALYZE runs, and it is within a fraction of a
 * percent. `geocoded` below is exact — it is counted from rows we actually read.
 */
async function loadTotal() {
  try {
    const result = await withRetry(() => sb('leads?select=id', { prefer: 'count=planned' }));
    return countFrom(result.contentRange);
  } catch (err) {
    console.warn('[metrics] total unavailable:', err.message);
    return null;
  }
}

function windowQuery(win, cap, isFirst) {
  const lower = isFirst ? '' : `&id=gte.${win.lo}`;
  return (
    `leads?select=main_category,latitude,longitude&${GEO_FILTER}` +
    `&order=id.asc${lower}&id=lt.${win.hi}&limit=${cap}`
  );
}

/**
 * Disjoint `id` windows of width `cap`, covering [minId, maxId].
 *
 * Width == cap is what makes this safe: the ids in a window are distinct integers in a
 * range of `cap` values, so at most `cap` rows can match and `limit=cap` returns all of
 * them. No window can be truncated, so no row can be missed.
 */
function buildWindows(minId, maxId, cap) {
  const out = [];
  for (let lo = minId; lo <= maxId; lo += cap) {
    out.push({ lo, hi: Math.min(lo + cap, maxId + 1) });
  }
  return out;
}

/** The plain keyset loop — used only when the id space is too sparse for windows. */
async function fetchSequential(cap) {
  const collected = [];
  // First page deliberately has no lower bound; every later page resumes from the
  // last id it received.
  let lastSeenId = null;
  for (;;) {
    const lower = lastSeenId === null ? '' : `&id=gt.${lastSeenId}`;
    const result = await withRetry(() =>
      sb(
        // `id` must be selected: the next page's keyset resumes from the last id
        // this page returned.
        `leads?select=id,main_category,latitude,longitude&${GEO_FILTER}` +
          `&order=id.asc${lower}&limit=${cap}`
      )
    );
    const page = rows(result);
    collected.push(...page);
    if (page.length < cap) break;
    lastSeenId = page[page.length - 1].id;
  }
  return collected;
}

async function loadPins() {
  // Probe + bounds first: the probe yields the smallest geocoded id and the server's
  // real row cap in one round trip; the second call says where the windows stop.
  const [probeResult, topResult] = await Promise.all([
    withRetry(() => sb(`leads?select=id&${GEO_FILTER}&order=id.asc&limit=${LIMIT_PROBE}`)),
    withRetry(() => sb('leads?select=id&order=id.desc&limit=1')),
  ]);

  const probeIds = rows(probeResult);
  const topRows = rows(topResult);

  const minId = probeIds.length ? probeIds[0].id : null;
  const maxId = topRows.length ? topRows[0].id : null;
  const cap = Math.max(probeIds.length, 1);

  // Counting is independent of the row read, so overlap it with the fan-out.
  const totalPromise = loadTotal();

  let pageRows = [];
  if (minId !== null && maxId !== null && maxId >= minId) {
    const windows = buildWindows(minId, maxId, cap);
    if (windows.length > MAX_WINDOWS) {
      pageRows = await fetchSequential(cap);
    } else {
      const pages = await mapPool(windows, CONCURRENCY, (win, i) =>
        withRetry(() => sb(windowQuery(win, cap, i === 0)).then(rows))
      );
      for (const page of pages) pageRows.push(...page);
    }
  }

  const total = await totalPromise;

  // Compact: unique categories become indices so each pin is [lat, lng, catId].
  const categoryIds = new Map();
  const categories = [];
  const pins = [];
  let geocoded = 0;

  for (const lead of pageRows) {
    const lat = Number.parseFloat(lead.latitude);
    const lng = Number.parseFloat(lead.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat === 0 || lng === 0) continue;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;

    geocoded++;
    const name = lead.main_category || 'Commercial Entity';
    let catId = categoryIds.get(name);
    if (catId === undefined) {
      catId = categories.length;
      categoryIds.set(name, catId);
      categories.push(name);
    }
    pins.push([Math.round(lat * 1e4) / 1e4, Math.round(lng * 1e4) / 1e4, catId]);
  }

  return {
    total,
    geocoded,
    categories,
    pins,
    // Lets the client seed change detection without a second round trip.
    maxId,
  };
}
