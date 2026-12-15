import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { PATHS } from '../config.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function normalizeTelegramUsername(target) {
  return String(target || '')
    .trim()
    .replace(/^https?:\/\/(t\.me|telegram\.me)\/(s\/)?/i, '')
    .replace(/^@/, '')
    .replace(/\/.*$/, '')
    .trim();
}

export function parseCompactViews(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return 0;
  const m = s.match(/^([\d.,]+)([KMB])?$/);
  if (!m) return Number.parseInt(s.replace(/\D+/g, ''), 10) || 0;
  const num = Number.parseFloat(m[1].replace(',', '.')) || 0;
  const mult = m[2] === 'M' ? 1_000_000 : m[2] === 'K' ? 1_000 : m[2] === 'B' ? 1_000_000_000 : 1;
  return Math.round(num * mult);
}

/**
 * Fetches video posts from a public Telegram channel via https://t.me/s/<username>,
 * parses view counts, and returns the MOST POPULAR (highest views) posts first.
 */
export async function fetchTelegramChannelVideos(target, limit = 25) {
  const username = normalizeTelegramUsername(target);
  if (!username) {
    throw new Error(`Некорректное имя Telegram-канала: ${target}`);
  }

  const seenIds = new Set();
  const posts = [];
  let beforeId = null;
  const maxPages = 4;

  for (let page = 0; page < maxPages; page++) {
    const url = beforeId
      ? `https://t.me/s/${encodeURIComponent(username)}?before=${beforeId}`
      : `https://t.me/s/${encodeURIComponent(username)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8' },
    });

    if (!res.ok) {
      if (page === 0) {
        throw new Error(`Telegram web preview вернул HTTP ${res.status} для @${username}`);
      }
      break;
    }

    const html = await res.text();
    const $ = cheerio.load(html);
    let minMsgNum = Infinity;

    $('.tgme_widget_message_wrap').each((_, el) => {
      const $msg = $(el).find('.tgme_widget_message').first();
      const dataPost = $msg.attr('data-post');
      if (!dataPost) return;

      const msgNum = Number.parseInt(dataPost.split('/').pop() || '', 10);
      if (Number.isFinite(msgNum) && msgNum < minMsgNum) {
        minMsgNum = msgNum;
      }

      if (seenIds.has(dataPost)) return;
      const $video = $msg.find('video.tgme_widget_message_video').first();
      const videoSrc = $video.attr('src');
      if (!videoSrc) return;

      seenIds.add(dataPost);
      const viewsText = $msg.find('.tgme_widget_message_views').first().text().trim();
      const views = parseCompactViews(viewsText);

      const caption = $msg
        .find('.tgme_widget_message_text')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();

      posts.push({
        externalId: dataPost,
        postUrl: `https://t.me/${dataPost}`,
        videoUrl: videoSrc,
        caption: caption.slice(0, 400),
        views,
      });
    });

    if (!Number.isFinite(minMsgNum) || minMsgNum <= 1 || posts.length >= limit * 2) {
      break;
    }
    beforeId = minMsgNum;
  }

  // Sort by highest views first so viral posts always win!
  posts.sort((a, b) => b.views - a.views);
  return posts.slice(0, limit);
}

export async function downloadTelegramVideo(videoUrl, filePrefix) {
  const res = await fetch(videoUrl, {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`Не удалось скачать видео из Telegram: HTTP ${res.status}`);
  }
  const safeName = filePrefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outPath = path.join(PATHS.raw, `${safeName}.mp4`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length < 1024) {
    throw new Error('Скачанный файл слишком маленький (вероятно, видео недоступно в web preview)');
  }
  fs.writeFileSync(outPath, buffer);
  return outPath;
}
