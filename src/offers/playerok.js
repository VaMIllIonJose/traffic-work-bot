import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { getSetting, setSetting } from '../db.js';
import { probeVideo } from '../video/probe.js';
import { PINNED_PLAYEROK_STANDARD } from './bannerLayout.js';

const execFileAsync = promisify(execFile);

export const PLAYEROK_DIRS = {
  root: path.join(PATHS.assets, 'offers', 'playerok'),
  standard: path.join(PATHS.assets, 'offers', 'playerok', 'standard'),
  midroll: path.join(PATHS.assets, 'offers', 'playerok', 'midroll'),
};

export function getPinnedPlayerokStandard() {
  const file = path.join(PLAYEROK_DIRS.standard, PINNED_PLAYEROK_STANDARD);
  return fs.existsSync(file) ? file : null;
}

const VIDEO_EXTS = new Set(['.mov', '.mp4', '.webm']);

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => VIDEO_EXTS.has(path.extname(f).toLowerCase()))
    .sort()
    .map((f) => path.join(dir, f));
}

const PREFER_NEWYEAR_BANNER = String(process.env.PLAYEROK_BANNER_THEME || 'newyear').toLowerCase() !== 'all';

function pickRotating(files, settingKey) {
  if (!files.length) return null;
  const idx = Number.parseInt(getSetting(settingKey, '0'), 10) || 0;
  setSetting(settingKey, String((idx + 1) % files.length));
  return files[idx % files.length];
}

function pickBanner(files, settingKey) {
  if (!files.length) return null;
  if (PREFER_NEWYEAR_BANNER) {
    const ny = files.filter((f) => /newyear/i.test(path.basename(f)));
    if (ny.length > 0) return pickRotating(ny, `${settingKey}_ny`);
  }
  return pickRotating(files, settingKey);
}

/**
 * Automatically decides which Playerok banner to insert based strictly on Playerok UGC rules:
 * - duration < 12s  -> Standard banner (no voiceover, looped full duration, 400-450 RUB/100k)
 * - 12s <= dur < 20s -> Midroll with voiceover (700 RUB/100k), freeze-frame anywhere except last 3s
 * - dur >= 20s       -> Midroll with voiceover (700 RUB/100k), freeze-frame at 10-20s (not last 3s)
 */
export function decidePlayerokBanner(videoDurationSec, offerMode = 'playerok_auto', customBannerPath = null) {
  const dur = Number(videoDurationSec) || 0;
  const standardFiles = listFiles(PLAYEROK_DIRS.standard);
  const midrollFiles = listFiles(PLAYEROK_DIRS.midroll);

  // User's own custom banner (JPEG / PNG / MP4) in standard or midroll slot
  if ((offerMode === 'custom_standard' || offerMode === 'custom_midroll') && customBannerPath && fs.existsSync(customBannerPath)) {
    if (offerMode === 'custom_midroll') {
      if (dur < 5) {
        throw new Error('Для мидролла нужен исходник длительностью от 5 секунд. Выберите баннер на всё видео.');
      }
      const insertAt =
        dur < 20
          ? Number(Math.min(dur - 3.5, Math.max(4.0, dur * 0.45)).toFixed(2))
          : Number(Math.min(dur - 3.5, Math.max(10.5, 11.5 + Math.random() * 5.0)).toFixed(2));
      return {
        offer: 'custom',
        mode: 'midroll',
        bannerPath: customBannerPath,
        insertAt,
        reason: `Свой баннер (мидролл на ${insertAt}с)`,
      };
    }
    return {
      offer: 'custom',
      mode: 'standard',
      bannerPath: customBannerPath,
      insertAt: null,
      reason: 'Свой баннер на всё видео',
    };
  }

  if (offerMode === 'playerok_midroll' && dur < 5) {
    throw new Error('Для мидролла нужен исходник длительностью от 5 секунд. Выберите баннер на всё видео.');
  }
  if (offerMode === 'playerok_midroll' && !midrollFiles.length) {
    throw new Error('Не найден файл мидролла Playerok');
  }
  if (offerMode === 'playerok_standard' && !standardFiles.length) {
    throw new Error('Не найден постоянный баннер Playerok');
  }

  if (offerMode !== 'playerok_standard' && (dur >= 12 || offerMode === 'playerok_midroll') && midrollFiles.length > 0) {
    const file = pickBanner(midrollFiles, 'playerok_midroll_idx');
    let insertAt;
    let ruleNote;
    if (dur < 20) {
      insertAt = Number(Math.min(dur - 3.5, Math.max(4.0, dur * 0.45)).toFixed(2));
      ruleNote = `12–20 сек → мидролл с озвучкой (700 ₽/100к), стоп-кадр на ${insertAt}с`;
    } else {
      const target = 11.5 + Math.random() * 5.0; // 11.5s .. 16.5s (strictly inside 10-20s window)
      insertAt = Number(Math.min(dur - 3.5, Math.max(10.5, target)).toFixed(2));
      ruleNote = `≥ 20 сек → мидролл с озвучкой (700 ₽/100к), стоп-кадр на ${insertAt}с (окно 10–20с)`;
    }

    return {
      offer: 'playerok',
      mode: 'midroll',
      bannerPath: file,
      insertAt,
      reason: offerMode === 'playerok_midroll' ? `Выбран мидролл со стоп-кадром на ${insertAt}с` : ruleNote,
    };
  }

  if (standardFiles.length > 0) {
    const file = getPinnedPlayerokStandard();
    if (!file) throw new Error('Установите закреплённый баннер ' + PINNED_PLAYEROK_STANDARD);
    return {
      offer: 'playerok',
      mode: 'standard',
      bannerPath: file,
      insertAt: null,
      reason:
        offerMode === 'playerok_standard'
          ? 'Выбран баннер на всё видео'
          : dur < 12
          ? '< 12 сек → стандартный баннер без озвучки (зациклен на всё видео, 400–450 ₽/100к)'
          : 'Стандартный баннер без озвучки (мидролл не найден)',
    };
  }

  return null;
}

export function isPlayerokReady() {
  return listFiles(PLAYEROK_DIRS.standard).length > 0 || listFiles(PLAYEROK_DIRS.midroll).length > 0;
}

const chromaCache = new Map();

async function detectChromaColor(videoPath) {
  if (chromaCache.has(videoPath)) return chromaCache.get(videoPath);
  try {
    const { stdout } = await execFileAsync(CONFIG.ffmpegBin, [
      '-ss', '0.5',
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'crop=1:1:10:10,format=rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 1024 * 1024 });

    if (stdout && stdout.length >= 3) {
      const r = stdout[0].toString(16).padStart(2, '0');
      const g = stdout[1].toString(16).padStart(2, '0');
      const b = stdout[2].toString(16).padStart(2, '0');
      const hex = `0x${(r + g + b).toUpperCase()}`;
      chromaCache.set(videoPath, hex);
      return hex;
    }
  } catch {
    // fallback to green
  }
  return '0x00FF00';
}

async function runFfmpeg(args) {
  try {
    await execFileAsync(CONFIG.ffmpegBin, args, { maxBuffer: 30 * 1024 * 1024, timeout: 240_000 });
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).slice(-1400) : err.message;
    throw new Error(`FFmpeg Playerok error: ${stderr}`);
  }
}

function buildChromaKeyFilter(keyColor, similarity = 0.28, blend = 0.06) {
  const hexNum = Number.parseInt(String(keyColor).replace(/^0x/i, ''), 16);
  const kr = (hexNum >> 16) & 0xff;
  const kg = (hexNum >> 8) & 0xff;
  const kb = hexNum & 0xff;
  const isGreenChroma = kg >= 160 && kg > kr + 70 && kg > kb + 70;
  if (isGreenChroma) {
    return `,chromakey=${keyColor}:${similarity}:${blend},despill=type=green:mix=0.5:expand=0`;
  }
  return `,colorkey=${keyColor}:${similarity}:${blend}`;
}

/**
 * Inserts a Playerok standard animated banner (looped full duration) over a 1080x1920 base video.
 * Supports .mov (native alpha) and .mp4 (solid chromakey background).
 */
export async function applyPlayerokStandardOverlay({
  baseVideoPath,
  standardPath,
  outputPath,
  chromaColor = null,
  chromaSimilarity = 0.28,
  chromaBlend = 0.06,
  bannerWidth = 780,
  bannerY = 85,
  slotHeight = null,
  fadeIn = false,
  outW = 1080,
  outH = 1920,
  outFps = 30,
}) {
  const baseMeta = await probeVideo(baseVideoPath);
  const ext = path.extname(standardPath).toLowerCase();
  const isImage = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
  const bnrMeta = isImage ? null : await probeVideo(standardPath).catch(() => null);
  const isPlayerokSquareVideo =
    !isImage && bnrMeta && bnrMeta.width >= 1400 && bnrMeta.height >= 1400 && ext !== '.mov';

  let keyFilter = '';
  if (!isImage && ext !== '.mov') {
    const keyColor = chromaColor || (await detectChromaColor(standardPath));
    // Detect any green/magenta chromakey background (robust against H.264 0x00FE01 compression drift!)
    const hexNum = Number.parseInt(String(keyColor).replace(/^0x/i, ''), 16);
    const kr = (hexNum >> 16) & 0xff;
    const kg = (hexNum >> 8) & 0xff;
    const kb = hexNum & 0xff;
    const isGreenChroma = kg >= 160 && kg > kr + 70 && kg > kb + 70;
    if (isPlayerokSquareVideo || isGreenChroma || keyColor === '0x00FF00' || chromaColor) {
      keyFilter = buildChromaKeyFilter(keyColor, chromaSimilarity, chromaBlend);
    }
  }
  // The cover must stay clear even for opaque artwork with no fade.
  const fadeFilter = fadeIn ? ',fade=t=in:st=0.05:d=0.25:alpha=1' : '';
  const cropPart = isPlayerokSquareVideo ? 'crop=iw:ih*0.62:0:ih*0.19,' : '';
  const scalePart = slotHeight
    ? `scale=${bannerWidth}:${slotHeight - 6}:force_original_aspect_ratio=decrease`
    : isImage
    ? `scale=${Math.min(bannerWidth, 860)}:310:force_original_aspect_ratio=decrease`
    : `scale=${bannerWidth}:-1`;
  const effectiveY = slotHeight ? `${bannerY}+(${slotHeight}-h)/2` :
    isImage ? Math.max(24, Math.round(bannerY)) : Math.round(bannerY);

  const filterComplex = [
    `[0:v]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1[base]`,
    `[1:v]fps=${outFps},${cropPart}${scalePart},format=rgba${keyFilter}${fadeFilter},setsar=1[bnr]`,
    `[base][bnr]overlay=x=(W-w)/2:y=${effectiveY}:shortest=1:enable='gt(n,0)'[vout]`,
  ].join(';');

  const bnrInputArgs = isImage
    ? ['-loop', '1', '-t', String(baseMeta.duration.toFixed(2)), '-i', standardPath]
    : ['-stream_loop', '-1', '-i', standardPath];

  const maxKbps = Math.min(
    9500,
    Math.max(850, Math.floor((42 * 8192) / Math.max(8, baseMeta.duration)) - 200)
  );
  const targetCrf = Math.min(18, Number(CONFIG.ffmpegCrf) || 18);

  await runFfmpeg([
    '-y',
    '-i', baseVideoPath,
    ...bnrInputArgs,
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '0:a:0',
    '-t', String(baseMeta.duration.toFixed(2)),
    '-threads', '2',
    '-c:v', 'libx264',
    '-preset', CONFIG.ffmpegPreset,
    '-crf', String(targetCrf),
    '-maxrate', `${maxKbps}k`,
    '-bufsize', `${maxKbps * 2}k`,
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
    '-r', String(outFps),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-movflags', '+faststart',
    '-map_metadata', '-1',
    outputPath,
  ]);

  return { outputPath, duration: baseMeta.duration };
}

/**
 * Inserts a Playerok midroll banner WITH VOICEOVER strictly per rules:
 * 1) Base video plays from 0 to `insertAt` with original audio.
 * 2) At `insertAt`, base video freezes on a still frame and original audio pauses while
 *    the midroll banner plays completely with its own voiceover audio.
 * 3) After the midroll finishes, base video & original audio seamlessly resume to the end.
 */
export async function applyPlayerokMidroll({
  baseVideoPath,
  midrollPath,
  insertAt,
  outputPath,
  chromaColor = null,
  chromaSimilarity = 0.24,
  chromaBlend = 0.06,
  outW = 1080,
  outH = 1920,
  outFps = 30,
}) {
  const baseMeta = await probeVideo(baseVideoPath);
  const ext = path.extname(midrollPath).toLowerCase();
  const isImage = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
  const midMeta = isImage ? { duration: 3.5, hasAudio: false } : await probeVideo(midrollPath);

  const T = Number(Math.max(1.5, Math.min(baseMeta.duration - 3.1, insertAt)).toFixed(3));
  const M = Number((midMeta.duration || 3.5).toFixed(3));
  const useChroma = !isImage && ext !== '.mov';
  const keyColor = useChroma ? (chromaColor || (await detectChromaColor(midrollPath))) : null;
  const keyFilter = useChroma
    ? buildChromaKeyFilter(keyColor, chromaSimilarity, chromaBlend)
    : '';

  const midScalePart = isImage
    ? `scale=${Math.min(outW - 80, 960)}:${Math.round(outH * 0.45)}:force_original_aspect_ratio=decrease`
    : `scale=${outW}:${outH}:force_original_aspect_ratio=decrease`;
  const midAudioSegment = midMeta.hasAudio
    ? `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=${M},asetpts=PTS-STARTPTS[a2]`
    : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${M},asetpts=PTS-STARTPTS[a2]`;

  // Clean 3-segment freeze-frame + midroll overlay + concat graph
  const filters = [
    // Normalize base video and audio
    `[0:v]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1,split=3[bv1][bv_f][bv2]`,
    `[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[ba1][ba2]`,

    // Segment 1: 0 -> T
    `[bv1]trim=start=0:end=${T},setpts=PTS-STARTPTS[v1]`,
    `[ba1]atrim=start=0:end=${T},asetpts=PTS-STARTPTS[a1]`,

    // Segment 2: Freeze frame at T for M seconds + midroll overlay + audio (or silence for images/mute clips)
    `[bv_f]trim=start=${T}:duration=0.05,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${M},trim=duration=${M},fps=${outFps},setpts=PTS-STARTPTS[vfreeze]`,
    `[1:v]fps=${outFps},${midScalePart},format=rgba${keyFilter},setsar=1,setpts=PTS-STARTPTS[midv]`,
    `[vfreeze][midv]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=pass,trim=duration=${M},setpts=PTS-STARTPTS[v2]`,
    midAudioSegment,

    // Segment 3: T -> end
    `[bv2]trim=start=${T},setpts=PTS-STARTPTS[v3]`,
    `[ba2]atrim=start=${T},asetpts=PTS-STARTPTS[a3]`,

    // Seamless concat
    `[v1][a1][v2][a2][v3][a3]concat=n=3:v=1:a=1[vout][aout]`,
  ];

  const midInputArgs = isImage ? ['-loop', '1', '-t', String(M), '-i', midrollPath] : ['-i', midrollPath];

  const totalDur = baseMeta.duration + M;
  const maxKbps = Math.min(
    9500,
    Math.max(850, Math.floor((42 * 8192) / Math.max(8, totalDur)) - 200)
  );
  const targetCrf = Math.min(18, Number(CONFIG.ffmpegCrf) || 18);

  await runFfmpeg([
    '-y',
    '-i', baseVideoPath,
    ...midInputArgs,
    '-filter_complex', filters.join(';'),
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-preset', CONFIG.ffmpegPreset,
    '-crf', String(targetCrf),
    '-maxrate', `${maxKbps}k`,
    '-bufsize', `${maxKbps * 2}k`,
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-color_range', 'tv',
    '-r', String(outFps),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-movflags', '+faststart',
    '-map_metadata', '-1',
    outputPath,
  ]);

  return { outputPath, duration: baseMeta.duration + M, insertAt: T, midrollDuration: M };
}
