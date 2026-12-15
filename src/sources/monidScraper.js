import { CONFIG } from '../config.js';

const MONID_RUN_URL = 'https://api.monid.ai/v1/run';
const CACHE_TTL_MS = 60 * 60 * 1000; // 60 min cache to preserve free 200/day & per-minute rate limit
const cache = new Map();

export function isMonidEnabled() {
  return Boolean(CONFIG.monidApiKey);
}

async function runMonid(endpoint, input) {
  if (!CONFIG.monidApiKey) {
    throw new Error('MONID_API_KEY не задан в .env');
  }

  const cacheKey = `${endpoint}::${JSON.stringify(input)}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
    return hit.data;
  }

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
    signal: AbortSignal.timeout(18_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Monid ${endpoint} HTTP ${res.status}: ${body.slice(0, 240)}`);
  }

  const json = await res.json();
  const output = json.output || json;
  cache.set(cacheKey, { ts: Date.now(), data: output });
  return output;
}

export function computeViralEngagementScore({ views = 0, likes = 0, comments = 0, shares = 0 }) {
  const v = Math.max(0, Number(views) || 0);
  const l = Math.max(0, Number(likes) || 0);
  const c = Math.max(0, Number(comments) || 0);
  const s = Math.max(0, Number(shares) || 0);

  // Real funny situations & skits drive comments & shares (people tag/send to friends!)
  const weighted = v + c * 260 + s * 30 + l * 10;
  if (v <= 0) return weighted;

  const er = (l + c * 12 + s * 5) / v;
  let mult = 1.0;
  if (er >= 0.08 && c >= 30) mult = 2.0;
  else if (er >= 0.04 && c >= 15) mult = 1.45;
  else if (v >= 100_000 && c < 15 && s < 40) mult = 0.25; // likely low-value clickbait/static meme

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
    const score = computeViralEngagementScore({ views, likes, comments, shares });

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

export async function fetchMonidInstagramReels(handleOrUrl, limit = 20) {
  const handle = String(handleOrUrl || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?instagram\.com\//i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '');
  const output = await runMonid('/free/instagram/reels', {
    handle,
    limit: Math.min(20, Math.max(5, limit)),
  });
  return normalizeAndSort(output.reels || output.videos || output.items || output, limit);
}
