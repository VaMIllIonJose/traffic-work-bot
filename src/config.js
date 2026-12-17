import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(ROOT_DIR, '.env') });

export const PATHS = {
  root: ROOT_DIR,
  config: path.join(ROOT_DIR, 'config'),
  templatesFile: path.join(ROOT_DIR, 'config', 'templates.json'),
  sourcesFile: path.join(ROOT_DIR, 'config', 'sources.json'),
  assets: path.join(ROOT_DIR, 'assets'),
  backgrounds: path.join(ROOT_DIR, 'assets', 'backgrounds'),
  banners: path.join(ROOT_DIR, 'assets', 'banners'),
  bin: path.join(ROOT_DIR, 'bin'),
  data: path.join(ROOT_DIR, 'data'),
  dbFile: path.join(ROOT_DIR, 'data', 'db.sqlite'),
  raw: path.join(ROOT_DIR, 'data', 'raw'),
  rendered: path.join(ROOT_DIR, 'data', 'rendered'),
  approved: path.join(ROOT_DIR, 'data', 'approved'),
  cookies: path.join(ROOT_DIR, 'data', 'cookies'),
};

export function ensureDirectories() {
  for (const dir of [
    PATHS.config,
    PATHS.assets,
    PATHS.backgrounds,
    PATHS.banners,
    PATHS.bin,
    PATHS.data,
    PATHS.raw,
    PATHS.rendered,
    PATHS.approved,
    PATHS.cookies,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function resolveYtdlpBin() {
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
    return process.env.YTDLP_PATH;
  }
  const localName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const localPath = path.join(PATHS.bin, localName);
  if (fs.existsSync(localPath)) {
    return localPath;
  }
  return localName;
}

export const CONFIG = {
  telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  adminChatId: (process.env.ADMIN_CHAT_ID || '').trim(),
  collectCron: (process.env.COLLECT_CRON || '').trim(),
  maxItemsPerSource: Math.max(1, Number.parseInt(process.env.MAX_ITEMS_PER_SOURCE || '3', 10) || 3),
  maxVideoDurationSec: Math.max(5, Number.parseInt(process.env.MAX_VIDEO_DURATION_SEC || '65', 10) || 65),
  minVideoDurationSec: Math.max(1, Number.parseInt(process.env.MIN_VIDEO_DURATION_SEC || '3', 10) || 3),
  ffmpegPreset: (process.env.FFMPEG_PRESET || 'veryfast').trim(),
  ffmpegCrf: Math.min(35, Math.max(14, Number.parseInt(process.env.FFMPEG_CRF || '22', 10) || 22)),
  enableUniquify: String(process.env.ENABLE_UNIQUIFY ?? 'true').toLowerCase() !== 'false',
  enableAutoWatermarkBlur:
    String(process.env.ENABLE_AUTO_WATERMARK_BLUR ?? 'true').toLowerCase() !== 'false',
  instagramCookiesPath: path.resolve(ROOT_DIR, process.env.INSTAGRAM_COOKIES_PATH || 'data/cookies/instagram.txt'),
  tiktokCookiesPath: path.resolve(ROOT_DIR, process.env.TIKTOK_COOKIES_PATH || 'data/cookies/tiktok.txt'),
  youtubeCookiesPath: path.resolve(ROOT_DIR, process.env.YOUTUBE_COOKIES_PATH || 'data/cookies/youtube.txt'),
  ytdlpCookiesBrowser: (process.env.YTDLP_COOKIES_BROWSER || '').trim(),
  monidApiKey: (process.env.MONID_API_KEY || '').trim(),
  // Max uncached requests per Instagram donor per scan. Each page has up to 12 reels.
  instagramPagesPerScan: Math.min(10, Math.max(1, Number.parseInt(process.env.IG_PAGES_PER_SCAN, 10) || 3)),
  ffmpegBin: (process.env.FFMPEG_PATH || '').trim() || (process.platform === 'linux' && fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : ffmpegStatic) || 'ffmpeg',
  ffprobeBin: (process.env.FFPROBE_PATH || '').trim() || (process.platform === 'linux' && fs.existsSync('/usr/bin/ffprobe') ? '/usr/bin/ffprobe' : ffprobeStatic?.path) || 'ffprobe',
  get ytdlpBin() {
    return resolveYtdlpBin();
  },
};

ensureDirectories();
