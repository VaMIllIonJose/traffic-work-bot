import { CONFIG } from '../config.js';

const MONID_RUN_URL = 'https://api.monid.ai/v1/run';
const CACHE_TTL_MS = 60 * 60 * 1000; // 60 min cache to preserve free 200/day & per-minute rate limit
const cache = new Map();
const pending = new Map();

function keyFor(endpoint, input) {
  return `${endpoint}::${JSON.stringify(input)}`;
}

export function isMonidEnabled() {
  return Boolean(CONFIG.monidApiKey);
}

async function runMonid(endpoint, input) {
  if (!CONFIG.monidApiKey) {
    throw new Error('MONID_API_KEY не задан в .env');
  }

  const cacheKey = keyFor(endpoint, input);
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
    return hit.data;
  }

  // Multiple members can open the same donor at once. Charge just one request.
  if (pending.has(cacheKey)) return pending.get(cacheKey);
  const request = requestMonid(endpoint, input, cacheKey);
  pending.set(cacheKey, request);
  try {
    return await request;
  } finally {
    pending.delete(cacheKey);
  }
}

async function requestMonid(endpoint, input, cacheKey) {
  const res = await fetch(MONID_RUN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CONFIG.monidApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      provider: 'sft',
      endpoint,
      input,
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Monid ${endpoint} HTTP ${res.status}: ${body.slice(0, 240)}`);
  }

  const json = await res.json();
  const output = json.output || json;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.ts >= CACHE_TTL_MS) cache.delete(key);
  }
  cache.set(cacheKey, { ts: now, data: output });
  return output;
}

export function computeViralEngagementScore({
  views = 0,
  likes = 0,
  comments = 0,
  shares = 0,
  durationSeconds = 0,
}) {
  const v = Math.max(0, Number(views) || 0);
  const l = Math.max(0, Number(likes) || 0);
  const c = Math.max(0, Number(comments) || 0);
  const s = Math.max(0, Number(shares) || 0);
  const dur = Math.max(0, Number(durationSeconds) || 0);

  // Real funny situations & skits drive DM shares (Sends per Reach = #1 cold feed signal) & comments!
  const weighted = v + c * 260 + s * 140 + l * 10;
  if (v <= 0) return weighted;

  const er = (l + c * 12 + s * 10) / v;
  const shareRate = s / v;
  let mult = 1.0;
  if (er >= 0.08 && (c >= 30 || s >= 150)) mult = 2.0;
  else if (er >= 0.04 && (c >= 15 || s >= 60)) mult = 1.45;
  else if (v >= 100_000 && c < 15 && s < 40) mult = 0.25; // likely low-value clickbait/static meme

  // Extra boost for high DM Share-to-View velocity (Sends per Reach)
  if (shareRate >= 0.03 && s >= 25) mult *= 1.55;
  else if (shareRate >= 0.015 && s >= 15) mult *= 1.28;

  // Golden viral duration window (9-23s holds 65-85%+ completion & reloops on cold reels)
  if (dur >= 9 && dur <= 23) mult *= 1.35;
  else if (dur > 23 && dur <= 32) mult *= 1.05;
  else if (dur > 42) mult *= 0.65;

  return Math.round(weighted * mult);
}

function normalizeAndSort(rawList, limit) {
  const list = Array.isArray(rawList) ? rawList : [];
  const entries = [];
  for (const v of list) {
    const url = v.url || v.videoUrl || v.permalink;
    const id = String(v.id || url || '');
    if (!url || !id) continue;

    const dur = Number(v.durationSeconds || v.duration || 0);
    if (dur > 0 && (dur > CONFIG.maxVideoDurationSec || dur < CONFIG.minVideoDurationSec)) {
      continue;
    }

    const views = Number(v.views || v.playCount || v.likes || 0);
    const likes = Number(v.likes || v.diggCount || 0);
    const comments = Number(v.comments || v.commentCount || 0);
    const shares = Number(v.shares || v.shareCount || 0);
    const score = computeViralEngagementScore({ views, likes, comments, shares, durationSeconds: dur });

    entries.push({
      externalId: id,
      url,
      caption: String(v.text || v.caption || v.title || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      views,
      likes,
      comments,
      shares,
      score,
      durationSeconds: dur,
    });
  }

  entries.sort((a, b) => b.score - a.score);
  return entries.slice(0, limit);
}

export async function fetchMonidTikTokSearch(query, limit = 15) {
  const output = await runMonid('/free/tiktok/search', {
    query: String(query || '').trim(),
    limit: Math.min(20, Math.max(5, limit)),
  });
  return normalizeAndSort(output.videos || output.items || output, limit);
}

export async function fetchMonidTikTokProfile(handleOrUrl, limit = 15) {
  const handle = String(handleOrUrl || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '');
  const output = await runMonid('/free/tiktok/videos', {
    handle,
    limit: Math.min(20, Math.max(5, limit)),
  });
  return normalizeAndSort(output.videos || output.items || output, limit);
}

export async function fetchMonidInstagramReels(handleOrUrl, limit = 12, {
  accept = () => true, shouldStop, onPageError, maxNewPages = CONFIG.instagramPagesPerScan,
  minFresh = limit, scan,
} = {}) {
  const handle = String(handleOrUrl || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '');
  if (!handle || limit <= 0) return [];
  const endpoint = '/free/instagram/reels';
  const cursors = new Set();
  const ids = new Set();
  const urls = new Set();
  const entries = [];
  let cursor;
  let fetched = 0;
  let hasMore = false;
  // Each page costs quota. Cached pages are free to revisit on subsequent scans.
  do {
    if (shouldStop?.()) break;
    const input = { handle, limit: 12, ...(cursor ? { cursor } : {}) };
    const key = keyFor(endpoint, input);
    const hit = cache.get(key);
    if (!hit || Date.now() - hit.ts >= CACHE_TTL_MS) {
      if (fetched >= maxNewPages) break;
      fetched++;
    }
    let output;
    try {
      output = await runMonid(endpoint, input);
    } catch (err) {
      if (!entries.length) throw err;
      onPageError?.(err);
      break;
    }
    const page = output.reels || output.videos || output.items || output;
    for (const item of normalizeAndSort(page, 12)) {
      if (ids.has(item.externalId) || urls.has(item.url)) continue;
      ids.add(item.externalId);
      urls.add(item.url);
      if (accept(item)) entries.push(item);
    }
    cursor = output.nextCursor;
    hasMore = typeof cursor === 'string' && Boolean(cursor) && !cursors.has(cursor);
    if (!hasMore) break;
    cursors.add(cursor);
  } while (entries.length < Math.min(minFresh, limit));
  if (scan) {
    scan.remaining = maxNewPages - fetched;
    scan.more = hasMore || entries.length > limit;
  }
  return entries.sort((a, b) => b.score - a.score).slice(0, limit);
}
