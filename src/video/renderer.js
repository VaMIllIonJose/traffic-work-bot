import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS, ROOT_DIR } from '../config.js';
import { probeVideo } from './probe.js';
import { safeBlur, visibleBox } from './donorRepair.js';
import { detectActiveVideoCrop } from './autoCrop.js';
import { pickContextualHookLinesAsync } from './hookGenerator.js';
import { getStandardLayout } from '../offers/bannerLayout.js';
import { getTemplate, loadTemplatesConfig, pickBanner, resolveBackground, isAnimatedAsset } from './templates.js';
import {
  PRESET_BLUR_ZONES,
  detectIgOutroCutSec,
  detectWatermarkZones,
  normalizeRelativeZones,
} from './watermarkDetector.js';
import {
  applyPlayerokMidroll,
  applyPlayerokStandardOverlay,
  decidePlayerokBanner,
  isPlayerokReady,
} from '../offers/playerok.js';

const execFileAsync = promisify(execFile);

function makeEven(n) {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

function findBoldFontPath() {
  const candidates =
    process.platform === 'win32'
      ? ['C:/Windows/Fonts/impact.ttf', 'C:/Windows/Fonts/arialbd.ttf', 'C:/Windows/Fonts/arial.ttf']
      : ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'];
  const found = candidates.find((p) => fs.existsSync(p));
  return found ? found.replace(/\\/g, '/').replace(/:/g, '\\:') : null;
}

function pickTopHookText() {
  try {
    const cfg = loadTemplatesConfig();
    const list = Array.isArray(cfg.topHookTexts) ? cfg.topHookTexts.filter(Boolean) : [];
    if (!list.length) return null;
    return list[Math.floor(Math.random() * list.length)];
  } catch {
    return null;
  }
}

async function runFfmpeg(args) {
  try {
    await execFileAsync(CONFIG.ffmpegBin, args, {
      maxBuffer: 25 * 1024 * 1024,
      timeout: 240_000,
    });
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).slice(-1200) : err.message;
    throw new Error(`FFmpeg error: ${stderr}`);
  }
}

async function detectDeadAirTrim(inputPath, meta, effectiveEndSec) {
  if (!effectiveEndSec || effectiveEndSec < 4.5) {
    return { startTrimSec: 0, endSec: effectiveEndSec };
  }
  let startTrimSec = 0;
  let endSec = effectiveEndSec;

  // 1. Probe first 0.75s for black flash or dead-air silence before action/speech starts
  try {
    const headArgs = [
      '-hide_banner',
      '-t', '0.75',
      '-i', inputPath,
      '-vf', 'blackdetect=d=0.05:pix_th=0.10',
      ...(meta.hasAudio ? ['-af', 'silencedetect=n=-38dB:d=0.14'] : ['-an']),
      '-f', 'null',
      '-',
    ];
    const { stderr } = await execFileAsync(CONFIG.ffmpegBin, headArgs, {
      maxBuffer: 4 * 1024 * 1024,
      timeout: 8_000,
    });
    const log = String(stderr || '');
    for (const m of log.matchAll(/black_start:([0-9.]+)\s+black_end:([0-9.]+)/g)) {
      const bs = Number(m[1]);
      const be = Number(m[2]);
      if (bs <= 0.05 && be >= 0.05 && be <= 0.60) {
        startTrimSec = Math.max(startTrimSec, be);
      }
    }
    if (meta.hasAudio) {
      const sm = log.match(/silence_start:\s*([0-9.]+)[\s\S]*?silence_end:\s*([0-9.]+)/);
      if (sm) {
        const ss = Number(sm[1]);
        const se = Number(sm[2]);
        if (ss <= 0.05 && se >= 0.16 && se <= 0.62) {
          startTrimSec = Math.max(startTrimSec, Math.max(0, se - 0.03));
        }
      }
    }
  } catch {
    // non-fatal
  }

  // 2. Probe last 0.65s before effectiveEndSec for trailing dead silence so loop snaps cleanly
  if (meta.hasAudio && effectiveEndSec - startTrimSec >= 5.0) {
    try {
      const winDur = 0.65;
      const winStart = Math.max(startTrimSec + 2.0, effectiveEndSec - winDur);
      const { stderr } = await execFileAsync(
        CONFIG.ffmpegBin,
        [
          '-hide_banner',
          '-ss', winStart.toFixed(3),
          '-t', winDur.toFixed(3),
          '-i', inputPath,
          '-vn',
          '-af', 'silencedetect=n=-38dB:d=0.18',
          '-f', 'null',
          '-',
        ],
        { maxBuffer: 4 * 1024 * 1024, timeout: 8_000 }
      );
      const log = String(stderr || '');
      const starts = [...log.matchAll(/silence_start:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
      const ends = [...log.matchAll(/silence_end:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
      if (starts.length > 0) {
        const lastStart = starts[starts.length - 1];
        const lastEnd = ends.length >= starts.length ? ends[ends.length - 1] : winDur;
        if (lastEnd >= winDur - 0.06 && lastStart >= 0.08 && lastStart <= winDur - 0.16) {
          const tailCut = Math.min(0.45, Math.max(0, winDur - lastStart - 0.04));
          if (effectiveEndSec - tailCut - startTrimSec >= 4.0) {
            endSec = Number((effectiveEndSec - tailCut).toFixed(3));
          }
        }
      }
    } catch {
      // non-fatal
    }
  }

  startTrimSec = Number(Math.min(0.58, Math.max(0, startTrimSec)).toFixed(3));
  if (endSec - startTrimSec < 3.5) {
    return { startTrimSec: 0, endSec: effectiveEndSec };
  }
  return { startTrimSec, endSec };
}

async function detectPunchlineSecond(inputPath, duration, hasAudio) {
  const fallback = Math.max(3.5, Math.min(duration - 3.5, duration * 0.56));
  if (!hasAudio || duration < 8) return Number(fallback.toFixed(2));
  try {
    const { stderr } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-i', inputPath,
        '-af', 'astats=metadata=1:reset=44,ametadata=print:key=lavfi.astats.Overall.RMS_level',
        '-f', 'null',
        '-',
      ],
      { maxBuffer: 10 * 1024 * 1024, timeout: 15_000 }
    );
    const minT = Math.max(3.5, duration * 0.42);
    const maxT = Math.min(duration - 3.2, duration * 0.78);
    let curTime = 0;
    let bestTime = fallback;
    let bestRms = -999;
    for (const line of String(stderr || '').split(/\r?\n/)) {
      const tm = line.match(/pts_time:([0-9.]+)/);
      if (tm) curTime = Number(tm[1]);
      const rm = line.match(/RMS_level=(-?[0-9.]+)/);
      if (rm && curTime >= minT && curTime <= maxT) {
        const rms = Number(rm[1]);
        if (Number.isFinite(rms) && rms > bestRms) {
          bestRms = rms;
          bestTime = curTime;
        }
      }
    }
    return Number(Math.max(3.5, Math.min(duration - 3.2, bestTime)).toFixed(2));
  } catch {
    return Number(fallback.toFixed(2));
  }
}

async function ensureCircleMask(diameter) {
  const d = makeEven(diameter);
  const maskDir = path.join(PATHS.data, 'masks');
  fs.mkdirSync(maskDir, { recursive: true });
  const maskPath = path.join(maskDir, `circle-${d}.png`);
  if (fs.existsSync(maskPath)) return maskPath;

  const r = d / 2 - 2;
  const cx = d / 2;
  const cy = d / 2;
  // Smooth antialiased grayscale circle mask generated ONCE and cached
  const geqExpr = `lum='clip((${r}-hypot(X-${cx},Y-${cy}))*128+128,0,255)'`;

  await runFfmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=black:s=${d}x${d}:d=1`,
    '-vf', `format=gray,geq=${geqExpr}`,
    '-frames:v', '1',
    maskPath,
  ]);

  return maskPath;
}

async function ensureRoundedRectMask(width, height, radius = 90) {
  const w = makeEven(width);
  const h = makeEven(height);
  const r = Math.min(Math.max(8, Math.round(radius)), Math.floor(Math.min(w, h) / 2) - 2);
  const maskDir = path.join(PATHS.data, 'masks');
  fs.mkdirSync(maskDir, { recursive: true });
  const maskPath = path.join(maskDir, `rrect-${w}x${h}-r${r}.png`);
  if (fs.existsSync(maskPath)) return maskPath;

  const geqExpr = `lum='clip((${r}-hypot(max(0,max(${r}-X,X-${w - r})),max(0,max(${r}-Y,Y-${h - r}))))*128+128,0,255)'`;

  await runFfmpeg([
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=black:s=${w}x${h}:d=1`,
    '-vf', `format=gray,geq=${geqExpr}`,
    '-frames:v', '1',
    maskPath,
  ]);

  return maskPath;
}

function computeCrop(inW, inH, cropCfg = {}) {
  const widthRatio = Number(cropCfg.widthRatio ?? 1.0);
  const heightRatio = Number(cropCfg.heightRatio ?? 1.0);
  const yOffsetRatio = Number(cropCfg.yOffsetRatio ?? 0.0);

  const baseSide = Math.min(inW, inH);
  const cropW = makeEven(Math.min(inW, baseSide * widthRatio));
  const cropH = makeEven(Math.min(inH, baseSide * heightRatio));
  const cropX = Math.max(0, Math.min(inW - cropW, Math.round((inW - cropW) / 2)));
  const cropY = Math.max(
    0,
    Math.min(inH - cropH, Math.round((inH - cropH) / 2 + inH * yOffsetRatio))
  );

  return { cropW, cropH, cropX, cropY };
}

/**
 * Renders a source video into a 9:16 vertical video using the requested template.
 * Supports automatic OCR watermark blurring and manual preset blur zones.
 * Returns { outputPath, templateId, bannerPath, duration, width, height, blurZonesCount, blurMode }.
 */
export async function renderVideo({
  inputPath,
  outputPath,
  templateId,
  bannerOverride = null,
  backgroundOverride = null,
  hookPosition = 'between',
  ringsEnabled = false,
  backgroundBlurPct = 0,
  blurPreset = null,
  cropRegion = 'auto',
  offerMode = 'playerok_auto',
  caption = '',
  sourceId = '',
}) {
  const tpl = getTemplate(templateId);
  const supportsPosition = ['triple_circle', 'triple_square'].includes(tpl.mode);
  const suppressHook = hookPosition === 'none';
  const above = supportsPosition && (hookPosition === 'top' || hookPosition === 'none');
  if (above) {
    tpl.topCircle = { ...tpl.topCircle, y: 260 };
    tpl.bottomCircle = { ...tpl.bottomCircle, diameter: 370, y: 1510 };
  }
  const meta = await probeVideo(inputPath);
  const outW = tpl.output.width || 1080;
  const outH = tpl.output.height || 1920;
  const outFps = tpl.output.fps || 30;
  const effectiveBlurMode =
    blurPreset || (CONFIG.enableAutoWatermarkBlur ? 'auto' : 'none');

  // Auto-trim Instagram darkened outro card (~last 2.8s with giant IG @handle logo) when auto-blur is active
  const outroCutSec =
    effectiveBlurMode === 'auto' ? await detectIgOutroCutSec(inputPath, meta) : null;
  const rawEndSec = outroCutSec || meta.duration || 30;
  const { startTrimSec, endSec: tightEndSec } = await detectDeadAirTrim(inputPath, meta, rawEndSec);
  const duration = Math.min(
    Math.max(1, tightEndSec - startTrimSec),
    CONFIG.maxVideoDurationSec
  );

  const isCustomOffer = ['custom_standard', 'custom_midroll'].includes(offerMode) && Boolean(bannerOverride);
  const usePlayerokOffer =
    isCustomOffer ||
    (!bannerOverride && String(offerMode || '').startsWith('playerok') && isPlayerokReady());

  if (['playerok_midroll', 'playerok_standard'].includes(offerMode) && !isPlayerokReady()) {
    throw new Error('Не найдены рекламные файлы Playerok');
  }
  const playerokDecision = usePlayerokOffer
    ? decidePlayerokBanner(duration, offerMode, isCustomOffer ? bannerOverride : null)
    : null;

  const standardLayout = getStandardLayout(tpl.mode, playerokDecision, above);
  if (standardLayout) {
    tpl.topCircle = { ...tpl.topCircle, y: standardLayout.circleY };
    tpl.bottomCircle = { ...tpl.bottomCircle, ...standardLayout.rings };
  }

  let blurZones = [];
  if (effectiveBlurMode !== 'none' && Array.isArray(tpl.blurZones) && tpl.blurZones.length) {
    blurZones.push(...normalizeRelativeZones(tpl.blurZones, meta.width, meta.height));
  }
  if (effectiveBlurMode === 'auto') {
    const autoZones = await detectWatermarkZones(inputPath, meta, tightEndSec);
    if (startTrimSec > 0) {
      for (const z of autoZones) {
        if (z.startSec != null) z.startSec = Math.max(0, z.startSec - startTrimSec);
        if (z.endSec != null) z.endSec = Math.max(0, z.endSec - startTrimSec);
        if (Array.isArray(z.timeWindows)) {
          z.timeWindows = z.timeWindows
            .map((tw) => ({
              startSec: Math.max(0, Number(tw.startSec) - startTrimSec),
              endSec: Math.max(0, Number(tw.endSec) - startTrimSec),
            }))
            .filter((tw) => tw.endSec > tw.startSec + 0.05);
        }
      }
    }
    blurZones.push(...autoZones);
  }

  // If offerMode === 'none', skip all banners (e.g. clean YouTube Shorts without banners)
  // If Playerok offer handles the banner (standard looped or midroll freeze-frame), skip static PNG banner
  const bannerPath =
    offerMode === 'none'
      ? null
      : playerokDecision
        ? null
        : (bannerOverride || pickBanner(tpl.banner?.source));
  const bgPath = backgroundOverride || resolveBackground(tpl.background);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const baseRenderPath = playerokDecision ? `${outputPath}.base.mp4` : outputPath;

  const inputs = [];
  const filters = [];

  // Input 0: source video (with dead-air start trim applied when detected)
  if (startTrimSec > 0) {
    inputs.push('-ss', startTrimSec.toFixed(3));
  }
  inputs.push('-i', inputPath);
  let nextIdx = 1;

  const bgBlurNum = Math.max(0, Math.min(100, Number(backgroundBlurPct) || 0));
  const bgBlurFilter = bgBlurNum > 0 ? `,gblur=sigma=${Math.max(4, Math.round(bgBlurNum * 0.45))}` : '';

  // Optional background input for custom_bg / square_cut / circle_cut / satisfying_split / triple_circle / rounded_card / yt_reaction
  let bgIdx = null;
  if (
    tpl.mode === 'square_cut' ||
    tpl.mode === 'circle_cut' ||
    tpl.mode === 'custom_bg' ||
    tpl.mode === 'satisfying_split' ||
    tpl.mode === 'triple_circle' ||
    tpl.mode === 'triple_square' ||
    tpl.mode === 'yt_reaction' ||
    tpl.mode === 'yt_reaction_square' ||
    tpl.mode === 'rounded_card'
  ) {
    if (bgPath) {
      if (isAnimatedAsset(bgPath)) {
        // Skip first 2s of animated background so frame 0 (Instagram cover) is NEVER black!
        inputs.push('-stream_loop', '-1', '-ss', '2.0', '-i', bgPath);
      } else {
        inputs.push('-loop', '1', '-t', String(duration), '-i', bgPath);
      }
      bgIdx = nextIdx++;
    }
  }

  // Optional rounded-rect mask for rounded_card (@chamel1x / @wwpixd style)
  let rrectMaskIdx = null;
  if (tpl.mode === 'rounded_card') {
    const cw = makeEven(tpl.card?.width || 960);
    const ch = makeEven(tpl.card?.height || 1080);
    const cr = Math.round(tpl.card?.radius ?? 90);
    const rrectPath = await ensureRoundedRectMask(cw, ch, cr);
    inputs.push('-loop', '1', '-t', String(duration), '-i', rrectPath);
    rrectMaskIdx = nextIdx++;
  }

  // Pre-compute smart donor crop (including 3-channel RGB donor circle alignment & Vision Auto-Frame)
  // BEFORE allocating topMaskPath so Vision can auto-upgrade triple_circle -> triple_square when corners hold subtitles/faces!
  const needsSmartCrop =
    tpl.mode === 'rounded_card' ||
    tpl.mode === 'triple_circle' ||
    tpl.mode === 'triple_square' ||
    tpl.mode === 'yt_reaction' ||
    tpl.mode === 'yt_reaction_square' ||
    tpl.mode === 'satisfying_split';
  const precomputedSmartCrop = needsSmartCrop
    ? await detectActiveVideoCrop(inputPath, meta, cropRegion)
    : null;

  if (precomputedSmartCrop?.rejectUnremovableBanner) {
    throw new Error(`SKIP_BAD_DONOR: ${precomputedSmartCrop.reason || 'чужой баннер перекрывает кадр'}`);
  }

  let effectiveTemplateId = tpl.id;
  if (tpl.mode === 'triple_circle' && cropRegion === 'auto' && precomputedSmartCrop?.preferSquare) {
    tpl.mode = 'triple_square';
    tpl.topCircle = { ...tpl.topCircle, radius: 56 };
    effectiveTemplateId = 'triple_square';
  }

  // Optional secondary video (e.g. neutral rings in bottom circle) + masks for triple_circle / yt_reaction
  let secIdx = null;
  let topMaskIdx = null;
  let botMaskIdx = null;
  if (
    tpl.mode === 'triple_circle' ||
    tpl.mode === 'triple_square' ||
    tpl.mode === 'yt_reaction' ||
    tpl.mode === 'yt_reaction_square'
  ) {
    const secPath = ringsEnabled ? resolveBackground(tpl.secondaryVideo || 'rings_rotate') : null;
    if (secPath) {
      if (isAnimatedAsset(secPath)) {
        inputs.push('-stream_loop', '-1', '-i', secPath);
      } else {
        inputs.push('-loop', '1', '-t', String(duration), '-i', secPath);
      }
      secIdx = nextIdx++;
    }
    const topD = makeEven(tpl.topCircle?.diameter || 840);
    const botD = makeEven(tpl.bottomCircle?.diameter || 410);
    const isSquareShape = tpl.mode === 'triple_square' || tpl.mode === 'yt_reaction_square';
    const topMaskPath = isSquareShape
      ? await ensureRoundedRectMask(topD, topD, Math.round(tpl.topCircle?.radius ?? 40))
      : await ensureCircleMask(topD);
    inputs.push('-loop', '1', '-t', String(duration), '-i', topMaskPath);
    topMaskIdx = nextIdx++;
    if (secIdx !== null) {
      const botMaskPath = await ensureCircleMask(botD);
      inputs.push('-loop', '1', '-t', String(duration), '-i', botMaskPath);
      botMaskIdx = nextIdx++;
    }
  }

  // Optional single-shot continuous 34s master reaction clip (with native lip-synced audio!) for yt_reaction
  let reactMasterIdx = null;
  let ytReactionPunchlineSec = null;
  if (tpl.mode === 'yt_reaction' || tpl.mode === 'yt_reaction_square') {
    ytReactionPunchlineSec = await detectPunchlineSecond(inputPath, duration, meta.hasAudio);
    const masterPath = path.isAbsolute(tpl.reactionMaster || '')
      ? tpl.reactionMaster
      : path.resolve(ROOT_DIR, tpl.reactionMaster || 'assets/backgrounds/reactions/master_water_1.mp4');
    const masterDur = 33.8;
    const laughAt = Number(tpl.reactionLaughAtSec ?? 18.5);
    const maxSafeStart = Math.max(0, masterDur - duration - 0.2);
    const startOffset = Math.max(0, Math.min(maxSafeStart, laughAt - ytReactionPunchlineSec));
    if (fs.existsSync(masterPath)) {
      inputs.push('-ss', startOffset.toFixed(2), '-i', masterPath);
      reactMasterIdx = nextIdx++;
    }
  }

  // Optional circle mask input for circle_cut
  let maskIdx = null;
  if (tpl.mode === 'circle_cut') {
    const diameter = makeEven(tpl.videoBox?.diameter || 900);
    const maskPath = await ensureCircleMask(diameter);
    inputs.push('-loop', '1', '-t', String(duration), '-i', maskPath);
    maskIdx = nextIdx++;
  }

  // Optional banner input
  let bannerIdx = null;
  if (bannerPath) {
    if (isAnimatedAsset(bannerPath)) {
      inputs.push('-stream_loop', '-1', '-i', bannerPath);
    } else {
      inputs.push('-i', bannerPath);
    }
    bannerIdx = nextIdx++;
  }

  // Optional silent audio input if source has no audio track
  let silentAudioIdx = null;
  if (!meta.hasAudio) {
    inputs.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    silentAudioIdx = nextIdx++;
  }

  const uniquifyFilter = CONFIG.enableUniquify
    ? ',eq=brightness=0.01:contrast=1.015:saturation=1.02'
    : '';

  const viewport = visibleBox(meta, precomputedSmartCrop, tpl.mode);
  if (effectiveBlurMode === 'auto') {
    blurZones = safeBlur(blurZones, viewport);
  } else if (effectiveBlurMode !== 'none' && PRESET_BLUR_ZONES[effectiveBlurMode]?.zones) {
    // A user picks a location on the visible video, not on the original donor canvas.
    const manual = normalizeRelativeZones(
      PRESET_BLUR_ZONES[effectiveBlurMode].zones, viewport.cropW, viewport.cropH
    );
    blurZones.push(...manual.map(z => ({
      ...z, x: z.x + viewport.cropX, y: z.y + viewport.cropY,
    })));
  }
  // Apply watermark blur patches on the source stream BEFORE cropping/scaling
  let srcLabel = '0:v';
  if (blurZones.length > 0) {
    let cur = '0:v';
    for (let i = 0; i < blurZones.length; i++) {
      const z = blurZones[i];
      const bw = makeEven(Math.min(meta.width - z.x, Math.max(16, z.w)));
      const bh = makeEven(Math.min(meta.height - z.y, Math.max(16, z.h)));
      const bx = Math.max(0, Math.min(meta.width - bw, Math.round(z.x)));
      const by = Math.max(0, Math.min(meta.height - bh, Math.round(z.y)));
      // Keep boxblur radius strictly valid for yuv420p chroma planes
      const radius = Math.max(2, Math.min(18, Math.floor(Math.min(bw, bh) / 5)));
      const next = `vblur_${i}`;
      let enableOpt = '';
      if (Array.isArray(z.timeWindows) && z.timeWindows.length > 0) {
        const expr = z.timeWindows
          .map((tw) => `between(t,${Number(tw.startSec).toFixed(2)},${Number(tw.endSec).toFixed(2)})`)
          .join('+');
        enableOpt = `:enable='${expr}'`;
      } else {
        const hasTimeWindow =
          z.startSec != null &&
          z.endSec != null &&
          (z.startSec > 0.25 || z.endSec < duration - 0.5);
        enableOpt = hasTimeWindow
          ? `:enable='between(t,${Number(z.startSec).toFixed(2)},${Number(z.endSec).toFixed(2)})'`
          : '';
      }
      filters.push(
        `[${cur}]split=2[bm_${i}][bp_${i}];[bp_${i}]crop=${bw}:${bh}:${bx}:${by},boxblur=${radius}:2[bb_${i}];[bm_${i}][bb_${i}]overlay=${bx}:${by}${enableOpt}[${next}]`
      );
      cur = next;
    }
    srcLabel = cur;
  }

  let composedLabel = 'comp';

  // Frame 0 is the bare background. Switch every layer on together at frame 1.
  const afterCover = ":enable='gt(n,0)'";

  if (tpl.mode === 'rounded_card') {
    const cw = makeEven(tpl.card?.width || 960);
    const ch = makeEven(tpl.card?.height || 1080);
    const cy = Math.round(tpl.card?.y ?? 500);

    // 1. Clean aesthetic background on frame 0 (Minecraft sunset / road)
    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH}${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    // 2. Rounded-corner card with auto-cropped donor clip (preserves heads & top text, strips donor reactions!)
    const smartCrop = precomputedSmartCrop;
    const trimFilter = smartCrop
      ? `,crop=${smartCrop.cropW}:${smartCrop.cropH}:${smartCrop.cropX}:${smartCrop.cropY}`
      : '';

    filters.push(
      `[${srcLabel}]fps=${outFps}${trimFilter},scale=${cw}:${ch}:force_original_aspect_ratio=increase,crop=${cw}:${ch}${uniquifyFilter},format=rgba,setsar=1[card_raw]`
    );
    filters.push(`[${rrectMaskIdx}:v]format=gray,fps=${outFps},setsar=1[rmask]`);
    filters.push(`[card_raw][rmask]alphamerge[card_rounded]`);
    filters.push(`[bg][card_rounded]overlay=x=(W-w)/2:y=${cy}:shortest=1${afterCover}[${composedLabel}]`);
  } else if (tpl.mode === 'sketch_clean') {
    // Full-screen 9:16 vertical sketch (presentation Niша #3 style):
    // Clean slight zoom (1.04x) + subtle color uniquification + OCR watermark blur + Playerok banner/midroll
    const zoom = Math.max(1.0, Math.min(1.15, Number(tpl.zoom ?? 1.04)));
    const zW = makeEven(outW * zoom);
    const zH = makeEven(outH * zoom);

    filters.push(
      `[${srcLabel}]fps=${outFps},scale=${zW}:${zH}:force_original_aspect_ratio=increase,crop=${outW}:${outH}${uniquifyFilter},setsar=1[${composedLabel}]`
    );
  } else if (tpl.mode === 'triple_circle' || tpl.mode === 'triple_square') {
    const topD = makeEven(tpl.topCircle?.diameter || 920);
    const topY = Math.round(tpl.topCircle?.y ?? 340);
    const botD = makeEven(tpl.bottomCircle?.diameter || 430);
    const botY = Math.round(tpl.bottomCircle?.y ?? 1390);

    // 1. Clean full-screen aesthetic background (Minecraft sunset / road / parkour) — pure on frame 0!
    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},eq=brightness=-0.06:saturation=0.95${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    // 2. Large top-center circle: smart auto-cropped donor clip (auto-strips donor split-screen reactions!)
    // For full-frame 9:16 videos (no donor circle/split), anchor square crop to upper-middle third (34%)
    // so actors' faces/heads are ALWAYS framed cleanly in the center of the circle!
    const smartCrop = precomputedSmartCrop;
    const trimFilter = smartCrop
      ? `,crop=${smartCrop.cropW}:${smartCrop.cropH}:${smartCrop.cropX}:${smartCrop.cropY}`
      : meta.height > meta.width * 1.15
        ? `,crop=${meta.width}:${makeEven(meta.width)}:0:${Math.round((meta.height - meta.width) * 0.34)}`
        : '';

    filters.push(
      `[${srcLabel}]fps=${outFps}${trimFilter},scale=${topD}:${topD}:force_original_aspect_ratio=increase,crop=${topD}:${topD}${uniquifyFilter},format=rgba,setsar=1[top_sq]`
    );
    filters.push(`[${topMaskIdx}:v]format=gray,fps=${outFps},setsar=1[tmask]`);
    filters.push(`[top_sq][tmask]alphamerge[top_circle]`);
    filters.push(`[bg][top_circle]overlay=x=(W-w)/2:y=${topY}:shortest=1${afterCover}[stage1]`);

    // 3. Compact semi-transparent bottom rings (@lampa.krugi style: black keyed out, background shines through!)
    if (secIdx !== null) {
      filters.push(
        `[${secIdx}:v]fps=${outFps},scale=${botD}:${botD}:force_original_aspect_ratio=increase,crop=${botD}:${botD},eq=saturation=0.70,format=rgba,colorkey=0x000000:0.20:0.12,colorchannelmixer=aa=0.80,setsar=1[bot_sq]`
      );
      filters.push(`[${botMaskIdx}:v]format=gray,fps=${outFps},setsar=1[bmask]`);
      filters.push(`[bot_sq][bmask]alphamerge[bot_circle]`);
      filters.push(`[stage1][bot_circle]overlay=x=(W-w)/2:y=${botY}:shortest=1${afterCover}[${composedLabel}]`);
    } else {
      filters.push(`[stage1]copy[${composedLabel}]`);
    }
  } else if (tpl.mode === 'yt_reaction' || tpl.mode === 'yt_reaction_square') {
    // Unified brand layout for YouTube Reaction:
    // 1. User's chosen full-screen background (with user's blur %)
    // 2. Top strip (430px): continuous 1.0x lip-synced reaction clip
    // 3. Center consistent circle/square (860px at y=465): clean auto-cropped donor clip (zero donor bg bleed!)
    // 4. Bottom rotating rings (410px at y=1480) + contextual yellow hook text + optional banner!
    const topH = makeEven(tpl.topHeight || 430);
    const topD = makeEven(tpl.topCircle?.diameter || 860);
    const topY = Math.round(tpl.topCircle?.y ?? 465);
    const botD = makeEven(tpl.bottomCircle?.diameter || 410);
    const botY = Math.round(tpl.bottomCircle?.y ?? 1480);

    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},eq=brightness=-0.06:saturation=0.95${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    if (reactMasterIdx !== null) {
      filters.push(
        `[${reactMasterIdx}:v]fps=${outFps},scale=${outW}:${topH}:force_original_aspect_ratio=increase,crop=${outW}:${topH},tpad=stop_mode=clone:stop_duration=30,setsar=1[top_react]`
      );
      filters.push(`[bg][top_react]overlay=x=0:y=0:shortest=1${afterCover}[stage_react]`);
    } else {
      filters.push(`[bg]copy[stage_react]`);
    }

    const smartCrop = precomputedSmartCrop;
    const trimFilter = smartCrop
      ? `,crop=${smartCrop.cropW}:${smartCrop.cropH}:${smartCrop.cropX}:${smartCrop.cropY}`
      : meta.height > meta.width * 1.15
        ? `,crop=${meta.width}:${makeEven(meta.width)}:0:${Math.round((meta.height - meta.width) * 0.34)}`
        : '';

    filters.push(
      `[${srcLabel}]fps=${outFps}${trimFilter},scale=${topD}:${topD}:force_original_aspect_ratio=increase,crop=${topD}:${topD}${uniquifyFilter},format=rgba,setsar=1[top_sq]`
    );
    filters.push(`[${topMaskIdx}:v]format=gray,fps=${outFps},setsar=1[tmask]`);
    filters.push(`[top_sq][tmask]alphamerge[top_circle]`);
    filters.push(`[stage_react][top_circle]overlay=x=(W-w)/2:y=${topY}:shortest=1${afterCover}[stage1]`);

    if (secIdx !== null) {
      filters.push(
        `[${secIdx}:v]fps=${outFps},scale=${botD}:${botD}:force_original_aspect_ratio=increase,crop=${botD}:${botD},eq=saturation=0.70,format=rgba,colorkey=0x000000:0.20:0.12,colorchannelmixer=aa=0.80,setsar=1[bot_sq]`
      );
      filters.push(`[${botMaskIdx}:v]format=gray,fps=${outFps},setsar=1[bmask]`);
      filters.push(`[bot_sq][bmask]alphamerge[bot_circle]`);
      filters.push(`[stage1][bot_circle]overlay=x=(W-w)/2:y=${botY}:shortest=1${afterCover}[${composedLabel}]`);
    } else {
      filters.push(`[stage1]copy[${composedLabel}]`);
    }
  } else if (tpl.mode === 'satisfying_split') {
    // True 50/50 split-screen:
    // Top half (1080x960): auto-cropped active donor video (zero black bars, zero emoji strips!)
    // Bottom half (1080x960): live satisfying physics clip (bouncing ball breaking rings / parkour)
    const topH = makeEven(tpl.videoBox?.topHeight || 960);
    const botH = outH - topH;

    const smartCrop = precomputedSmartCrop;
    let trimFilter = '';
    if (smartCrop) {
      trimFilter = `,crop=${smartCrop.cropW}:${smartCrop.cropH}:${smartCrop.cropX}:${smartCrop.cropY}`;
    } else if (meta.height > meta.width * 1.4) {
      trimFilter = `,crop=${meta.width}:${makeEven(meta.height * 0.60)}:0:${Math.round(meta.height * 0.20)}`;
    }

    filters.push(
      `[${srcLabel}]fps=${outFps}${trimFilter},scale=${outW}:${topH}:force_original_aspect_ratio=increase,crop=${outW}:${topH}${uniquifyFilter},setsar=1[top_vid]`
    );

    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]fps=${outFps},scale=${outW}:${botH}:force_original_aspect_ratio=increase,crop=${outW}:${botH},setsar=1[bot_vid]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${botH}:r=${outFps}:d=${duration}[bot_vid]`);
    }

    filters.push(`[top_vid][bot_vid]vstack=inputs=2:shortest=1[${composedLabel}]`);
  } else if (tpl.mode === 'blur_bg') {
    const sigma = Number(tpl.blurSigma ?? 28);
    const fastSigma = Math.max(2, Number((sigma / 4).toFixed(1)));
    const darken = Number(tpl.bgDarken ?? -0.18);
    const maxW = makeEven(tpl.videoBox?.maxWidth || 1040);
    const maxH = makeEven(tpl.videoBox?.maxHeight || 1280);
    const boxY = Math.round(tpl.videoBox?.y ?? 170);

    // Downscale 4x before gblur, then upscale back: visually identical smooth blur, ~6x faster!
    const blurW = makeEven(outW / 4);
    const blurH = makeEven(outH / 4);

    filters.push(`[${srcLabel}]fps=${outFps},split=2[bg_raw][fg_raw]`);
    filters.push(
      `[bg_raw]scale=${blurW}:${blurH}:force_original_aspect_ratio=increase,crop=${blurW}:${blurH},gblur=sigma=${fastSigma},eq=brightness=${darken},scale=${outW}:${outH}:flags=fast_bilinear,setsar=1[bg]`
    );
    filters.push(
      `[fg_raw]scale=w=${maxW}:h=${maxH}:force_original_aspect_ratio=decrease${uniquifyFilter},setsar=1[fg]`
    );
    filters.push(
      `[bg][fg]overlay=x=(W-w)/2:y=${boxY}+(${maxH}-h)/2${afterCover}[${composedLabel}]`
    );
  } else if (tpl.mode === 'square_cut') {
    const boxSize = makeEven(tpl.videoBox?.size || 980);
    const boxY = Math.round(tpl.videoBox?.y ?? 290);
    const { cropW, cropH, cropX, cropY } = computeCrop(meta.width, meta.height, tpl.crop);

    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},fps=${outFps}${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    filters.push(
      `[${srcLabel}]fps=${outFps},crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${boxSize}:${boxSize}${uniquifyFilter},setsar=1[fg]`
    );
    filters.push(`[bg][fg]overlay=x=(W-w)/2:y=${boxY}:shortest=1${afterCover}[${composedLabel}]`);
  } else if (tpl.mode === 'circle_cut') {
    const diameter = makeEven(tpl.videoBox?.diameter || 900);
    const boxY = Math.round(tpl.videoBox?.y ?? 320);
    const { cropW, cropH, cropX, cropY } = computeCrop(meta.width, meta.height, tpl.crop);

    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},fps=${outFps}${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    filters.push(
      `[${srcLabel}]fps=${outFps},crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${diameter}:${diameter}${uniquifyFilter},format=rgba,setsar=1[fg_sq]`
    );
    filters.push(`[${maskIdx}:v]format=gray,fps=${outFps},setsar=1[cmask]`);
    filters.push(`[fg_sq][cmask]alphamerge[fg_circle]`);
    filters.push(`[bg][fg_circle]overlay=x=(W-w)/2:y=${boxY}:shortest=1${afterCover}[${composedLabel}]`);
  } else if (tpl.mode === 'cover_banner') {
    const cover = tpl.coverZone || {};
    const coverStep = cover.enabled
      ? `,drawbox=x=0:y=${Math.round(cover.y ?? 1480)}:w=${outW}:h=${Math.round(cover.height ?? 440)}:color=${cover.color || '0x0B0F1A@0.96'}:t=fill${afterCover}`
      : '';

    filters.push(
      `[${srcLabel}]fps=${outFps},scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH}${uniquifyFilter}${coverStep},setsar=1[${composedLabel}]`
    );
  } else {
    // custom_bg (clean_source)
    const maxW = makeEven(tpl.videoBox?.maxWidth || 1000);
    const maxH = makeEven(tpl.videoBox?.maxHeight || 1240);
    const boxY = Math.round(tpl.videoBox?.y ?? 190);

    if (bgIdx !== null) {
      filters.push(
        `[${bgIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},fps=${outFps}${bgBlurFilter},setsar=1[bg]`
      );
    } else {
      filters.push(`color=c=#0D111A:s=${outW}x${outH}:r=${outFps}:d=${duration}[bg]`);
    }

    filters.push(
      `[${srcLabel}]fps=${outFps},scale=w=${maxW}:h=${maxH}:force_original_aspect_ratio=decrease${uniquifyFilter},setsar=1[fg]`
    );
    filters.push(
      `[bg][fg]overlay=x=(W-w)/2:y=${boxY}+(${maxH}-h)/2:shortest=1${afterCover}[${composedLabel}]`
    );
  }

  let finalVideoLabel = composedLabel;
  const textFiles = [];

  // Profiles choose a position. The hook itself is generated for each clip.
  if (
    !suppressHook &&
    (tpl.mode === 'triple_circle' ||
      tpl.mode === 'triple_square' ||
      tpl.mode === 'yt_reaction' ||
      tpl.mode === 'yt_reaction_square' ||
      tpl.mode === 'rounded_card')
  ) {
    const hookLines = await pickContextualHookLinesAsync(caption, sourceId, inputPath, duration);
    const fontPath = findBoldFontPath();
    if (hookLines.length && fontPath) {
      let baseY;
      let fontSize;
      let lineStep;
      if (tpl.mode === 'yt_reaction' || tpl.mode === 'yt_reaction_square') {
        // Locked band between circle bottom (1325) and rings top (1480)
        fontSize = hookLines.length > 1 ? 50 : 58;
        lineStep = 58;
        baseY = hookLines.length > 1 ? 1344 : 1372;
      } else if (above) {
        fontSize = hookLines.length > 1 ? 52 : 64;
        lineStep = 60;
        baseY = standardLayout
          ? (hookLines.length > 1 ? 26 : 80)
          : (hookLines.length > 1 ? 110 : 166);
      } else if (supportsPosition) {
        fontSize = hookLines.length > 1 ? 54 : 62;
        lineStep = 64;
        const bandTop = tpl.topCircle.y + tpl.topCircle.diameter;
        const textHeight = fontSize + (hookLines.length - 1) * lineStep;
        baseY = Math.round((bandTop + tpl.bottomCircle.y - textHeight) / 2);
      } else {
        // Keep below TikTok's top search bar (~y=95..185) and cleanly above the circle (y=340)
        baseY = tpl.mode === 'rounded_card' ? 220 : hookLines.length > 1 ? 190 : 225;
        fontSize = hookLines.length > 1 ? 58 : 68;
        lineStep = 70;
      }
      if (supportsPosition) {
        const longest = Math.max(...hookLines.map(line => [...line].reduce((width, c) =>
          width + (/[ШЩЮЖФЫМДW@%]/iu.test(c) ? 1.22 : /[ .,!il]/.test(c) ? 0.4 : 0.88), 0)));
        fontSize = Math.min(fontSize, Math.floor(outW * 0.87 / longest));
      }
      const drawChain = hookLines
        .slice(0, 2)
        .map((line, idx) => {
          // Keep arbitrary user text out of the FFmpeg filter expression.
          const file = `${outputPath}.line${idx}.txt`;
          textFiles.push({ file, line });
          const textPath = file.replace(/\\/g, '/').replace(/:/g, '\\:');
          const yPos = baseY + idx * lineStep;
          return `drawtext=fontfile='${fontPath}':expansion=none:textfile='${textPath}':fontcolor=#FFE84A:fontsize=${fontSize}:borderw=7:bordercolor=black:shadowx=3:shadowy=4:shadowcolor=black@0.75:x=(w-text_w)/2:y=${yPos}${afterCover}`;
        })
        .join(',');
      // setpts=PTS-STARTPTS guarantees t starts at 0.0 even when bg had -ss 2.0 + -stream_loop -1!
      filters.push(`[${finalVideoLabel}]setpts=PTS-STARTPTS,${drawChain}[vhook]`);
      finalVideoLabel = 'vhook';
    }
  }

  if (bannerIdx !== null) {
    const bannerW = makeEven(tpl.banner?.width || 960);
    const bannerY = above ? '1180+(330-h)/2' : Math.round(tpl.banner?.y ?? 1540);
    const scaleBanner = above ? `${bannerW}:320:force_original_aspect_ratio=decrease` : `${bannerW}:-1`;
    const shortestFlag = isAnimatedAsset(bannerPath) ? ':shortest=1' : '';

    filters.push(`[${bannerIdx}:v]scale=${scaleBanner},setsar=1[bnr]`);
    filters.push(`[${finalVideoLabel}][bnr]overlay=x=(W-w)/2:y=${bannerY}${shortestFlag}${afterCover}[vout]`);
    finalVideoLabel = 'vout';
  }

  let audioMap = meta.hasAudio ? '0:a:0' : `${silentAudioIdx}:a:0`;
  if ((tpl.mode === 'yt_reaction' || tpl.mode === 'yt_reaction_square') && reactMasterIdx !== null) {
    // 100% frame-accurate lip-synced audio from master_water_1: muted while holding water, fades in at punchline!
    const pSec = Number((ytReactionPunchlineSec || duration * 0.55).toFixed(2));
    filters.push(
      `[${reactMasterIdx}:a]volume='if(lt(t,${pSec}),0,min(1,(t-${pSec})/0.3))':eval=frame[rsfx]`
    );
    filters.push(`[${audioMap}]volume=0.88[orig_a]`);
    filters.push(`[orig_a][rsfx]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`);
    audioMap = '[aout]';
  }
  if (meta.hasAudio || audioMap === '[aout]') {
    const rawAudioRef = audioMap.startsWith('[') ? audioMap : `[${audioMap}]`;
    filters.push(
      `${rawAudioRef}highpass=f=45,loudnorm=I=-14:TP=-1.0:LRA=11,aresample=48000,atrim=0:${duration.toFixed(3)},asetpts=PTS-STARTPTS[amaster]`
    );
    audioMap = '[amaster]';
  }

  // Keep final file safely under Telegram's 50 MB sendVideo limit (~42 MB ceiling).
  // When playerokDecision follows in pass 2, render baseRenderPath as a visually lossless CRF 15 intermediate
  // so zero multi-generation compression artifacts accumulate.
  const isIntermediateBase = Boolean(playerokDecision);
  const maxVideoKbps = isIntermediateBase
    ? 16000
    : Math.min(9500, Math.max(850, Math.floor((42 * 8192) / Math.max(8, duration)) - 200));
  const targetCrf = isIntermediateBase
    ? 15
    : Math.min(18, Number(CONFIG.ffmpegCrf) || 18);
  const args = [
    '-y',
    ...inputs,
    '-filter_complex', filters.join(';'),
    '-map', `[${finalVideoLabel}]`,
    '-map', audioMap,
    '-t', String(duration.toFixed(2)),
    '-threads', '2',
    '-c:v', 'libx264',
    '-preset', CONFIG.ffmpegPreset,
    '-crf', String(targetCrf),
    '-maxrate', `${maxVideoKbps}k`,
    '-bufsize', `${maxVideoKbps * 2}k`,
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
    baseRenderPath,
  ];

  try {
    for (const { file, line } of textFiles) fs.writeFileSync(file, line, 'utf8');
    await runFfmpeg(args);
  } finally {
    for (const { file } of textFiles) fs.rmSync(file, { force: true });
  }

  if (playerokDecision) {
    try {
      let finalDuration = duration;
      if (playerokDecision.mode === 'midroll') {
        const midRes = await applyPlayerokMidroll({
          baseVideoPath: baseRenderPath,
          midrollPath: playerokDecision.bannerPath,
          insertAt: playerokDecision.insertAt,
          outputPath,
          outW,
          outH,
          outFps,
        });
        finalDuration = midRes.duration;
      } else {
        const stdRes = await applyPlayerokStandardOverlay({
          baseVideoPath: baseRenderPath,
          standardPath: playerokDecision.bannerPath,
          outputPath,
          ...(standardLayout?.overlay ?? {
            bannerWidth: tpl.playerokStandardWidth ?? 780,
            bannerY: above ? 1180 : tpl.playerokStandardY ?? 85,
            slotHeight: supportsPosition ? (above ? 330 : 340) : null,
            fadeIn: false,
          }),
          outW,
          outH,
          outFps,
        });
        finalDuration = stdRes.duration;
      }

      return {
        outputPath,
        templateId: effectiveTemplateId,
        bannerPath: playerokDecision.bannerPath,
        duration: finalDuration,
        width: outW,
        height: outH,
        blurZonesCount: blurZones.length,
        blurMode: effectiveBlurMode,
        offerMode: playerokDecision.mode,
        offerReason: playerokDecision.reason,
        insertAt: playerokDecision.insertAt,
      };
    } finally {
      if (fs.existsSync(baseRenderPath)) {
        try {
          fs.unlinkSync(baseRenderPath);
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    outputPath,
    templateId: effectiveTemplateId,
    bannerPath,
    duration,
    width: outW,
    height: outH,
    blurZonesCount: blurZones.length,
    blurMode: effectiveBlurMode,
    offerMode: null,
    offerReason: '',
    insertAt: null,
  };
}
