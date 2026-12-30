import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { CONFIG, PATHS } from '../config.js';
import { getSetting, setSetting } from '../db.js';
import { probeVideo } from './probe.js';
import { detectIgOutroCutSec } from './watermarkDetector.js';
import { getUserStyleSummary } from '../userStyles.js';
import { isSeasonalPlayerokStandard } from '../offers/bannerLayout.js';
import { getPinnedPlayerokStandard, PLAYEROK_DIRS } from '../offers/playerok.js';

const execFileAsync = promisify(execFile);

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

function findBrowserBin() {
  for (const p of EDGE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const DEFAULT_AVATAR_PATH = path.join(PATHS.assets, 'branding', 'kinorisk_avatar.jpg');
const MOVIE_BRAND_SETTING_KEY = 'movie_brand_cfg';
const MOVIE_TMP_DIR = path.join(PATHS.data, 'tmp');

export function computeAutoGoal(current, explicitGoal = null) {
  const cur = Math.max(0, Number.parseInt(String(current || 0), 10) || 0);
  if (explicitGoal && Number.isFinite(explicitGoal) && explicitGoal > cur) {
    return Math.round(explicitGoal);
  }
  if (cur < 100) return 100;
  return Math.floor(cur / 100) * 100 + 100;
}

function resolveMovieBrandKey(chatId = '') {
  const id = String(chatId || '').trim();
  // Admin & main upload account share the primary KINO RISK profile; every other team member gets their own isolated config!
  if (!id || id === String(CONFIG.adminChatId || '') || id === '8349464872') {
    return MOVIE_BRAND_SETTING_KEY;
  }
  return `${MOVIE_BRAND_SETTING_KEY}_${id}`;
}

export function getMovieBrandConfig(chatId = '') {
  const key = resolveMovieBrandKey(chatId);
  const raw = getSetting(key, null);
  let parsed = {};
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    parsed = {};
  }
  const subsCurrent = Math.max(0, Number.parseInt(String(parsed.subsCurrent ?? 0), 10) || 0);
  const subsGoal = computeAutoGoal(subsCurrent, parsed.subsGoal ? Number(parsed.subsGoal) : null);
  return {
    channelName: parsed.channelName || 'KINO RISK',
    avatarPath: parsed.avatarPath && fs.existsSync(parsed.avatarPath) ? parsed.avatarPath : DEFAULT_AVATAR_PATH,
    progressEnabled: Boolean(parsed.progressEnabled),
    subsCurrent,
    subsGoal,
    coverEnabled: Boolean(parsed.coverEnabled),
    customCoverPath: parsed.customCoverPath && fs.existsSync(parsed.customCoverPath) ? parsed.customCoverPath : '',
    bgStyle: parsed.bgStyle || 'ambilight',
    uniqPreset: parsed.uniqPreset || 'standard',
  };
}

export function updateMovieBrandConfig(patch = {}, chatId = '') {
  const key = resolveMovieBrandKey(chatId);
  const cur = getMovieBrandConfig(chatId);
  const next = { ...cur, ...patch };
  if (patch.subsCurrent !== undefined && patch.subsGoal === undefined) {
    next.subsGoal = computeAutoGoal(next.subsCurrent);
  }
  setSetting(key, JSON.stringify(next));
  return next;
}

export function parseSubscribersInput(text) {
  const clean = String(text || '').trim();
  const m = clean.match(/(\d+)\s*(?:\/\s*(\d*))?/);
  if (!m) return null;
  const current = Math.max(0, Number.parseInt(m[1], 10) || 0);
  const explicitGoal = m[2] ? Number.parseInt(m[2], 10) : null;
  const goal = computeAutoGoal(current, explicitGoal && explicitGoal > current ? explicitGoal : null);
  return { current, goal };
}

function makeEven(n) {
  const r = Math.max(2, Math.round(n));
  return r % 2 === 0 ? r : r - 1;
}

function escapeHtmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sampleRgbFrame(videoPath, tsSec, w, h) {
  try {
    const { stdout } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-ss', tsSec.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', `scale=${w}:${h},format=rgb24`,
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }
    );
    return stdout && stdout.length >= w * h * 3 ? stdout : null;
  } catch {
    return null;
  }
}

const chromaCache = new Map();

async function detectBannerChromaColor(videoPath) {
  if (chromaCache.has(videoPath)) return chromaCache.get(videoPath);
  try {
    const { stdout } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-ss', '1.0',
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', 'crop=1:1:10:10,format=rgb24',
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 1024 * 1024, timeout: 8_000 }
    );
    if (stdout && stdout.length >= 3) {
      const r = stdout[0].toString(16).padStart(2, '0');
      const g = stdout[1].toString(16).padStart(2, '0');
      const b = stdout[2].toString(16).padStart(2, '0');
      const hex = `0x${(r + g + b).toUpperCase()}`;
      chromaCache.set(videoPath, hex);
      return hex;
    }
  } catch {
    // fallback
  }
  return '0x00FF00';
}

/**
 * Lists all banners suitable for movie overlay (non-intrusive top/bottom banners, NEVER midrolls).
 */
export function listAvailableMovieBanners(chatId = '') {
  const result = [];
  if (chatId) {
    try {
      const style = getUserStyleSummary(String(chatId));
      const userBanners = Array.isArray(style?.banners) ? [...style.banners].reverse() : [];
      for (const bp of userBanners) {
        if (bp && fs.existsSync(bp)) result.push(bp);
      }
      if (style?.bannerPath && fs.existsSync(style.bannerPath)) {
        result.push(style.bannerPath);
      }
    } catch {
      // ignore
    }
  }

  const stdDir = PLAYEROK_DIRS.standard;
  const pinned = getPinnedPlayerokStandard();
  if (fs.existsSync(stdDir)) {
    for (const f of fs.readdirSync(stdDir).sort()) {
      if (pinned && isSeasonalPlayerokStandard(f)) continue;
      const ext = path.extname(f).toLowerCase();
      if (['.mp4', '.mov', '.webm', '.png'].includes(ext)) {
        result.push(path.join(stdDir, f));
      }
    }
  }

  const bnrDir = path.join(PATHS.assets, 'banners');
  if (fs.existsSync(bnrDir)) {
    for (const f of fs.readdirSync(bnrDir).sort()) {
      const ext = path.extname(f).toLowerCase();
      if (['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm'].includes(ext)) {
        if (!f.startsWith('demo-')) {
          result.unshift(path.join(bnrDir, f));
        } else {
          result.push(path.join(bnrDir, f));
        }
      }
    }
  }

  return [...new Set(pinned ? [pinned, ...result] : result)];
}

/**
 * Analyzes top & bottom empty zones (black, white, or static gradient bars) of an uploaded video.
 */
export async function analyzeMovieLayout(videoPath, meta = null, caption = '', fileName = '') {
  const m = meta || (await probeVideo(videoPath));
  const dur = Math.max(1.5, Number(m.duration || 10));
  const w = 144;
  const h = Math.max(96, Math.min(288, Math.round((m.height * w) / m.width)));

  const safeEnd = dur > 7 ? Math.max(1.5, dur - 3.0) : dur * 0.85;
  const tsList = [0.15, 0.38, 0.62, 0.82].map((p) => Math.min(dur - 0.15, 0.4 + (safeEnd - 0.4) * p));
  const sampled = await Promise.all(tsList.map((ts) => sampleRgbFrame(videoPath, ts, w, h)));
  const frames = sampled.filter(Boolean);

  const isHorizontal = m.width > m.height * 1.05;
  if (isHorizontal) {
    const outW = 1080;
    const outH = 1920;
    const scaledMovieH = Math.round((m.height * outW) / m.width);
    const barRatio = Math.max(0, (outH - scaledMovieH) / 2 / outH);
    return {
      isMovie: true,
      detectReason: 'горизонтальный кино-фрагмент (16:9)',
      isHorizontal: true,
      topEmptyRatio: barRatio,
      bottomEmptyRatio: barRatio,
      topLuma: 0,
      bottomLuma: 0,
    };
  }

  let topEmptyRows = 0;
  let botEmptyRows = 0;
  let topLuma = 128;
  let bottomLuma = 128;

  if (frames.length >= 2) {
    const isRowEmpty = (y) => {
      let lumaSum = 0;
      let stdSum = 0;
      let diffSum = 0;

      for (let f = 0; f < frames.length; f++) {
        const buf = frames[f];
        const prev = f > 0 ? frames[f - 1] : null;
        let rowMean = 0;
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 3;
          const lum = (buf[k] + buf[k + 1] + buf[k + 2]) / 3;
          rowMean += lum;
          if (prev) {
            const pl = (prev[k] + prev[k + 1] + prev[k + 2]) / 3;
            diffSum += Math.abs(lum - pl);
          }
        }
        rowMean /= w;
        lumaSum += rowMean;

        let varSum = 0;
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 3;
          const lum = (buf[k] + buf[k + 1] + buf[k + 2]) / 3;
          const d = lum - rowMean;
          varSum += d * d;
        }
        stdSum += Math.sqrt(varSum / w);
      }

      const avgLuma = lumaSum / frames.length;
      const avgStd = stdSum / frames.length;
      const avgDiff = diffSum / Math.max(1, (frames.length - 1) * w);

      return (
        (avgLuma < 28 && avgStd < 18) ||
        (avgLuma > 180 && avgStd < 22) ||
        avgStd < 10.5 ||
        (avgDiff < 1.8 && avgStd < 19)
      );
    };

    while (topEmptyRows < h * 0.38 && isRowEmpty(topEmptyRows)) topEmptyRows++;
    while (botEmptyRows < h * 0.32 && isRowEmpty(h - 1 - botEmptyRows)) botEmptyRows++;

    const bandRows = Math.max(4, Math.round(h * 0.18));
    let tSum = 0;
    let bSum = 0;
    for (const buf of frames) {
      for (let y = 0; y < bandRows; y++) {
        for (let x = 0; x < w; x++) {
          const kt = (y * w + x) * 3;
          const kb = ((h - 1 - y) * w + x) * 3;
          tSum += (buf[kt] + buf[kt + 1] + buf[kt + 2]) / 3;
          bSum += (buf[kb] + buf[kb + 1] + buf[kb + 2]) / 3;
        }
      }
    }
    const denom = frames.length * bandRows * w;
    topLuma = tSum / denom;
    bottomLuma = bSum / denom;
  }

  const topEmptyRatio = topEmptyRows / h;
  const bottomEmptyRatio = botEmptyRows / h;
  const aspect = m.width / m.height;
  const textHint = `${caption} ${fileName}`.toLowerCase();
  const hasMovieKeyword = /(?:фильм|кино|сериал|бонд|сцена|эпизод|актер|film|movie|cinema|edit)/i.test(textHint);
  const isWideShorts = aspect >= 0.64;
  const isLetterboxed9x16 = topEmptyRatio >= 0.10 || bottomEmptyRatio >= 0.10;
  const isLongClip = dur >= 28;

  let detectReason = '';
  if (hasMovieKeyword) detectReason = 'ключевое слово фильма в описании/имени';
  else if (isWideShorts) detectReason = `широкий кино-формат (${m.width}×${m.height})`;
  else if (isLetterboxed9x16) {
    detectReason = `пустые поля сверху (${Math.round(topEmptyRatio * 100)}%) и снизу (${Math.round(bottomEmptyRatio * 100)}%)`;
  } else if (isLongClip) detectReason = `длинный фрагмент (${Math.round(dur)}с)`;

  return {
    isMovie: Boolean(hasMovieKeyword || isWideShorts || isLetterboxed9x16 || isLongClip),
    detectReason,
    isHorizontal: false,
    topEmptyRatio,
    bottomEmptyRatio,
    topLuma,
    bottomLuma,
  };
}

/**
 * Generates an engaging Russian movie title & caption block for TikTok/Reels.
 */
export function generateMovieStoryCopy(rawTitle = '', fileName = '') {
  const hint = `${rawTitle} ${fileName}`.trim();
  const cleanUserTitle = String(rawTitle || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[#@]\S+/g, '')
    .trim();

  if (cleanUserTitle.length >= 4 && cleanUserTitle.length <= 70) {
    return {
      coverHeadline: cleanUserTitle.toUpperCase(),
      coverSub: 'Смотри до самой развязки 👇',
      postTitle: `🎬 ${cleanUserTitle} — момент, от которого бегут мурашки!`,
      postDesc:
        `Эта сцена цепляет с первых секунд 🔥 Кто уже узнал, что это за фильм? Пиши название в комментариях 👇\n\n` +
        `#кино #фильм #моментизфильма #кинонарезка #kinorisk #реки`,
    };
  }

  const lower = hint.toLowerCase();
  if (lower.includes('birthday') || lower.includes('dance') || lower.includes('1+1')) {
    return {
      coverHeadline: 'ЕСЛИ ПОД МУЗЫКУ НЕ ТАНЦУЮТ — ЭТО НЕ МУЗЫКА!',
      coverSub: 'Фильм: «1+1» (Неприкасаемые) • Смотри до конца 👇',
      postTitle: '🎬 Он поставил скучный классический вечер с ног на голову!',
      postDesc:
        'Легендарный момент из «1+1», который пересматривают снова и снова 🔥 А какая твоя любимая сцена в этом фильме? Пиши в комментах 👇\n\n' +
        '#1плюс1 #кино #фильм #моментизфильма #легендарнаясцена #kinorisk #реки',
    };
  }

  return {
    coverHeadline: 'МОМЕНТ, КОТОРЫЙ ПЕРЕВЕРНУЛ ВЕСЬ СЮЖЕТ!',
    coverSub: 'Смотри до самой развязки 👇',
    postTitle: '🎬 Сильнейшая сцена — оторваться просто невозможно!',
    postDesc:
      'Мало кто заметил эту деталь при первом просмотре 🔥 Угадал, из какого это фильма? Пиши в комментариях 👇\n\n' +
      '#кино #фильм #моментизфильма #кинонарезка #kinorisk #реки',
  };
}

function toDataUrl(filePath, mime = 'image/png') {
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

async function renderHtmlOverlayPng(html, outPng, width, height, transparent = true) {
  const browser = findBrowserBin();
  if (!browser) return null;
  const tmpHtml = path.join(MOVIE_TMP_DIR, `kr_ov_${Date.now()}_${Math.floor(Math.random() * 9999)}.html`);
  fs.mkdirSync(MOVIE_TMP_DIR, { recursive: true });
  fs.writeFileSync(tmpHtml, html, 'utf8');
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    `--window-size=${width},${height}`,
    ...(transparent ? ['--default-background-color=00000000'] : []),
    `--screenshot=${outPng}`,
    pathToFileURL(tmpHtml).href,
  ];
  try {
    await execFileAsync(browser, args, { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 });
    return fs.existsSync(outPng) ? outPng : null;
  } finally {
    try {
      if (fs.existsSync(tmpHtml)) fs.unlinkSync(tmpHtml);
    } catch {
      // ignore
    }
  }
}

async function buildProgressBarOverlayPng(brandCfg, outPng) {
  const cur = Math.max(0, Number(brandCfg.subsCurrent) || 0);
  const goal = Math.max(1, Number(brandCfg.subsGoal) || 100);
  const pct = Math.max(4, Math.min(100, Math.round((cur / goal) * 100)));
  const goalPhrase =
    goal <= 100
      ? 'Собираем первую сотку подписчиков 🎬 <span>Успей попасть!</span>'
      : `Идём к цели ${goal} подписчиков 🎬 <span>Подпишись!</span>`;

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1080px; height: 240px; overflow: hidden;
    background: transparent !important;
    font-family: 'Segoe UI', 'Montserrat', Arial, sans-serif; color: #fff;
    display: flex; align-items: center; justify-content: center;
  }
  .brand-bar {
    width: 988px;
    padding: 20px 30px;
    border-radius: 26px;
    background: linear-gradient(135deg, rgba(12,16,32,0.93), rgba(28,12,24,0.93));
    border: 2px solid rgba(255,208,0,0.68);
    display: flex; flex-direction: column; gap: 12px;
    box-shadow: 0 14px 32px rgba(0,0,0,0.65);
  }
  .brand-top { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
  .warn-pill {
    display: inline-flex; align-items: center; gap: 8px;
    background: linear-gradient(90deg, #ff3b30, #ff8a00);
    color: #fff; font-weight: 900; font-size: 22px; letter-spacing: 0.6px;
    padding: 6px 16px; border-radius: 10px; text-transform: uppercase;
  }
  .goal-tag {
    font-size: 24px; font-weight: 900; letter-spacing: 0.8px; color: #ffe14d;
    background: rgba(255,208,0,0.12); border: 1px solid rgba(255,208,0,0.45);
    padding: 5px 14px; border-radius: 10px;
  }
  .cta-text { font-size: 28px; font-weight: 700; color: #f4f7ff; }
  .cta-text span { color: #ffd000; font-weight: 900; }
  .prog-row { display: flex; align-items: center; gap: 18px; }
  .prog-track {
    flex: 1; height: 24px; border-radius: 999px;
    background: rgba(255,255,255,0.16);
    border: 1px solid rgba(255,255,255,0.24);
    overflow: hidden;
  }
  .prog-fill {
    width: ${pct}%; height: 100%; border-radius: 999px;
    background: linear-gradient(90deg, #00b4ff, #ffd000, #ff3b30);
    box-shadow: 0 0 14px rgba(255, 208, 0, 0.8);
  }
  .prog-num {
    font-size: 32px; font-weight: 900; color: #ffd000;
    text-shadow: 0 2px 10px rgba(255,180,0,0.5);
    white-space: nowrap;
  }
</style></head>
<body>
  <div class="brand-bar">
    <div class="brand-top">
      <span class="warn-pill">⚠️ ВНИМАНИЕ • ПОДПИШИСЬ</span>
      <span class="goal-tag">🎯 ЦЕЛЬ: ${goal}</span>
    </div>
    <div class="cta-text">${goalPhrase}</div>
    <div class="prog-row">
      <div class="prog-track"><div class="prog-fill"></div></div>
      <div class="prog-num">${cur} / ${goal}</div>
    </div>
  </div>
</body></html>`;

  return renderHtmlOverlayPng(html, outPng, 1080, 240, true);
}

async function pickBestFaceCoverSecond(inputPath, duration, cropFilter = '') {
  const dur = Math.max(2, Number(duration) || 30);
  const ratios = [0.12, 0.22, 0.32, 0.44, 0.56, 0.68, 0.78, 0.88];
  const tsList = ratios.map((r) => Math.min(dur - 0.8, Math.max(0.8, dur * r)));
  const w = 120;
  const h = 160;

  const samples = await Promise.all(
    tsList.map(async (ts) => {
      try {
        const vf = `${cropFilter ? `${cropFilter},` : ''}scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},format=rgb24`;
        const { stdout } = await execFileAsync(
          CONFIG.ffmpegBin,
          ['-ss', ts.toFixed(2), '-i', inputPath, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', 'pipe:1'],
          { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }
        );
        return stdout && stdout.length >= w * h * 3 ? { ts, buf: stdout } : null;
      } catch {
        return null;
      }
    })
  );

  let bestTs = Math.min(Math.max(1.5, dur * 0.22), Math.max(1.5, dur - 1.5));
  let bestScore = -1e9;

  for (const s of samples) {
    if (!s) continue;
    const { ts, buf } = s;
    const x0 = Math.round(w * 0.16);
    const x1 = Math.round(w * 0.84);
    const y0 = Math.round(h * 0.12);
    const y1 = Math.round(h * 0.68);

    let count = 0;
    let skinPx = 0;
    let lumaSum = 0;
    let lumaSq = 0;
    let edgeSum = 0;

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const k = (y * w + x) * 3;
        const r = buf[k];
        const g = buf[k + 1];
        const b = buf[k + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        lumaSum += lum;
        lumaSq += lum * lum;
        count++;

        // Skin tone (light to rich/dark skin under good lighting)
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const isLightSkin = r > 85 && g > 42 && b > 22 && r > g && r > b && maxC - minC > 16 && Math.abs(r - g) > 12;
        const isWarmFace = r > 58 && g > 34 && b > 20 && r >= g && g >= b && lum > 50 && lum < 220 && r - b > 14;
        if (isLightSkin || isWarmFace) skinPx++;

        // Local sharpness (edge gradient) to favor crisp facial expressions over motion blur
        if (x + 1 < x1) {
          const kn = (y * w + (x + 1)) * 3;
          const lumN = 0.299 * buf[kn] + 0.587 * buf[kn + 1] + 0.114 * buf[kn + 2];
          edgeSum += Math.abs(lum - lumN);
        }
      }
    }

    if (!count) continue;
    const meanLuma = lumaSum / count;
    const stdLuma = Math.sqrt(Math.max(0, lumaSq / count - meanLuma * meanLuma));
    const skinRatio = skinPx / count;
    const sharpness = edgeSum / count;

    // Heavily penalize dark/shadowy frames (like dark background extras)
    let brightScore = 0;
    if (meanLuma < 55) brightScore = -60 + meanLuma;
    else if (meanLuma > 210) brightScore = -20;
    else brightScore = 25 - Math.abs(meanLuma - 118) * 0.25;

    // Ideal closeup face fills ~18%..62% of the center-upper region with crisp details & contrast
    const faceScore = Math.min(skinRatio, 0.62) * 140;
    const contrastScore = Math.min(stdLuma, 65) * 0.45;
    const sharpScore = Math.min(sharpness, 22) * 1.4;
    const total = brightScore + faceScore + contrastScore + sharpScore;

    if (total > bestScore) {
      bestScore = total;
      bestTs = ts;
    }
  }

  return bestTs;
}

async function buildCoverImagePng({ inputPath, duration, cropFilter, brandCfg, storyCopy, outPng }) {
  if (brandCfg.customCoverPath && fs.existsSync(brandCfg.customCoverPath)) {
    await execFileAsync(CONFIG.ffmpegBin, [
      '-y', '-loglevel', 'error',
      '-i', brandCfg.customCoverPath,
      '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
      '-frames:v', '1',
      outPng,
    ]);
    return outPng;
  }

  const scenePng = path.join(MOVIE_TMP_DIR, `kr_cov_scene_${Date.now()}.png`);
  const pickSec = await pickBestFaceCoverSecond(inputPath, duration, cropFilter);
  await execFileAsync(CONFIG.ffmpegBin, [
    '-y', '-loglevel', 'error',
    '-ss', pickSec.toFixed(2),
    '-i', inputPath,
    '-frames:v', '1',
    '-vf', `${cropFilter ? `${cropFilter},` : ''}scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,eq=contrast=1.08:saturation=1.12:brightness=0.03,vignette=PI/4.8`,
    scenePng,
  ]);

  const sceneUrl = toDataUrl(scenePng);
  const avatarUrl =
    brandCfg.avatarPath && fs.existsSync(brandCfg.avatarPath)
      ? toDataUrl(brandCfg.avatarPath, 'image/jpeg')
      : '';

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8" /><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1080px; height: 1920px; overflow: hidden; position: relative;
    font-family: 'Segoe UI', 'Montserrat', Arial, sans-serif; color: #fff; background: #000;
  }
  .scene { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
  .grad {
    position: absolute; inset: 0;
    background:
      linear-gradient(180deg, rgba(6,10,24,0.88) 0%, rgba(6,10,24,0.16) 32%, rgba(6,10,24,0.12) 58%, rgba(10,6,18,0.95) 100%),
      radial-gradient(circle at 15% 15%, rgba(0,150,255,0.35), transparent 40%),
      radial-gradient(circle at 85% 85%, rgba(255,40,80,0.4), transparent 45%);
  }
  .frame-border {
    position: absolute; inset: 28px; border-radius: 36px;
    border: 6px solid rgba(255, 208, 0, 0.92);
    box-shadow: inset 0 0 40px rgba(0,160,255,0.35), 0 0 40px rgba(255,160,0,0.4);
  }
  .top-brand {
    position: absolute; top: 90px; left: 50%; transform: translateX(-50%);
    display: flex; align-items: center; gap: 22px;
    background: rgba(8,12,26,0.84); border: 2px solid #ffd000;
    padding: 16px 34px; border-radius: 999px;
    box-shadow: 0 12px 35px rgba(0,0,0,0.7);
  }
  .top-brand img { width: 88px; height: 88px; border-radius: 50%; border: 3px solid #ffd000; }
  .top-brand .name { font-size: 46px; font-weight: 900; letter-spacing: 3px; color: #fff; }
  .top-brand .name span { color: #ffd000; }
  .bottom-hook {
    position: absolute; bottom: 230px; left: 66px; right: 66px; text-align: center;
  }
  .pill {
    display: inline-block; background: linear-gradient(90deg, #ff2e55, #ff9500);
    padding: 12px 32px; border-radius: 14px; font-size: 32px; font-weight: 900;
    letter-spacing: 2px; text-transform: uppercase; margin-bottom: 24px;
    box-shadow: 0 8px 25px rgba(255,60,60,0.5);
  }
  .headline {
    font-size: 70px; line-height: 1.08; font-weight: 900; text-transform: uppercase;
    text-shadow: 0 8px 26px rgba(0,0,0,0.95);
  }
  .sub {
    margin-top: 22px; font-size: 34px; font-weight: 700; color: #dbe7ff;
    text-shadow: 0 4px 14px rgba(0,0,0,0.9);
  }
</style></head>
<body>
  <img class="scene" src="${sceneUrl}" />
  <div class="grad"></div>
  <div class="frame-border"></div>
  <div class="top-brand">
    ${avatarUrl ? `<img src="${avatarUrl}" />` : ''}
    <div class="name">KINO <span>RISK</span></div>
  </div>
  <div class="bottom-hook">
    <div class="pill">🎬 ЛЕГЕНДАРНАЯ СЦЕНА</div>
    <div class="headline">${escapeHtmlText(storyCopy.coverHeadline)}</div>
    <div class="sub">${escapeHtmlText(storyCopy.coverSub)}</div>
  </div>
</body></html>`;

  try {
    return await renderHtmlOverlayPng(html, outPng, 1080, 1920, false);
  } finally {
    try {
      if (fs.existsSync(scenePng)) fs.unlinkSync(scenePng);
    } catch {
      // ignore
    }
  }
}

/**
 * Renders an uploaded movie in KINO RISK Variant A style:
 * - Variant A Ambilight blurred background (from movie itself)
 * - Active movie frame raised higher (top=205, 1020x1280) with automatic white/black bar trimming
 * - Variant A Uniqueness ("Kino-Standard": contrast/saturation/warmth, subtle grain, vignette, 1.03x micro-zoom, +1.5% audio pitch keeping exact duration, metadata stripped)
 * - LARGE Playerok top banner (width ~860-920px) overlapping the top edge of the movie ("козырёк")
 * - Optional KINO RISK bottom progress-bar card (activated via «📊 Прогресс-бар»)
 * - Optional 0.25s branded cover frame at start (activated via «🖼 Обложка», no technical text)
 * - Automatic <=40 MB bitrate cap for Telegram sendVideo
 */
export async function renderMovieWithBanner({
  inputPath,
  outputPath,
  position = 'top',
  bannerPath = null,
  bannerIdx = 0,
  chatId = '',
  caption = '',
  fileName = '',
  brandOverride = null,
}) {
  const meta = await probeVideo(inputPath);
  const outroCut = await detectIgOutroCutSec(inputPath, meta);
  const duration = outroCut || meta.duration || 30;
  const layout = await analyzeMovieLayout(inputPath, meta, caption, fileName);
  const brandCfg = { ...getMovieBrandConfig(chatId), ...(brandOverride || {}) };
  const storyCopy = generateMovieStoryCopy(caption, fileName);

  const outW = 1080;
  const outH = 1920;
  const outFps = 30;

  const banners = listAvailableMovieBanners(chatId);
  const chosenBanner =
    bannerPath && fs.existsSync(bannerPath)
      ? bannerPath
      : banners.length > 0
        ? banners[((bannerIdx % banners.length) + banners.length) % banners.length]
        : null;

  if (!chosenBanner) {
    throw new Error('Не найдено ни одного баннера в assets/offers/playerok/standard или assets/banners');
  }

  const bnrMeta = await probeVideo(chosenBanner).catch(() => ({ width: 800, height: 300 }));
  const bnrExt = path.extname(chosenBanner).toLowerCase();
  const isVideoBnr = ['.mp4', '.mov', '.webm'].includes(bnrExt);
  const isLargeSquareChroma =
    isVideoBnr && bnrMeta.width >= 1400 && bnrMeta.height >= 1400 && bnrExt !== '.mov';

  const resolvedPos = position === 'bottom' ? 'bottom' : 'top';
  const placementNote =
    resolvedPos === 'top'
      ? `KINO RISK (Вариант А) • крупный баннер сверху`
      : `KINO RISK (Вариант А) • крупный баннер снизу`;

  // Compute active crop removing white/black letterbox bars from source
  let cropFilter = '';
  if (!layout.isHorizontal && (layout.topEmptyRatio >= 0.04 || layout.bottomEmptyRatio >= 0.03)) {
    const topPx = makeEven(Math.round(meta.height * Math.min(0.38, layout.topEmptyRatio)));
    const botPx = makeEven(Math.round(meta.height * Math.min(0.30, layout.bottomEmptyRatio)));
    const activeH = makeEven(Math.max(meta.height * 0.45, meta.height - topPx - botPx));
    cropFilter = `crop=${makeEven(meta.width)}:${activeH}:0:${topPx}`;
  }

  // Movie placement: shifted slightly lower (y=230, h=1320) so top Playerok banner never covers actors' faces
  // and bottom KINO RISK bar sits cleanly near the bottom edge (y=1615)!
  const movieW = 1020;
  const movieH = layout.isHorizontal ? makeEven(Math.round((movieW * meta.height) / meta.width)) : 1320;
  const movieX = Math.round((outW - movieW) / 2);
  const movieY = layout.isHorizontal ? Math.round((outH - movieH) / 2) - 20 : 230;

  // Large Playerok banner positioned right at the very top, gently touching only the top border of the movie
  const bnrW = 840;
  const effectiveBnrAspect = isLargeSquareChroma
    ? (bnrMeta.width * 0.84) / (bnrMeta.height * 0.46)
    : Math.max(1.2, (bnrMeta.width || 800) / Math.max(1, bnrMeta.height || 300));
  const bnrH = makeEven(bnrW / effectiveBnrAspect);
  const bannerY = resolvedPos === 'top' ? -45 : Math.max(0, outH - bnrH - 120);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.mkdirSync(MOVIE_TMP_DIR, { recursive: true });

  // Prepare optional overlays (Progress Bar PNG & 0.25s Cover PNG)
  const tempFiles = [];
  let progressPng = null;
  if (brandCfg.progressEnabled) {
    const pPath = path.join(MOVIE_TMP_DIR, `kr_prog_${Date.now()}.png`);
    progressPng = await buildProgressBarOverlayPng(brandCfg, pPath);
    if (progressPng) tempFiles.push(progressPng);
  }

  let coverPng = null;
  const coverDurSec = 0.25;
  if (brandCfg.coverEnabled) {
    const cPath = path.join(MOVIE_TMP_DIR, `kr_cover_${Date.now()}.png`);
    coverPng = await buildCoverImagePng({
      inputPath,
      duration,
      cropFilter,
      brandCfg,
      storyCopy,
      outPng: cPath,
    });
    if (coverPng) tempFiles.push(coverPng);
  }

  try {
    const inputs = ['-i', inputPath];
    let nextIdx = 1;

    const bnrIdx = nextIdx++;
    if (isVideoBnr) {
      inputs.push('-stream_loop', '-1', '-i', chosenBanner);
    } else {
      inputs.push('-loop', '1', '-t', duration.toFixed(2), '-i', chosenBanner);
    }

    let progIdx = -1;
    if (progressPng) {
      progIdx = nextIdx++;
      inputs.push('-loop', '1', '-t', duration.toFixed(2), '-i', progressPng);
    }

    let coverIdx = -1;
    if (coverPng) {
      coverIdx = nextIdx++;
      inputs.push('-loop', '1', '-t', coverDurSec.toFixed(2), '-i', coverPng);
    }

    let silentIdx = -1;
    if (!meta.hasAudio) {
      silentIdx = nextIdx++;
      inputs.push('-f', 'lavfi', '-t', duration.toFixed(2), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    }

    const filters = [];

    // 1. Source clean split -> Ambilight background + Main movie frame (Uniqueness Variant A)
    const srcPrep = `[0:v]fps=${outFps}${cropFilter ? `,${cropFilter}` : ''},split=2[src_bg][src_fg]`;
    filters.push(srcPrep);

    // Ambilight background (Variant A)
    filters.push(
      `[src_bg]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},gblur=sigma=38,eq=brightness=-0.22:saturation=1.25,setsar=1[bg]`
    );

    // Main movie frame with Variant A Uniqueness ("Kino-Standard"):
    // Fit cleanly inside movieW x movieH (never clipping subtitles!), then apply 1.03x micro-zoom
    // anchored to the bottom edge (ih-oh) so bottom subtitles are ALWAYS 100% intact!
    const fgScale = layout.isHorizontal
      ? `scale=${movieW}:${movieH}:force_original_aspect_ratio=decrease,scale=trunc(iw*1.03/2)*2:trunc(ih*1.03/2)*2,crop=trunc(iw/1.03/2)*2:trunc(ih/1.03/2)*2:(iw-ow)/2:(ih-oh)/2`
      : `scale=${movieW}:${movieH}:force_original_aspect_ratio=decrease,scale=trunc(iw*1.03/2)*2:trunc(ih*1.03/2)*2,crop=trunc(iw/1.03/2)*2:trunc(ih/1.03/2)*2:(iw-ow)/2:ih-oh`;

    filters.push(
      `[src_fg]${fgScale},eq=contrast=1.06:saturation=1.08:brightness=0.01,colorbalance=rs=0.02:gs=0.005:bs=-0.02,noise=alls=4:allf=t+u,vignette=PI/5,drawbox=x=0:y=0:w=iw:h=ih:color=white@0.22:t=3,setsar=1[fg]`
    );

    // Composite movie onto Ambilight (horizontally centered)
    filters.push(`[bg][fg]overlay=x=(W-w)/2:y=${movieY}:shortest=1[stage1]`);

    // 2. Large Playerok Banner (chroma-keyed, overlapping top edge of movie!)
    let keyFilter = '';
    if (isVideoBnr && bnrExt !== '.mov') {
      const keyColor = await detectBannerChromaColor(chosenBanner);
      const hexNum = Number.parseInt(String(keyColor).replace(/^0x/i, ''), 16);
      const kr = (hexNum >> 16) & 0xff;
      const kg = (hexNum >> 8) & 0xff;
      const kb = hexNum & 0xff;
      const isGreenChroma = kg >= 160 && kg > kr + 70 && kg > kb + 70;
      keyFilter = isGreenChroma
        ? `,chromakey=${keyColor}:0.28:0.06,despill=type=green:mix=0.5:expand=0`
        : `,colorkey=${keyColor}:0.24:0.10`;
    }
    const cropBnrFilter = isLargeSquareChroma ? 'crop=iw*0.84:ih*0.46:iw*0.08:ih*0.26,' : '';
    filters.push(
      `[${bnrIdx}:v]fps=${outFps},${cropBnrFilter}scale=${bnrW}:-1,format=rgba${keyFilter},fade=t=in:st=0.05:d=0.25:alpha=1,setsar=1[bnr]`
    );
    filters.push(`[stage1][bnr]overlay=x=(W-w)/2:y=${Math.round(bannerY)}:shortest=1[stage2]`);

    // 3. Optional KINO RISK bottom progress bar (lowered cleanly under movie frame)
    let mainVideoLabel = 'stage2';
    if (progIdx >= 0) {
      const progY = resolvedPos === 'bottom' ? 120 : 1615;
      filters.push(`[${progIdx}:v]format=rgba,setsar=1[prog]`);
      filters.push(`[stage2][prog]overlay=x=0:y=${progY}:shortest=1[stage3]`);
      mainVideoLabel = 'stage3';
    }

    // 4. Optional 0.25s individual KINO RISK cover frame at very start (for profile grid!)
    let finalVideoLabel = mainVideoLabel;
    let totalDuration = duration;
    if (coverIdx >= 0) {
      totalDuration = duration + coverDurSec;
      filters.push(`[${coverIdx}:v]fps=${outFps},scale=${outW}:${outH},setsar=1,format=yuv420p[cov]`);
      filters.push(`[${mainVideoLabel}]trim=0:${duration.toFixed(2)},setpts=PTS-STARTPTS,format=yuv420p[mainv]`);
      filters.push(`[cov][mainv]concat=n=2:v=1:a=0[vout]`);
      finalVideoLabel = 'vout';
    }

    // 5. Audio: keep 100% clean original movie audio (no pitch/atempo artifacts!)
    let audioFilter = '';
    let audioMap = '';
    if (meta.hasAudio) {
      if (coverIdx >= 0) {
        const delayMs = Math.round(coverDurSec * 1000);
        audioFilter = `[0:a:0]adelay=${delayMs}|${delayMs},atrim=0:${totalDuration.toFixed(2)},asetpts=PTS-STARTPTS[aout]`;
        filters.push(audioFilter);
        audioMap = '[aout]';
      } else {
        audioMap = '0:a:0';
      }
    } else {
      audioMap = `${silentIdx}:a:0`;
    }

    // Guarantee <=40 MB ceiling for Telegram sendVideo
    const targetMaxMb = 40;
    const maxVideoKbps = Math.min(
      4200,
      Math.max(650, Math.floor((targetMaxMb * 8192) / Math.max(8, totalDuration)) - 140)
    );
    const crfVal = totalDuration > 90 ? '23' : '21';

    const args = [
      '-y',
      ...inputs,
      '-filter_complex',
      filters.join(';'),
      '-map', `[${finalVideoLabel}]`,
      '-map', audioMap,
      '-map_metadata', '-1',
      '-t', totalDuration.toFixed(2),
      '-c:v', 'libx264',
      '-preset', CONFIG.ffmpegPreset || 'fast',
      '-crf', crfVal,
      '-maxrate', `${maxVideoKbps}k`,
      '-bufsize', `${maxVideoKbps * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outputPath,
    ];

    await execFileAsync(CONFIG.ffmpegBin, args, { maxBuffer: 40 * 1024 * 1024, timeout: 240_000 });

    return {
      outputPath,
      bannerPath: chosenBanner,
      resolvedPos,
      placementNote,
      outW,
      outH,
      duration: totalDuration,
      layout,
      brandCfg,
      storyCopy,
    };
  } finally {
    for (const f of tempFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
  }
}
