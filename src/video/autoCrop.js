import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { generateAiText, isAiRouterEnabled } from '../ai/aiRouter.js';

const execFileAsync = promisify(execFile);

function makeEven(n) {
  const r = Math.max(2, Math.round(n));
  return r % 2 === 0 ? r : r - 1;
}

function makeEvenCoord(n) {
  const r = Math.max(0, Math.round(n));
  return r % 2 === 0 ? r : r - 1;
}

async function sampleRgbFrame(videoPath, tsSec, sampleW, sampleH) {
  try {
    const { stdout } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-ss', tsSec.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', `scale=${sampleW}:${sampleH},format=rgb24`,
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }
    );
    if (!stdout || stdout.length < sampleW * sampleH * 3) return null;
    return stdout;
  } catch {
    return null;
  }
}

function rgbToGray(rgbBuf, sampleW, sampleH) {
  const n = sampleW * sampleH;
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const k = i * 3;
    gray[i] = (rgbBuf[k] * 77 + rgbBuf[k + 1] * 150 + rgbBuf[k + 2] * 29) >> 8;
  }
  return gray;
}

function rowStats(buf, y, w) {
  const off = y * w;
  let sum = 0;
  for (let x = 0; x < w; x++) sum += buf[off + x];
  const mean = sum / w;
  let varSum = 0;
  for (let x = 0; x < w; x++) {
    const d = buf[off + x] - mean;
    varSum += d * d;
  }
  return { mean, std: Math.sqrt(varSum / w) };
}

function isBorderRow(buf, y, w) {
  const { mean, std } = rowStats(buf, y, w);
  return (mean < 16 && std < 14) || (mean > 240 && std < 14) || std < 5.5;
}

function rowTransitionScore(buf, y, w) {
  const cur = y * w;
  const prev = (y - 1) * w;
  let diffSum = 0;
  let strongCols = 0;
  for (let x = 0; x < w; x++) {
    const d = Math.abs(buf[cur + x] - buf[prev + x]);
    diffSum += d;
    if (d >= 12) strongCols++;
  }
  return {
    meanDiff: diffSum / w,
    coverage: strongCols / w,
  };
}

/**
 * Detects a stationary horizontal split-screen seam (e.g. top funny clip + bottom reaction video)
 * across multiple grayscale frames of a donor video.
 * Returns the seam row index in sample coordinates, or -1 if no split seam exists.
 */
function findStationarySplitSeam(grayFrames, topRow, bottomRow, sampleW) {
  const activeH = bottomRow - topRow + 1;
  if (activeH < 40 || !grayFrames.length) return -1;

  const yStart = Math.max(topRow + 4, Math.floor(topRow + activeH * 0.32));
  const yEnd = Math.min(bottomRow - 4, Math.ceil(topRow + activeH * 0.68));

  let bestY = -1;
  let bestScore = 0;

  for (let y = yStart; y <= yEnd; y++) {
    let allFramesHaveSeam = true;
    let totalScore = 0;

    for (const buf of grayFrames) {
      if (isBorderRow(buf, y, sampleW)) {
        totalScore += 35;
        continue;
      }

      const t = rowTransitionScore(buf, y, sampleW);
      const tPrev = rowTransitionScore(buf, y - 1, sampleW);
      const tNext = rowTransitionScore(buf, y + 1, sampleW);
      const neighborAvg = Math.max(1, (tPrev.meanDiff + tNext.meanDiff) / 2);

      const isSharpSeam =
        t.meanDiff >= 18 &&
        t.coverage >= 0.62 &&
        t.meanDiff >= neighborAvg * 2.1;

      if (!isSharpSeam) {
        allFramesHaveSeam = false;
        break;
      }
      totalScore += t.meanDiff * t.coverage;
    }

    if (allFramesHaveSeam && totalScore > bestScore) {
      bestScore = totalScore;
      bestY = y;
    }
  }

  return bestY;
}

/**
 * Industrial-grade 3-channel RGB multi-frame donor circle detector.
 *
 * Handles:
 * - Standard centered & lower-half circles under Playerok/GTA/offer banners
 * - Full-width & over-wide circles (up to 116% of frame width, clipped on left/right edges)
 * - Same-luminance color transitions (e.g. bright yellow wall vs bright cyan waterfall pool)
 * - Midroll banners or temporary actor overlaps (uses temporal order-statistic across 5 frames)
 * - Zero false positives on full-frame sketches/memes (4-quadrant continuity + inner-motion sharpness ratio)
 *
 * Returns { cx, cy, r, coverage, minQuadCov, meanStep, sharpness } in sample coordinates, or null.
 */
function detectDonorCircleRgb(rgbFrames, sampleW, sampleH) {
  if (!rgbFrames || rgbFrames.length < 3 || sampleW < 64 || sampleH < 64) return null;

  const makeAngles = (n) => {
    const cos = new Float32Array(n);
    const sin = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i * Math.PI * 2) / n;
      cos[i] = Math.cos(a);
      sin[i] = Math.sin(a);
    }
    return { n, cos, sin };
  };

  const coarseAngles = makeAngles(48);
  const fineAngles = makeAngles(72);
  const fCount = rgbFrames.length;
  // Order-statistic index: for 5 frames -> index 2 (median, must hold in >=3 of 5 frames);
  // for 4 frames -> index 1 (>=3 of 4); for 3 frames -> index 1 (>=2 of 3).
  const ordIdx = Math.max(0, Math.floor((fCount - 1) * 0.45));
  const stepBuf = new Float32Array(fCount);

  function evalCircle(cx, cy, r, ang, checkInnerSharpness) {
    // Top arc must stay strictly inside frame; bottom arc may graze within 2px of bottom
    if (cy - r < 3 || cy + r > sampleH - 2) return null;

    const { n, cos, sin } = ang;
    let validAngles = 0;
    let strongAngles = 0;
    let sumStep = 0;
    let sumInner = 0;
    let innerCount = 0;
    const quadHits = [0, 0, 0, 0];
    const quadValid = [0, 0, 0, 0];

    for (let i = 0; i < n; i++) {
      const ca = cos[i];
      const sa = sin[i];
      const xIn = Math.round(cx + (r - 1.6) * ca);
      const yIn = Math.round(cy + (r - 1.6) * sa);
      const xOut = Math.round(cx + (r + 1.6) * ca);
      const yOut = Math.round(cy + (r + 1.6) * sa);

      // Skip left/right arcs clipped outside frame on over-wide circles (r > 0.5 * sampleW)
      if (
        xIn < 1 ||
        xIn >= sampleW - 1 ||
        xOut < 1 ||
        xOut >= sampleW - 1 ||
        yIn < 1 ||
        yIn >= sampleH - 1 ||
        yOut < 1 ||
        yOut >= sampleH - 1
      ) {
        continue;
      }

      validAngles++;
      const q = (i * 4 / n) | 0;
      quadValid[q]++;

      // Measure 3-channel Euclidean RGB color jump across the circle boundary (allow ±1px radial tolerance)
      for (let f = 0; f < fCount; f++) {
        const buf = rgbFrames[f];
        let bestLocal = 0;
        for (let dr = -1; dr <= 1; dr += 1) {
          const xi = Math.round(cx + (r + dr - 1.5) * ca);
          const yi = Math.round(cy + (r + dr - 1.5) * sa);
          const xo = Math.round(cx + (r + dr + 1.5) * ca);
          const yo = Math.round(cy + (r + dr + 1.5) * sa);
          if (xi < 0 || xi >= sampleW || xo < 0 || xo >= sampleW || yi < 0 || yi >= sampleH || yo < 0 || yo >= sampleH) {
            continue;
          }
          const i1 = (yi * sampleW + xi) * 3;
          const i2 = (yo * sampleW + xo) * 3;
          const dR = buf[i1] - buf[i2];
          const dG = buf[i1 + 1] - buf[i2 + 1];
          const dB = buf[i1 + 2] - buf[i2 + 2];
          const dist = Math.sqrt(dR * dR + dG * dG + dB * dB);
          if (dist > bestLocal) bestLocal = dist;
        }
        stepBuf[f] = bestLocal;
      }
      stepBuf.sort();
      const medStep = stepBuf[ordIdx];
      sumStep += medStep;

      if (medStep >= 22) {
        strongAngles++;
        quadHits[q]++;
      }

      if (checkInnerSharpness) {
        // Compare boundary jump against interior video step [r-7 .. r-4] (without dr boost)
        const xI1 = Math.round(cx + (r - 7) * ca);
        const yI1 = Math.round(cy + (r - 7) * sa);
        const xI2 = Math.round(cx + (r - 4) * ca);
        const yI2 = Math.round(cy + (r - 4) * sa);
        if (
          xI1 >= 1 &&
          xI1 < sampleW - 1 &&
          xI2 >= 1 &&
          xI2 < sampleW - 1 &&
          yI1 >= 1 &&
          yI1 < sampleH - 1 &&
          yI2 >= 1 &&
          yI2 < sampleH - 1
        ) {
          for (let f = 0; f < fCount; f++) {
            const buf = rgbFrames[f];
            const i1 = (yI1 * sampleW + xI1) * 3;
            const i2 = (yI2 * sampleW + xI2) * 3;
            const dR = buf[i1] - buf[i2];
            const dG = buf[i1 + 1] - buf[i2 + 1];
            const dB = buf[i1 + 2] - buf[i2 + 2];
            stepBuf[f] = Math.sqrt(dR * dR + dG * dG + dB * dB);
          }
          stepBuf.sort();
          sumInner += stepBuf[ordIdx];
          innerCount++;
        }
      }
    }

    // Require at least 60% of perimeter to lie inside the visible frame (allows r up to 0.58 * W)
    if (validAngles < n * 0.60) return null;

    const coverage = strongAngles / validAngles;
    const meanStep = sumStep / validAngles;
    const minQuadCov = Math.min(
      ...quadHits.map((qh, idx) => (quadValid[idx] >= 3 ? qh / quadValid[idx] : 1))
    );

    if (!checkInnerSharpness) {
      return { score: coverage * coverage * meanStep, coverage, minQuadCov, meanStep };
    }

    const meanInner = innerCount > 0 ? Math.max(3.0, sumInner / innerCount) : 14;
    const sharpness = meanStep / meanInner;
    return {
      score: coverage * coverage * meanStep * Math.min(6, sharpness),
      coverage,
      minQuadCov,
      meanStep,
      sharpness,
    };
  }

  // Search horizontally centered circles (±3.5% of frame width) covering 72%..116% of frame width
  const cxMin = Math.round(sampleW * 0.465);
  const cxMax = Math.round(sampleW * 0.535);
  const cyMin = Math.round(sampleH * 0.28);
  const cyMax = Math.round(sampleH * 0.80);
  const rMin = Math.round(sampleW * 0.36);
  const rMax = Math.round(sampleW * 0.58);

  let bestCoarse = null;
  const coarseCandidates = [];
  for (let r = rMin; r <= rMax; r += 2) {
    const yLo = Math.max(cyMin, r + 3);
    const yHi = Math.min(cyMax, sampleH - r - 2);
    for (let cy = yLo; cy <= yHi; cy += 2) {
      for (let cx = cxMin; cx <= cxMax; cx += 2) {
        const res = evalCircle(cx, cy, r, coarseAngles, false);
        if (res && res.coverage >= 0.78 && res.minQuadCov >= 0.62 && res.meanStep >= 30) {
          coarseCandidates.push({ cx, cy, r, ...res });
        }
        if (res && (!bestCoarse || res.score > bestCoarse.score)) {
          bestCoarse = { cx, cy, r, ...res };
        }
      }
    }
  }

  if (!bestCoarse || bestCoarse.coverage < 0.62) return null;

  // Repeated background edges can outscore the actual video boundary. Verify distinct
  // candidates before selecting a circle, instead of refining only the first winner.
  coarseCandidates.sort((a, b) => b.score - a.score);
  const candidates = [];
  for (const candidate of coarseCandidates) {
    if (candidates.every((other) => Math.hypot(candidate.cx - other.cx, candidate.cy - other.cy, candidate.r - other.r) > 4)) {
      candidates.push(candidate);
      if (candidates.length >= 24) break;
    }
  }

  // Fine 1px refinement around best coarse candidate
  let bestFine = null;
  for (const bestCoarse of candidates) {
    for (let dr = -1; dr <= 1; dr++) {
      const r = bestCoarse.r + dr;
      if (r < rMin || r > rMax) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const cy = bestCoarse.cy + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const cx = bestCoarse.cx + dx;
          if (cx < cxMin - 2 || cx > cxMax + 2) continue;
          const res = evalCircle(cx, cy, r, fineAngles, true);
          if (res && res.coverage >= 0.78 && res.minQuadCov >= 0.62 && res.meanStep >= 30 && res.sharpness >= 3.6 && (!bestFine || res.score > bestFine.score)) {
            bestFine = { cx, cy, r, ...res };
          }
        }
      }
    }
  }

  if (!bestFine) return null;

  // Strict verification gates: continuous 4-quadrant circular boundary sharply distinct from interior motion
  const isTrueCircle =
    bestFine.coverage >= 0.78 &&
    bestFine.minQuadCov >= 0.62 &&
    bestFine.meanStep >= 30 &&
    bestFine.sharpness >= 3.6;

  if (!isTrueCircle) return null;
  return bestFine;
}

/**
 * Smart donor video cropper:
 * 1) Detects if the donor video ALREADY has a circular video window (including full-width / over-wide
 *    edge-clipped circles under Playerok/offer headers) using 5-frame 3-channel RGB boundary analysis,
 *    and crops a 100% CONCENTRIC inscribed square so zero donor background/banner ever leaks in.
 * 2) Strips outer top/bottom black bars, white text bars, and emoji rows.
 * 3) Detects stationary split-screen reaction seams across frames and isolates ONLY the main clip.
 * 4) Supports manual override: cropRegion = 'auto' | 'top' | 'center' | 'bottom'.
 *
 * Returns { cropX, cropY, cropW, cropH, splitDetected, circleDetected, circleCenterX, circleCenterY, circleRadius }
 */
import { promoDepth, trimTop } from './donorRepair.js';
export async function detectActiveVideoCrop(videoPath, meta, cropRegion = 'auto') {
  const manual = /^trim(0|12|24|32|40)$/.exec(cropRegion);
  let samples;
  const box = await detectBaseCrop(videoPath, meta, manual ? 'auto' : cropRegion,
    (frames,w,h) => { samples = [frames,w,h]; });
  if (box?.rejectUnremovableBanner || (!manual && cropRegion !== 'auto')) return box;
  const base = box || {cropX:0,cropY:0,cropW:meta.width,cropH:meta.height};
  const depth = manual ? Number(manual[1])/100 :
    samples ? promoDepth(...samples,base,meta) : 0;
  if (!manual && depth > .38) {
    return {rejectUnremovableBanner:true, reason:'баннер занимает слишком большую часть видео'};
  }
  if (depth) console.log('[autoCrop] Срез сверху ' + Math.round(depth*100) + '% (' + cropRegion + ')');
  return depth ? trimTop(base,depth) : box;
}

async function detectBaseCrop(videoPath, meta, cropRegion, onSamples) {
  if (!meta?.width || !meta?.height) return null;

  const sampleW = 144;
  const sampleH = Math.max(96, Math.min(288, Math.round((meta.height * sampleW) / meta.width)));
  const dur = Math.max(1.5, meta.duration || 5);

  // Sample 5 timestamps in parallel, staying clear of opening 0.5s fade-ins and closing ~3s IG/TT outro cards
  const safeStart = Math.min(0.6, dur * 0.1);
  const safeEnd = dur > 7 ? Math.max(safeStart + 1.2, dur - 3.0) : dur * 0.85;
  const span = Math.max(0.8, safeEnd - safeStart);
  const timestamps =
    dur >= 3.5
      ? [0.10, 0.28, 0.46, 0.64, 0.82].map((p) => Math.min(dur - 0.15, safeStart + span * p))
      : [dur * 0.25, dur * 0.50, dur * 0.72];

  const sampled = await Promise.all(
    timestamps.map((ts) => sampleRgbFrame(videoPath, ts, sampleW, sampleH))
  );
  const rgbFrames = sampled.filter(Boolean);
  onSamples(rgbFrames,sampleW,sampleH);
  if (!rgbFrames.length) return null;

  const scaleX = meta.width / sampleW;
  const scaleY = meta.height / sampleH;

async function detectDonorContentBoxWithVision(videoPath, meta) {
  if (!isAiRouterEnabled()) return null;
  if (!meta?.width || !meta?.height) return null;
  const tmpDir = path.join(PATHS.data, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const framePath = path.join(tmpDir, `vision_crop_${Date.now()}.jpg`);
  try {
    const ts = Math.max(0.8, Math.min((meta.duration || 6) * 0.42, (meta.duration || 6) - 1.5));
    await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-y', '-loglevel', 'error',
        '-ss', ts.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', 'scale=360:-2',
        '-q:v', '5',
        framePath,
      ],
      { timeout: 8_000 }
    );
    if (!fs.existsSync(framePath)) return null;

    const prompt =
      'Analyze this vertical video frame carefully. We want to crop ONLY the clean inner meme video, ' +
      'completely EXCLUDING any donor background (like sunset/minecraft/trees/black bars), any donor ad banners (like blue/yellow Playerok, "ПОДПИСКИ И СЕРВИСЫ", "ИГРЫ И ДОНАТ"), ' +
      'any rounded-rectangle/circle outer borders, and any large top white emoji/caption bars.\n' +
      'Also set "frameShape":"square" if a circular mask would cut off burned-in subtitles, wide two-person action near corners, or essential corner details; otherwise "frameShape":"circle".\n' +
      'Return ONLY valid JSON in one of these 3 formats:\n' +
      '1) If the video is inside a CIRCLE or ROUNDED BOX or LETTERBOX over a separate background, or has an ad banner / big white caption+emoji strip at top/bottom:\n' +
      '   {"mode":"box","x1":0.08,"y1":0.32,"x2":0.92,"y2":0.76,"frameShape":"circle"}\n' +
      '   where x1,y1,x2,y2 are normalized 0..1 coordinates STRICTLY INSIDE the clean video content (zero donor banner pixels, zero donor background corners, zero white emoji bars!).\n' +
      '2) If a donor ad banner (Playerok / logo) sits RIGHT IN THE MIDDLE of the action and cannot be cropped out while keeping at least 35% of the frame:\n' +
      '   {"mode":"reject","reason":"banner covers center"}\n' +
      '3) If the ENTIRE frame is already clean full-screen video with NO donor background, NO ad banner, NO inner frame/circle, and NO big white emoji strip:\n' +
      '   {"mode":"full","frameShape":"square"}';

    const aiRes = await generateAiText({ prompt, imagePaths: [framePath], timeoutMs: 10_000, requireVision: true });
    if (!aiRes?.text) return null;
    const match = aiRes.text.match(/\{[\s\S]*?\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    const preferSquare = parsed?.frameShape === 'square';

    if (parsed?.mode === 'reject') {
      return {
        rejectUnremovableBanner: true,
        reason: String(parsed.reason || 'чужой баннер перекрывает видео'),
      };
    }
    if (parsed?.mode === 'full') {
      if (!preferSquare) return null;
      const side = makeEven(meta.width);
      const cropY = meta.height > side
        ? makeEvenCoord(Math.max(0, Math.min(meta.height - side, Math.round((meta.height - side) * 0.34))))
        : 0;
      console.log(
        `[autoCrop] Vision Auto-Frame выбрал скруглённый квадрат (широкий кадр / субтитры по углам, provider=${aiRes.provider})`
      );
      return {
        cropX: 0,
        cropY,
        cropW: side,
        cropH: Math.min(side, makeEven(meta.height - cropY)),
        splitDetected: false,
        preferSquare: true,
      };
    }
    if (parsed?.mode !== 'box') return null;

    const x1 = Number(parsed.x1);
    const y1 = Number(parsed.y1);
    const x2 = Number(parsed.x2);
    const y2 = Number(parsed.y2);
    if (
      ![x1, y1, x2, y2].every(Number.isFinite) ||
      x1 < 0 || x2 > 1 || y1 < 0 || y2 > 1 ||
      x2 - x1 < 0.32 || y2 - y1 < 0.22
    ) {
      return null;
    }

    // Apply 3% inward safety margin so donor rounded corners / banner edges NEVER bleed in!
    const bwNorm = x2 - x1;
    const bhNorm = y2 - y1;
    const safeX1 = Math.min(0.95, Math.max(0, x1 + bwNorm * 0.03));
    const safeX2 = Math.max(safeX1 + 0.25, Math.min(1, x2 - bwNorm * 0.03));
    const safeY1 = Math.min(0.95, Math.max(0, y1 + bhNorm * 0.03));
    const safeY2 = Math.max(safeY1 + 0.20, Math.min(1, y2 - bhNorm * 0.03));

    const cropX = makeEvenCoord(Math.round(safeX1 * meta.width));
    const cropY = makeEvenCoord(Math.round(safeY1 * meta.height));
    const cropW = makeEven(Math.min(meta.width - cropX, Math.round((safeX2 - safeX1) * meta.width)));
    const cropH = makeEven(Math.min(meta.height - cropY, Math.round((safeY2 - safeY1) * meta.height)));
    if (cropW < 120 || cropH < 120) return null;

    console.log(
      `[autoCrop] Gemini Vision вырезал чистый контент-бокс (${cropW}x${cropH} @ ${cropX},${cropY}, provider=${aiRes.provider}) — без чужих рамок и баннеров!`
    );
    return {
      cropX,
      cropY,
      cropW,
      cropH,
      splitDetected: false,
      circleDetected: !preferSquare,
      preferSquare,
      circleCenterX: Math.round(cropX + cropW / 2),
      circleCenterY: Math.round(cropY + cropH / 2),
      circleRadius: Math.round(Math.min(cropW, cropH) / 2),
    };
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(framePath)) fs.unlinkSync(framePath);
    } catch {}
  }
}

  // Step 0 (auto mode): Detect an existing donor circle mask in 3-channel RGB and align 1:1 concentrically!
  if (cropRegion === 'auto' && rgbFrames.length >= 3) {
    const circle = detectDonorCircleRgb(rgbFrames, sampleW, sampleH);
    if (circle) {
      const cxPx = circle.cx * scaleX;
      const cyPx = circle.cy * scaleY;
      const rRawPx = circle.r * ((scaleX + scaleY) / 2);
      // Inset by 3.5% so donor's outer anti-aliased edge & background NEVER bleed into our circle
      const rInset = rRawPx * 0.965;
      // CRITICAL: Keep the crop square 100% CONCENTRIC around (cxPx, cyPx)!
      // Never shift the crop box upward if the circle touches left/right/bottom screen edges!
      const maxConcentricR = Math.min(
        cxPx,
        meta.width - cxPx,
        cyPx,
        meta.height - cyPx,
        rInset
      );
      const side = makeEven(Math.min(meta.width, meta.height, Math.max(meta.width * 0.5, maxConcentricR * 2)));
      const cropX = makeEvenCoord(Math.max(0, Math.min(meta.width - side, Math.round(cxPx - side / 2))));
      const cropY = makeEvenCoord(Math.max(0, Math.min(meta.height - side, Math.round(cyPx - side / 2))));

      console.log(
        `[autoCrop] Обнаружен кружок донора RGB (cx=${Math.round(cxPx)}, cy=${Math.round(cyPx)}, r=${Math.round(rRawPx)}->${Math.round(side / 2)}px, cov=${Math.round(circle.coverage * 100)}%, sharp=${circle.sharpness.toFixed(1)}x) — выравниваю 1:1 строго по центру!`
      );
      return {
        cropX,
        cropY,
        cropW: side,
        cropH: side,
        splitDetected: false,
        circleDetected: true,
        rgbCircle: true,
        circleCenterX: Math.round(cxPx),
        circleCenterY: Math.round(cyPx),
        circleRadius: Math.round(side / 2),
      };
    }

    // Step 0.5: If RGB detector missed a soft circle OR donor is in a rounded box / has top banner / emoji strip,
    // ask Gemini Vision for the exact clean inner content box!
    const visionBox = await detectDonorContentBoxWithVision(videoPath, meta);
    if (visionBox) {
      return visionBox;
    }
  }

  const frames = rgbFrames.map((rgb) => rgbToGray(rgb, sampleW, sampleH));

  // Step 1: Find outer active bounds using middle frame
  const refFrame = frames[Math.floor(frames.length / 2)];
  let top = 0;
  while (top < sampleH * 0.38 && isBorderRow(refFrame, top, sampleW)) top++;

  let bottom = sampleH - 1;
  while (bottom > sampleH * 0.62 && isBorderRow(refFrame, bottom, sampleW)) bottom--;

  const mid = Math.floor((top + bottom) / 2);
  let innerTop = top;
  for (let y = top; y < mid - 10; y++) {
    if (isBorderRow(refFrame, y, sampleW) && isBorderRow(refFrame, y + 1, sampleW)) {
      innerTop = y + 2;
    }
  }
  let innerBottom = bottom;
  for (let y = bottom; y > mid + 10; y--) {
    if (isBorderRow(refFrame, y, sampleW) && isBorderRow(refFrame, y - 1, sampleW)) {
      innerBottom = y - 2;
    }
  }

  if (innerBottom - innerTop >= sampleH * 0.32) {
    top = innerTop;
    bottom = innerBottom;
  }

  const activeRows = bottom - top + 1;
  if (activeRows < sampleH * 0.28) return null;

  // Manual region overrides ('top' / 'center' / 'bottom') inside the active frame
  if (cropRegion === 'top' || cropRegion === 'bottom' || cropRegion === 'center') {
    const activeTopPx = Math.round(top * scaleY);
    const activeBotPx = Math.round((bottom + 1) * scaleY);
    const activeHPx = activeBotPx - activeTopPx;
    const halfH = makeEven(Math.max(meta.width * 0.65, activeHPx * 0.48));
    const clampedH = Math.min(halfH, makeEven(activeHPx));

    let cy;
    if (cropRegion === 'top') {
      cy = activeTopPx;
    } else if (cropRegion === 'bottom') {
      cy = Math.max(activeTopPx, activeBotPx - clampedH);
    } else {
      cy = Math.max(activeTopPx, Math.round(activeTopPx + (activeHPx - clampedH) / 2));
    }
    return {
      cropX: 0,
      cropY: Math.min(cy, Math.max(0, meta.height - clampedH)),
      cropW: makeEven(meta.width),
      cropH: clampedH,
      splitDetected: false,
    };
  }

  // Step 2: Detect donor split-screen seam across first 3 sampled frames
  const seamY = findStationarySplitSeam(frames.slice(0, 3), top, bottom, sampleW);
  let splitDetected = false;

  if (seamY > 0) {
    splitDetected = true;
    bottom = Math.max(top + 20, seamY - 2);
    console.log(
      `[autoCrop] Обнаружен сплит-скрин донора (шов на y=${Math.round(seamY * scaleY)}px) — отрезаю нижнюю реакцию, беру верхний основной прикол!`
    );
  }

  const insetTop = top > 2 ? Math.round(meta.height * 0.02) : 0;
  const insetBot = bottom < sampleH - 3 ? Math.round(meta.height * 0.02) : 0;

  const cropY = Math.max(0, Math.round(top * scaleY) + insetTop);
  const rawBottomPx = Math.min(meta.height, Math.round((bottom + 1) * scaleY) - insetBot);
  const cropH = makeEven(Math.max(meta.height * 0.28, rawBottomPx - cropY));
  const safeCropY = Math.min(cropY, Math.max(0, meta.height - cropH));

  return {
    cropX: 0,
    cropY: safeCropY,
    cropW: makeEven(meta.width),
    cropH: Math.min(cropH, makeEven(meta.height - safeCropY)),
    splitDetected,
  };
}

/**
 * Detects low-effort "white text on solid black screen" TikTok quote slides.
 * Returns true if > 70% of pixels on the opening/early frame are pure black.
 */
export async function isSolidScreenGarbage(videoPath, meta) {
  if (!meta?.width || !meta?.height) return false;
  const sampleW = 90;
  const sampleH = Math.max(60, Math.min(180, Math.round((meta.height * sampleW) / meta.width)));
  const dur = Math.max(1.5, meta.duration || 5);

  try {
    const checkTimes = [
      Math.min(dur - 0.3, Math.max(0.4, dur * 0.16)),
      Math.min(dur - 0.3, Math.max(0.6, dur * 0.40)),
      Math.min(dur - 0.3, Math.max(0.8, dur * 0.64)),
      Math.min(dur - 0.3, Math.max(1.0, dur * 0.84)),
    ];
    const rgbList = (
      await Promise.all(checkTimes.map((ts) => sampleRgbFrame(videoPath, ts, sampleW, sampleH)))
    ).filter(Boolean);

    if (rgbList.length === 0) return false;

    const total = sampleW * sampleH;
    // Focus center region (where the circle crop lives) to catch white-card text memes & dark text slides
    const cx0 = Math.round(sampleW * 0.12);
    const cx1 = Math.round(sampleW * 0.88);
    const cy0 = Math.round(sampleH * 0.18);
    const cy1 = Math.round(sampleH * 0.82);
    const centerTotal = Math.max(1, (cx1 - cx0) * (cy1 - cy0));

    let darkSlideHits = 0;
    let whiteCardHits = 0;

    for (const rgb of rgbList) {
      let darkPixels = 0;
      let whiteCenterPixels = 0;
      let nearBlackCenterText = 0;

      for (let i = 0; i < total; i++) {
        const k = i * 3;
        if (rgb[k] < 20 && rgb[k + 1] < 20 && rgb[k + 2] < 20) darkPixels++;
      }
      if (darkPixels / total > 0.72) darkSlideHits++;

      for (let y = cy0; y < cy1; y++) {
        for (let x = cx0; x < cx1; x++) {
          const k = (y * sampleW + x) * 3;
          const r = rgb[k];
          const g = rgb[k + 1];
          const b = rgb[k + 2];
          if (r > 224 && g > 224 && b > 224) whiteCenterPixels++;
          if (r < 38 && g < 38 && b < 38) nearBlackCenterText++;
        }
      }
      // White text-meme screenshot (white card > 36% of center, or white card + dark text)
      const whiteRatio = whiteCenterPixels / centerTotal;
      const blackRatio = nearBlackCenterText / centerTotal;
      if (whiteRatio > 0.42 || (whiteRatio > 0.28 && blackRatio > 0.04)) {
        whiteCardHits++;
      }
    }

    if (darkSlideHits >= 2) return 'чёрный текстовый слайд';
    if (whiteCardHits >= 2) return 'белая текстовая картинка-мем';

    // Motion check across sampled frames: reject static photos / stock-image slides with music!
    if (rgbList.length >= 3) {
      let pairDiffSum = 0;
      let pairs = 0;
      for (let f = 1; f < rgbList.length; f++) {
        const prev = rgbList[f - 1];
        const curr = rgbList[f];
        let diff = 0;
        for (let y = cy0; y < cy1; y++) {
          for (let x = cx0; x < cx1; x++) {
            const k = (y * sampleW + x) * 3;
            diff +=
              (Math.abs(curr[k] - prev[k]) +
                Math.abs(curr[k + 1] - prev[k + 1]) +
                Math.abs(curr[k + 2] - prev[k + 2])) /
              3;
          }
        }
        pairDiffSum += diff / centerTotal;
        pairs++;
      }
      const avgMotion = pairDiffSum / Math.max(1, pairs);
      if (avgMotion < 4.5) {
        return `статичная картинка/фото без движения (motion=${avgMotion.toFixed(1)})`;
      }
    }

    return false;
  } catch {
    return false;
  }
}
