import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';

const execFileAsync = promisify(execFile);

function getCookieArgs(typeOrUrl) {
  const str = String(typeOrUrl || '').toLowerCase();
  if ((str.includes('youtube') || str.includes('youtu.be')) && fs.existsSync(CONFIG.youtubeCookiesPath)) {
    return ['--cookies', CONFIG.youtubeCookiesPath];
  }
  if (str.includes('instagram') && fs.existsSync(CONFIG.instagramCookiesPath)) {
    return ['--cookies', CONFIG.instagramCookiesPath];
  }
  if (str.includes('tiktok') && fs.existsSync(CONFIG.tiktokCookiesPath)) {
    return ['--cookies', CONFIG.tiktokCookiesPath];
  }
  if (CONFIG.ytdlpCookiesBrowser) {
    return ['--cookies-from-browser', CONFIG.ytdlpCookiesBrowser];
  }
  return [];
}

function getFfmpegLocationArgs() {
  if (CONFIG.ffmpegBin && fs.existsSync(CONFIG.ffmpegBin)) {
    return ['--ffmpeg-location', path.dirname(CONFIG.ffmpegBin)];
  }
  return [];
}

function parseJsonLines(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Lists recent video entries from an Instagram / TikTok / YouTube channel URL using yt-dlp.
 */
export async function fetchProfileEntries(url, type = 'generic', limit = 5) {
  const args = [
    '--flat-playlist',
    '--dump-json',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--socket-timeout', '15',
    '--retries', '1',
    '--extractor-retries', '1',
    '--playlist-end', String(limit),
    ...getCookieArgs(type || url),
    url,
  ];

  let stdout = '';
  try {
    const res = await execFileAsync(CONFIG.ytdlpBin, args, {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 45_000,
    });
    stdout = res.stdout;
  } catch (err) {
    const stderr = String(err.stderr || err.message || '').trim();
    throw new Error(`yt-dlp ошибка при чтении ${url}: ${stderr.slice(-500)}`);
  }

  const entries = [];
  for (const obj of parseJsonLines(stdout)) {
    const entryUrl = obj.webpage_url || obj.url;
    if (!entryUrl) continue;
    const dur = Number(obj.duration || 0);
    if (dur > 0 && (dur > CONFIG.maxVideoDurationSec || dur < CONFIG.minVideoDurationSec)) {
      continue;
    }
    const views = Number(obj.view_count || obj.like_count || 0);
    entries.push({
      externalId: String(obj.id || entryUrl),
      url: entryUrl.startsWith('http') ? entryUrl : `https://www.youtube.com/watch?v=${obj.id}`,
      caption: String(obj.title || obj.description || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      views,
    });
  }

  entries.sort((a, b) => b.views - a.views);
  return entries.slice(0, limit);
}

/**
 * Searches YouTube Shorts by keyword query and sorts by highest view_count first (viral-first!).
 */
export async function fetchYoutubeShortsSearch(query, limit = 10) {
  const searchCount = Math.min(35, Math.max(20, limit * 4));
  const searchTarget = `ytsearch${searchCount}:${query}`;

  const args = [
    '--flat-playlist',
    '--dump-json',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--socket-timeout', '15',
    '--retries', '1',
    ...getCookieArgs('youtube'),
    searchTarget,
  ];

  let stdout = '';
  try {
    const res = await execFileAsync(CONFIG.ytdlpBin, args, {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 45_000,
    });
    stdout = res.stdout;
  } catch (err) {
    // Retry search cookie-less if youtube.txt cookies expired/rotated
    try {
      const noCookieArgs = [
        '--flat-playlist',
        '--dump-json',
        '--no-warnings',
        '--js-runtimes', 'node',
        '--socket-timeout', '15',
        '--retries', '1',
        '--extractor-args', 'youtube:player_client=android_vr',
        searchTarget,
      ];
      const res2 = await execFileAsync(CONFIG.ytdlpBin, noCookieArgs, {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 45_000,
      });
      stdout = res2.stdout;
    } catch {
      const stderr = String(err.stderr || err.message || '').trim();
      throw new Error(`yt-dlp ошибка поиска YouTube "${query}": ${stderr.slice(-400)}`);
    }
  }

  const entries = [];
  for (const obj of parseJsonLines(stdout)) {
    const id = obj.id;
    const rawUrl = obj.webpage_url || obj.url || (id ? `https://www.youtube.com/watch?v=${id}` : '');
    if (!rawUrl || !id) continue;

    // Filter strictly to short clips suitable for Shorts/Reels/TikTok
    const dur = Number(obj.duration || 0);
    if (dur > 0 && (dur > CONFIG.maxVideoDurationSec || dur < CONFIG.minVideoDurationSec)) {
      continue;
    }

    const views = Number(obj.view_count || 0);
    entries.push({
      externalId: String(id),
      url: rawUrl.startsWith('http') ? rawUrl : `https://www.youtube.com/watch?v=${id}`,
      caption: String(obj.title || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      views,
    });
  }

  // Viral-first: sort by view_count descending!
  entries.sort((a, b) => b.views - a.views);
  return entries.slice(0, limit);
}

async function downloadTikTokViaTikwm(url, outMp4) {
  const apiRes = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!apiRes.ok) throw new Error(`tikwm HTTP ${apiRes.status}`);
  const json = await apiRes.json();
  const playUrl = json?.data?.hdplay || json?.data?.play;
  if (!playUrl || !String(playUrl).startsWith('http')) {
    throw new Error('tikwm не вернул ссылку на MP4');
  }
  const vidRes = await fetch(playUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!vidRes.ok) throw new Error(`tikwm video HTTP ${vidRes.status}`);
  const buf = Buffer.from(await vidRes.arrayBuffer());
  if (buf.length < 80_000) throw new Error('tikwm вернул пустой файл');
  fs.writeFileSync(outMp4, buf);
  return outMp4;
}

/**
 * Downloads a single video URL (Instagram Reel, TikTok, YouTube Shorts, etc.) as MP4 via yt-dlp
 * with automatic TikTok CDN fallback (tikwm) on datacenter IPs.
 */
export async function downloadWithYtdlp(url, filePrefix, type = 'generic') {
  const safeName = filePrefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outTemplate = path.join(PATHS.raw, `${safeName}.%(ext)s`);
  const expectedMp4 = path.join(PATHS.raw, `${safeName}.mp4`);

  let lastErr = null;
  const isYtUrl =
    String(type || '').toLowerCase().includes('youtube') ||
    /youtube\.com|youtu\.be/i.test(String(url || ''));
  const isTtUrl =
    String(type || '').toLowerCase().includes('tiktok') ||
    /tiktok\.com/i.test(String(url || ''));

  const attemptConfigs = [
    { fmt: 'bv*[ext=mp4][height<=1920]+ba[ext=m4a]/bv*[height<=1920]+ba/b[ext=mp4]/b', useCookies: true, extra: [] },
    { fmt: 'bv*+ba/b', useCookies: true, extra: [] },
  ];
  if (isYtUrl) {
    // 3-tier cookie-less fallback chain for YouTube (no manual cookie updates needed in most cases!)
    attemptConfigs.push(
      {
        fmt: 'best[height<=1080][ext=mp4]/best[height<=720][ext=mp4]/best',
        useCookies: false,
        extra: ['--extractor-args', 'youtube:player_client=android_vr'],
      },
      {
        fmt: 'best[height<=1080][ext=mp4]/best[height<=720][ext=mp4]/best',
        useCookies: false,
        extra: ['--extractor-args', 'youtube:player_client=tv_embedded'],
      },
      {
        fmt: 'best[height<=1080][ext=mp4]/best[height<=720][ext=mp4]/best',
        useCookies: false,
        extra: ['--extractor-args', 'youtube:player_client=ios'],
      }
    );
  }

  for (const cfg of attemptConfigs) {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--js-runtimes', 'node',
      '--socket-timeout', '15',
      '--retries', '2',
      '--format', cfg.fmt,
      '--merge-output-format', 'mp4',
      '--output', outTemplate,
      ...getFfmpegLocationArgs(),
      ...(cfg.useCookies ? getCookieArgs(type || url) : []),
      ...cfg.extra,
      url,
    ];

    try {
      await execFileAsync(CONFIG.ytdlpBin, args, {
        maxBuffer: 20 * 1024 * 1024,
        timeout: 120_000,
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const msg = String(err.stderr || err.message || '');
      // If cookies failed with bot-check, skip remaining cookie attempts and jump straight to cookie-less android_vr!
      if (cfg.useCookies && (msg.includes('Sign in to confirm') || msg.includes('not a bot'))) {
        continue;
      }
    }
  }

  if (lastErr && isTtUrl) {
    try {
      return await downloadTikTokViaTikwm(url, expectedMp4);
    } catch (fbErr) {
      console.warn(`[ytdlp] tikwm fallback не сработал для ${url}: ${fbErr.message}`);
    }
  }

  if (lastErr) {
    const stderr = String(lastErr.stderr || lastErr.message || '').trim();
    throw new Error(`yt-dlp не смог скачать ${url}: ${stderr.slice(-450)}`);
  }

  if (fs.existsSync(expectedMp4)) {
    return expectedMp4;
  }

  const found = fs.readdirSync(PATHS.raw).find((f) => f.startsWith(`${safeName}.`));
  if (!found) {
    throw new Error(`Файл после загрузки yt-dlp не найден (${safeName})`);
  }
  return path.join(PATHS.raw, found);
}
