import fs from 'node:fs';
import path from 'node:path';
import { getSetting, setSetting } from '../db.js';

const UPLOAD_POST_URL = 'https://api.upload-post.com/api/upload';

function userAutopostKey(chatId) {
  return `autopost_cfg_${String(chatId || '').trim()}`;
}

export function getUserAutopostConfig(chatId) {
  const id = String(chatId || '').trim();
  const raw = getSetting(userAutopostKey(id), '');
  let parsed = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }
  return {
    apiKey: String(parsed.apiKey || '').trim(),
    profile: String(parsed.profile || '').trim(),
    platforms: Array.isArray(parsed.platforms) && parsed.platforms.length ? parsed.platforms : ['youtube'],
    igCaptionMode: parsed.igCaptionMode === 'ru' ? 'ru' : 'jp', // 'jp' (whitewash) | 'ru' (Reels RU)
    enabled: Boolean(parsed.enabled),
    scheduleHours: Array.isArray(parsed.scheduleHours) ? parsed.scheduleHours : [12, 16, 20],
    category: parsed.category || 'memes',
    template: parsed.template || 'triple_circle',
    offerMode: parsed.offerMode || 'playerok_standard',
    lastRunHourKey: String(parsed.lastRunHourKey || ''),
  };
}

export function updateUserAutopostConfig(chatId, patch = {}) {
  const cur = getUserAutopostConfig(chatId);
  const next = { ...cur, ...patch };
  setSetting(userAutopostKey(chatId), JSON.stringify(next));
  return next;
}

export function isUserAutopostReady(chatId) {
  const cfg = getUserAutopostConfig(chatId);
  const key = cfg.apiKey || String(process.env.UPLOAD_POST_API_KEY || '').trim();
  return Boolean(key && cfg.profile && cfg.platforms.length > 0);
}

/**
 * Uploads a rendered MP4 video to YouTube / Instagram / TikTok via Upload-Post REST API.
 * Uses each user's private Upload-Post API key (or ENV fallback for admin) and profile name.
 */
export async function publishVideoViaUploadPost({
  chatId,
  videoPath,
  title = '',
  instagramTitle = '',
  youtubeTitle = '',
  tiktokTitle = '',
  platforms = null,
  scheduledDateIso = null,
}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('Файл видео не найден на диске');
  }
  const cfg = getUserAutopostConfig(chatId);
  const apiKey = cfg.apiKey || String(process.env.UPLOAD_POST_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Не указан Upload-Post API Key. Настрой его в меню «🤖 Автопостинг».');
  }
  if (!cfg.profile) {
    throw new Error('Не указано имя профиля Upload-Post. Настрой его в меню «🤖 Автопостинг».');
  }

  const targetPlatforms =
    Array.isArray(platforms) && platforms.length ? platforms : cfg.platforms;
  if (!targetPlatforms.length) {
    throw new Error('Не выбраны площадки для публикации (YouTube / Instagram).');
  }

  const fileBuf = fs.readFileSync(videoPath);
  const fileBlob = new Blob([fileBuf], { type: 'video/mp4' });
  const form = new FormData();
  form.append('video', fileBlob, path.basename(videoPath));
  form.append('user', cfg.profile);

  // Pick platform-appropriate default global title (never leak #shorts into Instagram!)
  const onlyInstagram = targetPlatforms.length === 1 && targetPlatforms[0] === 'instagram';
  const onlyTiktok = targetPlatforms.length === 1 && targetPlatforms[0] === 'tiktok';
  const globalTitle = onlyInstagram
    ? (instagramTitle || title || '今日の小さな幸せを大切に。✨')
    : onlyTiktok
      ? (tiktokTitle || title || 'Досмотри до конца 😂 #приколы #мемы #реки')
      : (youtubeTitle || title || 'Досмотри до конца 😂 #shorts #приколы');

  form.append('title', String(globalTitle).slice(0, 220));
  if (instagramTitle) form.append('instagram_title', String(instagramTitle).slice(0, 220));
  if (youtubeTitle) form.append('youtube_title', String(youtubeTitle).slice(0, 100));
  if (tiktokTitle) form.append('tiktok_title', String(tiktokTitle).slice(0, 150));

  for (const p of targetPlatforms) {
    form.append('platform[]', String(p).toLowerCase());
  }
  if (scheduledDateIso) {
    form.append('scheduled_date', scheduledDateIso);
  }

  const res = await fetch(UPLOAD_POST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Apikey ${apiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });

  const text = await res.text().catch(() => '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json response
  }

  if (!res.ok) {
    throw new Error(
      `Upload-Post HTTP ${res.status}: ${json?.message || json?.error || text.slice(0, 220)}`
    );
  }

  return {
    ok: true,
    platforms: targetPlatforms,
    profile: cfg.profile,
    response: json || text,
  };
}
