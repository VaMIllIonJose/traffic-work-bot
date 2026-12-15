import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorker, PSM } from 'tesseract.js';
import { CONFIG, PATHS } from '../config.js';

const execFileAsync = promisify(execFile);

let workerPromise = null;

async function getOcrWorker() {
  if (!workerPromise) {
    const cacheDir = path.join(PATHS.data, 'tessdata');
    fs.mkdirSync(cacheDir, { recursive: true });
    workerPromise = (async () => {
      const worker = await createWorker('eng', 1, {
        cachePath: cacheDir,
        logger: () => {},
      });
      // SPARSE_TEXT (PSM 11) is designed for finding isolated watermarks/@handles on video frames
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      });
      return worker;
    })();
  }
  return workerPromise;
}

export const PRESET_BLUR_ZONES = {
  auto: { label: 'Авто-поиск @ников и ссылок', zones: null },
  top_right: {
    label: 'Правый верхний угол',
    zones: [{ x: 0.56, y: 0.02, w: 0.42, h: 0.16 }],
  },
  top_left: {
    label: 'Левый верхний угол',
    zones: [{ x: 0.02, y: 0.02, w: 0.42, h: 0.16 }],
  },
  bottom_right: {
    label: 'Правый нижний угол',
    zones: [{ x: 0.56, y: 0.78, w: 0.42, h: 0.18 }],
  },
  bottom_left: {
    label: 'Левый нижний угол',
    zones: [{ x: 0.02, y: 0.78, w: 0.42, h: 0.18 }],
  },
  top_bar: {
    label: 'Верхняя полоса',
    zones: [{ x: 0.0, y: 0.0, w: 1.0, h: 0.18 }],
  },
  bottom_bar: {
    label: 'Нижняя полоса',
    zones: [{ x: 0.0, y: 0.80, w: 1.0, h: 0.20 }],
  },
  center_wm: {
    label: 'Центр кадра',
    zones: [{ x: 0.20, y: 0.42, w: 0.60, h: 0.16 }],
  },
  none: { label: 'Без блюра', zones: [] },
};

function makeEven(n) {
  const r = Math.max(2, Math.round(n));
  return r % 2 === 0 ? r : r - 1;
}

export function normalizeRelativeZones(relZones, frameW, frameH) {
  if (!Array.isArray(relZones) || !relZones.length) return [];
  const out = [];
  for (const z of relZones) {
    const x = Math.max(0, Math.min(frameW - 16, Math.round((z.x || 0) * frameW)));
    const y = Math.max(0, Math.min(frameH - 16, Math.round((z.y || 0) * frameH)));
    const w = makeEven(Math.min(frameW - x, Math.max(24, (z.w || 0.2) * frameW)));
    const h = makeEven(Math.min(frameH - y, Math.max(24, (z.h || 0.1) * frameH)));
    out.push({ x, y, w, h });
  }
  return out;
}

function isWatermarkToken(rawText) {
  const t = String(rawText || '').trim();
  if (t.length < 3) return false;
  // @handle (including common OCR confusions for '@' such as ©, ®, or trailing underscores like @GMDV_)
  if (/^[@©®][a-z0-9._-]{2,}$/i.test(t)) return true;
  if (/[a-z0-9._-]*@[a-z0-9._-]{2,}/i.test(t)) return true;
  // Standalone handle with underscore (e.g. GMDV_ZHR, NET_SOVAT, UTKIN_KRUG when '@' is missed)
  if (/^[a-z0-9]{2,}_[a-z0-9._]{2,}$/i.test(t)) return true;
  // URLs, social domains, TG/IG/TikTok markers
  if (
    /(?:t\.me|telegram|instagr|insta:|tiktok|vk\.com|youtu\.be|youtube|https?:|www\.|[a-z0-9-]{2,}\.(?:ru|com|me|net|org|su|tg))/i.test(
      t
    )
  ) {
    return true;
  }
  return false;
}

function extractWordsFromOcrResult(data) {
  const words = [];
  if (Array.isArray(data?.words)) {
    words.push(...data.words);
  }
  if (Array.isArray(data?.blocks)) {
    for (const block of data.blocks) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) {
          for (const word of line.words || []) {
            words.push(word);
          }
        }
      }
    }
  }
  return words;
}

function mergeOverlappingBoxes(boxes, gap = 42) {
  if (!boxes.length) return [];
  const list = boxes.map((b) => ({ ...b }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        const overlapX = a.x <= b.x + b.w + gap && b.x <= a.x + a.w + gap;
        const overlapY = a.y <= b.y + b.h + gap && b.y <= a.y + a.h + gap;
        const timeTouch =
          a.startSec == null ||
          b.startSec == null ||
          (a.startSec <= b.endSec + 1.5 && b.startSec <= a.endSec + 1.5);
        if (overlapX && overlapY && timeTouch) {
          const x1 = Math.min(a.x, b.x);
          const y1 = Math.min(a.y, b.y);
          const x2 = Math.max(a.x + a.w, b.x + b.w);
          const y2 = Math.max(a.y + a.h, b.y + b.h);
          const startSec =
            a.startSec != null && b.startSec != null ? Math.min(a.startSec, b.startSec) : undefined;
          const endSec =
            a.endSec != null && b.endSec != null ? Math.max(a.endSec, b.endSec) : undefined;
          const detectedAtSec = a.detectedAtSec ?? b.detectedAtSec;
          list[i] = { x: x1, y: y1, w: x2 - x1, h: y2 - y1, startSec, endSec, detectedAtSec };
          list.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }
  return list;
}

function makeBoxFromWord(w, scaleX, scaleY, targetW, targetH, extraPadX = 0, timeRange = null) {
  const bb = w.bbox;
  if (!bb) return null;
  const rx0 = bb.x0 * scaleX;
  const ry0 = bb.y0 * scaleY;
  const rx1 = bb.x1 * scaleX;
  const ry1 = bb.y1 * scaleY;
  const rw = Math.max(16, rx1 - rx0);
  const rh = Math.max(16, ry1 - ry0);

  // Expand generously horizontally (covers full @HANDLE even if split) and upward (covers ENTIRE IG/TG icon right above)
  const padX = Math.max(54, rw * 0.45, extraPadX);
  const padTop = Math.max(128, rh * 4.0);
  const padBottom = Math.max(24, rh * 0.7);

  const x = Math.max(0, Math.round(rx0 - padX));
  const y = Math.max(0, Math.round(ry0 - padTop));
  const x2 = Math.min(targetW, Math.round(rx1 + padX));
  const y2 = Math.min(targetH, Math.round(ry1 + padBottom));
  const bw = makeEven(Math.max(24, x2 - x));
  const bh = makeEven(Math.max(24, y2 - y));
  if (bw * bh > targetW * targetH * 0.28) return null;

  return {
    x: Math.min(x, Math.max(0, targetW - bw)),
    y: Math.min(y, Math.max(0, targetH - bh)),
    w: bw,
    h: bh,
    startSec: timeRange?.startSec,
    endSec: timeRange?.endSec,
    matchedText: String(w.text || '').trim(),
  };
}

/**
 * Runs OCR on a single image and returns:
 * - explicit watermark boxes (@handles, URLs, social domains)
 * - latinCandidates (words >= 4 latin chars with high confidence, for 2-frame stationary watermark check)
 */
async function scanImageForWatermarks(imagePath, targetW, targetH, sampleW, sampleH, timeRange = null) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(imagePath, {}, { blocks: true });
  const words = extractWordsFromOcrResult(data);

  const scaleX = targetW / (sampleW || targetW);
  const scaleY = targetH / (sampleH || targetH);
  const explicitBoxes = [];
  const latinCandidates = [];

  for (const w of words) {
    const text = String(w.text || '').trim();
    const conf = Number(w.confidence ?? 0);
    if (text.length < 3) continue;

    if (isWatermarkToken(text)) {
      // Explicit @handles / URLs often have lower OCR confidence (15..34) when semi-transparent over video!
      if (conf < 15) continue;
      // Give extra horizontal padding if underscore handle or partial '@' was read so full handle is covered
      const extraX = text.startsWith('@') || text.includes('_') ? 115 : 0;
      const box = makeBoxFromWord(w, scaleX, scaleY, targetW, targetH, extraX, timeRange);
      if (box) explicitBoxes.push(box);
      continue;
    }

    if (conf < 35) continue;

    // Stationary Latin handle candidate (must contain >=4 real ASCII letters to ignore Russian captions / numbers like "2/67")
    const asciiLetters = (text.match(/[a-z]/gi) || []).length;
    if (conf >= 55 && text.length >= 5 && asciiLetters >= 4 && /^[a-z0-9._-]+$/i.test(text) && w.bbox) {
      latinCandidates.push({
        word: w,
        text: text.toLowerCase(),
        cx: ((w.bbox.x0 + w.bbox.x1) / 2) * scaleX,
        cy: ((w.bbox.y0 + w.bbox.y1) / 2) * scaleY,
        timeRange,
      });
    }
  }

  return { explicitBoxes, latinCandidates };
}

/**
 * Detects downloaded platform outro cards (Instagram Reels pink or white logo on dark grey,
 * TikTok black end-card with white logo, CapCut black outro) in the last ~0.5–3.6s of a video.
 * Returns clean cut timestamp in seconds (right before outro begins), or null if no outro found.
 */
export async function detectIgOutroCutSec(videoPath, meta) {
  const dur = Number(meta?.duration || 0);
  if (dur < 5) return null;

  const w = 120;
  const h = 160;
  const probeFrame = async (t) => {
    if (t <= 0.5 || t >= dur - 0.05) return null;
    try {
      const { stdout } = await execFileAsync(
        CONFIG.ffmpegBin,
        [
          '-ss', t.toFixed(2),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', `scale=${w}:${h},format=rgb24`,
          '-f', 'rawvideo',
          'pipe:1',
        ],
        { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024, timeout: 8_000 }
      );
      if (!stdout || stdout.length < w * h * 3) return null;

      let pinkCenter = 0;
      let brightCenter = 0;
      let sumL = 0;
      let outerCount = 0;
      let outerDark = 0;
      let outerSum = 0;
      let outerSqSum = 0;

      const cx0 = Math.floor(w * 0.25);
      const cx1 = Math.floor(w * 0.75);
      const cy0 = Math.floor(h * 0.25);
      const cy1 = Math.floor(h * 0.75);

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const k = (y * w + x) * 3;
          const r = stdout[k];
          const g = stdout[k + 1];
          const b = stdout[k + 2];
          const lum = (r + g + b) / 3;
          sumL += lum;

          const inCenter = x >= cx0 && x < cx1 && y >= cy0 && y < cy1;
          if (inCenter) {
            if (r >= 155 && g <= 105 && b >= 85 && r - g >= 65) {
              pinkCenter++;
            }
            if (r >= 180 && g >= 180 && b >= 180) {
              brightCenter++;
            }
          } else {
            outerCount++;
            outerSum += lum;
            outerSqSum += lum * lum;
            if (lum < 56) outerDark++;
          }
        }
      }

      const luma = sumL / (w * h);
      const outerMean = outerSum / Math.max(1, outerCount);
      const outerVar = Math.max(0, outerSqSum / Math.max(1, outerCount) - outerMean * outerMean);
      const outerStd = Math.sqrt(outerVar);
      const darkOuterRatio = outerDark / Math.max(1, outerCount);

      return { t, luma, pinkCenter, brightCenter, outerMean, outerStd, darkOuterRatio };
    } catch {
      return null;
    }
  };

  const isOutroFrame = (res) => {
    if (!res) return false;
    // Case 1: Classic pink/magenta IG logo on darkened background
    if (res.pinkCenter >= 25 && res.luma < 62) return true;
    // Case 2: Modern white IG logo / TikTok logo / CapCut end-card on flat dark grey or black background
    if (res.darkOuterRatio >= 0.78 && res.outerStd < 22 && res.luma < 62 && res.brightCenter >= 20) {
      return true;
    }
    // Case 3: Pure black/dark-grey fade-out or darkened IG/TT outro frame (even before logo fades in)
    if (res.darkOuterRatio >= 0.82 && res.outerStd < 22 && res.luma < 52) {
      return true;
    }
    return false;
  };

  // Probe the classic IG / TikTok outro zone near the end
  let hit = null;
  for (const offset of [0.8, 1.5, 2.2, 2.8]) {
    const res = await probeFrame(dur - offset);
    if (isOutroFrame(res)) {
      hit = res;
      break;
    }
  }
  if (!hit) return null;

  // Sanity check: make sure mid-video isn't also a dark flat screen
  const midRef = await probeFrame(dur * 0.4);
  if (midRef && midRef.darkOuterRatio >= 0.85 && midRef.outerStd < 16) {
    return null;
  }

  // Walk backward in fine 0.25s steps to find the EXACT last clean content frame before outro starts
  let cutSec = Math.max(2.5, hit.t - 0.35);
  for (let t = hit.t - 0.25; t >= Math.max(2.0, dur - 5.0); t -= 0.25) {
    const check = await probeFrame(t);
    if (!check) break;
    if (!isOutroFrame(check)) {
      // Shave an extra 0.20s safety margin so zero transition/fade frames leak in
      cutSec = Math.max(2.0, check.t - 0.20);
      break;
    }
    cutSec = Math.max(2.0, check.t - 0.25);
  }

  console.log(
    `[watermarkDetector] Обнаружена концовка площадки (IG/TT аутро) — обрезаю ролик на ${cutSec.toFixed(2)}с из ${dur.toFixed(2)}с`
  );
  return Number(cutSec.toFixed(2));
}

export async function detectWatermarksInImage(imagePath, targetW, targetH, sampleW, sampleH) {
  const { explicitBoxes } = await scanImageForWatermarks(imagePath, targetW, targetH, sampleW, sampleH);
  return explicitBoxes;
}

/**
 * Fast pixel-level detector for stationary pink/magenta Instagram watermark icons
 * (e.g. IG logo + @HANDLE right below it) that OCR often misses on busy backgrounds.
 * Samples 2 frames at 22% and 68% duration and finds stationary magenta icon clusters.
 */
async function detectStationaryIgIconZones(videoPath, meta) {
  const w = 240;
  const h = Math.max(2, Math.round((meta.height * w) / meta.width));
  const dur = Math.max(1, meta.duration || 4);
  if (dur < 2.5) return [];

  const readRgbFrame = async (ts) => {
    const { stdout } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-ss', ts.toFixed(2),
        '-i', videoPath,
        '-frames:v', '1',
        '-vf', `scale=${w}:${h},format=rgb24`,
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }
    );
    return stdout && stdout.length >= w * h * 3 ? stdout : null;
  };

  try {
    const [f1, f2] = await Promise.all([readRgbFrame(dur * 0.22), readRgbFrame(dur * 0.68)]);
    if (!f1 || !f2) return [];

    const isIgPink = (buf, idx) => {
      const r = buf[idx];
      const g = buf[idx + 1];
      const b = buf[idx + 2];
      return r >= 170 && g <= 95 && b >= 95 && r - g >= 85;
    };

    const mask = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) {
      const i = p * 3;
      if (isIgPink(f1, i) && isIgPink(f2, i)) {
        // Also ensure color is stationary between both frames
        const diff =
          Math.abs(f1[i] - f2[i]) +
          Math.abs(f1[i + 1] - f2[i + 1]) +
          Math.abs(f1[i + 2] - f2[i + 2]);
        if (diff < 60) mask[p] = 1;
      }
    }

    // Connected-component clustering with small 3px dilation radius
    const visited = new Uint8Array(w * h);
    const scaleX = meta.width / w;
    const scaleY = meta.height / h;
    const zones = [];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const start = y * w + x;
        if (!mask[start] || visited[start]) continue;

        let minX = x, maxX = x, minY = y, maxY = y, count = 0;
        const queue = [start];
        visited[start] = 1;

        while (queue.length) {
          const cur = queue.pop();
          const cx = cur % w;
          const cy = (cur - cx) / w;
          count++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          for (let dy = -3; dy <= 3; dy++) {
            const ny = cy + dy;
            if (ny < 0 || ny >= h) continue;
            for (let dx = -3; dx <= 3; dx++) {
              const nx = cx + dx;
              if (nx < 0 || nx >= w) continue;
              const ni = ny * w + nx;
              if (mask[ni] && !visited[ni]) {
                visited[ni] = 1;
                queue.push(ni);
              }
            }
          }
        }

        const cw = maxX - minX + 1;
        const ch = maxY - minY + 1;
        const ratio = cw / Math.max(1, ch);
        if (count >= 12 && cw >= 7 && cw <= 36 && ch >= 7 && ch <= 36 && ratio >= 0.5 && ratio <= 2.0) {
          const rx0 = minX * scaleX;
          const ry0 = minY * scaleY;
          const rw = cw * scaleX;
          const rh = ch * scaleY;
          // Cover both the IG icon AND the @HANDLE text right underneath it
          const padX = Math.max(rw * 2.1, 115);
          const padTop = Math.max(16, rh * 0.3);
          const padBottom = Math.max(rh * 1.45, 76);

          const zx = Math.max(0, Math.round(rx0 - padX));
          const zy = Math.max(0, Math.round(ry0 - padTop));
          const zx2 = Math.min(meta.width, Math.round(rx0 + rw + padX));
          const zy2 = Math.min(meta.height, Math.round(ry0 + rh + padBottom));
          const zw = makeEven(Math.max(24, zx2 - zx));
          const zh = makeEven(Math.max(24, zy2 - zy));
          if (zw * zh <= meta.width * meta.height * 0.22) {
            zones.push({
              x: Math.min(zx, Math.max(0, meta.width - zw)),
              y: Math.min(zy, Math.max(0, meta.height - zh)),
              w: zw,
              h: zh,
              matchedText: '[IG_ICON]',
            });
          }
        }
      }
    }
    return zones;
  } catch {
    return [];
  }
}

/**
 * Samples 2 frames from the video and detects pixel bounding boxes of:
 * 1) Stationary pink/magenta Instagram watermark icons (+ @handle underneath)
 * 2) Explicit @handles, URLs, and social domains (on inverted, high-contrast white-text, and normal passes)
 * 3) Stationary Latin channel watermarks appearing at the same (x,y) across both frames
 */
export async function detectWatermarkZones(videoPath, meta, activeDurationOverride = null) {
  const tmpDir = path.join(PATHS.data, 'ocr-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const fullDur = Math.max(1, Number(meta.duration || 4));
  const dur = Math.max(1, Number(activeDurationOverride || fullDur));
  // Instagram switches jumping watermark around 50% of the ORIGINAL Reel duration!
  const halfT = fullDur * 0.5;
  const sampleSpecs =
    fullDur >= 4
      ? [
          {
            ts: Math.min(dur - 0.5, fullDur * 0.22),
            range: { startSec: 0, endSec: halfT + 0.9 },
            half: 1,
            passes: ['hi', 'semi', 'norm'],
          },
          {
            ts: Math.min(dur - 0.5, fullDur * 0.36),
            range: { startSec: 0, endSec: halfT + 0.9 },
            half: 1,
            passes: ['hi'],
          },
          {
            ts: Math.min(dur - 0.5, fullDur * 0.67),
            range: { startSec: Math.max(0, halfT - 0.9), endSec: dur + 1 },
            half: 2,
            passes: ['hi', 'semi', 'norm'],
          },
          {
            ts: Math.min(dur - 0.5, Math.max(halfT + 1.0, dur * 0.78)),
            range: { startSec: Math.max(0, halfT - 0.9), endSec: dur + 1 },
            half: 2,
            passes: ['hi'],
          },
        ].filter((s) => s.ts > 0.2 && s.ts < dur)
      : [{ ts: dur * 0.5, range: { startSec: 0, endSec: dur + 1 }, half: 1, passes: ['hi', 'semi', 'inv', 'norm'] }];

  // Always upscale ~2x (capped at 2000px) so tiny white IG @handles reach crisp OCR cap-height
  const sampleW = Math.min(2000, makeEven(meta.width * 2));
  const sampleH = makeEven(Math.round((meta.height * sampleW) / meta.width));

  const passFilters = {
    hi: `scale=${sampleW}:${sampleH},format=gray,negate,eq=contrast=2.2:brightness=0.10`,
    semi: `scale=${sampleW}:${sampleH},format=gray,negate,eq=contrast=1.9:brightness=-0.12,unsharp=3:3:1.0`,
    inv: `scale=${sampleW}:${sampleH},format=gray,negate,eq=contrast=1.35`,
    norm: `scale=${sampleW}:${sampleH},format=gray,eq=contrast=1.35`,
  };

  const rawBoxes = [];
  const half1Latin = [];
  const half2Latin = [];
  const tempFiles = [];
  const isIgDownloaded = Boolean(activeDurationOverride);

  try {
    const igIconBoxes = await detectStationaryIgIconZones(videoPath, { ...meta, duration: dur });
    rawBoxes.push(...igIconBoxes);

    for (let i = 0; i < sampleSpecs.length; i++) {
      const spec = sampleSpecs[i];
      const frameLatin = [];

      for (const passKey of spec.passes) {
        const framePath = path.join(tmpDir, `frame_${passKey}_${Date.now()}_${i}.png`);
        tempFiles.push(framePath);

        await execFileAsync(CONFIG.ffmpegBin, [
          '-y',
          '-ss', spec.ts.toFixed(2),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', passFilters[passKey],
          framePath,
        ], { maxBuffer: 10 * 1024 * 1024 });

        if (fs.existsSync(framePath)) {
          const { explicitBoxes, latinCandidates } = await scanImageForWatermarks(
            framePath,
            meta.width,
            meta.height,
            sampleW,
            sampleH,
            spec.range
          );
          for (const b of explicitBoxes) {
            b._half = spec.half;
            b.detectedAtSec = spec.ts;
          }
          rawBoxes.push(...explicitBoxes);
          for (const lc of latinCandidates) lc.detectedAtSec = spec.ts;
          frameLatin.push(...latinCandidates);
        }
      }

      if (spec.half === 1) half1Latin.push(frameLatin);
      else half2Latin.push(frameLatin);
    }

    // Cross-frame stationary Latin check (only if matching Latin prefix at same pixel coordinates)
    const scaleX = meta.width / sampleW;
    const scaleY = meta.height / sampleH;
    const checkPair = (listA, listB, timeRange, halfNum) => {
      if (!listA?.length || !listB?.length) return;
      for (const a of listA) {
        const match = listB.find(
          (b) =>
            Math.abs(a.cx - b.cx) < 40 &&
            Math.abs(a.cy - b.cy) < 30 &&
            (a.text === b.text || a.text.slice(0, 4) === b.text.slice(0, 4))
        );
        if (match) {
          const box = makeBoxFromWord(a.word, scaleX, scaleY, meta.width, meta.height, 110, timeRange);
          if (box) {
            box._half = halfNum;
            box.detectedAtSec = a.detectedAtSec;
            rawBoxes.push(box);
          }
        }
      }
    };

    if (half1Latin.length >= 2) checkPair(half1Latin[0], half1Latin[1], { startSec: 0, endSec: halfT + 0.9 }, 1);
    if (half2Latin.length >= 2) {
      checkPair(half2Latin[0], half2Latin[1], { startSec: Math.max(0, halfT - 0.9), endSec: dur + 1 }, 2);
    }
    if (half1Latin.length && half2Latin.length) {
      checkPair(half1Latin[0], half2Latin[0], { startSec: 0, endSec: dur + 1 }, 0);
    }

    // Downloaded IG Reels symmetry rule:
    // Ensure the opposite IG jump corner exists so per-second tracking can toggle cleanly between them.
    if (isIgDownloaded && rawBoxes.length > 0 && fullDur >= 5) {
      const hasRight = rawBoxes.some((b) => b.x > meta.width * 0.50);
      const hasLeft = rawBoxes.some((b) => b.x < meta.width * 0.35);

      if (hasRight && !hasLeft) {
        rawBoxes.push({
          x: Math.round(meta.width * 0.02),
          y: Math.round(meta.height * 0.62),
          w: makeEven(meta.width * 0.32),
          h: makeEven(meta.height * 0.20),
          startSec: 0,
          endSec: dur + 1,
          _isMirror: true,
        });
      }
      if (hasLeft && !hasRight) {
        rawBoxes.push({
          x: Math.round(meta.width * 0.65),
          y: Math.round(meta.height * 0.20),
          w: makeEven(meta.width * 0.33),
          h: makeEven(meta.height * 0.22),
          startSec: 0,
          endSec: dur + 1,
          _isMirror: true,
        });
      }
    }
  } catch (err) {
    console.warn('[watermarkDetector] OCR пропущен из-за ошибки:', err.message);
  } finally {
    for (const f of tempFiles) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        // ignore
      }
    }
  }

  const merged = mergeOverlappingBoxes(rawBoxes);
  if (merged.length > 0 && dur >= 5) {
    await trackWatermarkTimeWindows(videoPath, meta, dur, merged, isIgDownloaded);
  }
  return merged;
}

/**
 * Tracks exact per-second presence of each detected watermark box using 1-fps High-Pass NCC
 * against the exact frame where OCR detected the watermark.
 * Turns blur ON only when the watermark is actually visible in that box and OFF the moment it disappears/jumps!
 */
async function trackWatermarkTimeWindows(videoPath, meta, dur, zones, isIgDownloaded) {
  const w = 180;
  const h = makeEven(Math.max(120, Math.round((meta.height * w) / meta.width)));
  try {
    const { stdout } = await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-i', videoPath,
        '-t', dur.toFixed(2),
        '-vf', `fps=1,scale=${w}:${h},format=gray`,
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 60 * 1024 * 1024, timeout: 15_000 }
    );
    const frameSize = w * h;
    const nFrames = Math.floor((stdout?.length || 0) / frameSize);
    if (nFrames < 4) return;

    const extractHighPass = (fIdx, x0, y0, bw, bh) => {
      const f = fIdx * frameSize;
      const out = new Float32Array(bw * bh);
      let mean = 0;
      for (let dy = 0; dy < bh; dy++) {
        const y = y0 + dy;
        for (let dx = 0; dx < bw; dx++) {
          const x = x0 + dx;
          const i = y * w + x;
          const v = stdout[f + i];
          const bg =
            (stdout[f + i - 2] + stdout[f + i + 2] + stdout[f + i - 2 * w] + stdout[f + i + 2 * w]) * 0.25;
          const hp = Math.max(0, v - bg - 10);
          out[dy * bw + dx] = hp;
          mean += hp;
        }
      }
      mean /= out.length;
      let norm = 0;
      for (let i = 0; i < out.length; i++) {
        out[i] -= mean;
        norm += out[i] * out[i];
      }
      return { vec: out, norm: Math.sqrt(norm) };
    };

    const ncc = (a, b) => {
      if (a.norm < 1e-3 || b.norm < 1e-3) return 0;
      let dot = 0;
      for (let i = 0; i < a.vec.length; i++) dot += a.vec[i] * b.vec[i];
      return dot / (a.norm * b.norm);
    };

    const boolsToWindows = (flags) => {
      // Fill 1-2s interior dips (e.g. bright sky behind white text) so blur doesn't flicker mid-segment
      const smooth = flags.slice();
      for (let t = 1; t < smooth.length - 1; t++) {
        if (!smooth[t] && smooth[t - 1] && (smooth[t + 1] || (t + 2 < smooth.length && smooth[t + 2]))) {
          smooth[t] = true;
        }
      }
      const wins = [];
      let start = null;
      for (let t = 0; t < smooth.length; t++) {
        if (smooth[t] && start === null) start = t;
        if ((!smooth[t] || t === smooth.length - 1) && start !== null) {
          const end = smooth[t] ? t : t - 1;
          wins.push({
            startSec: Math.max(0, start - 0.5),
            endSec: Math.min(dur + 0.5, end + 0.9),
          });
          start = null;
        }
      }
      // Merge adjacent/overlapping windows
      const mergedWins = [];
      for (const tw of wins) {
        const prev = mergedWins[mergedWins.length - 1];
        if (prev && tw.startSec <= prev.endSec + 0.2) {
          prev.endSec = Math.max(prev.endSec, tw.endSec);
        } else {
          mergedWins.push({ ...tw });
        }
      }
      return mergedWins;
    };

    const scaleX = w / meta.width;
    const scaleY = h / meta.height;

    const trackedFlags = new Map();

    for (const z of zones) {
      if (z.detectedAtSec == null) continue;
      const x0 = Math.max(2, Math.min(w - 10, Math.round(z.x * scaleX)));
      const y0 = Math.max(2, Math.min(h - 10, Math.round(z.y * scaleY)));
      const bw = Math.max(8, Math.min(w - 2 - x0, Math.round(z.w * scaleX)));
      const bh = Math.max(8, Math.min(h - 2 - y0, Math.round(z.h * scaleY)));
      const refIdx = Math.max(0, Math.min(nFrames - 1, Math.round(z.detectedAtSec)));
      const ref = extractHighPass(refIdx, x0, y0, bw, bh);
      if (ref.norm < 1e-3) continue;

      const flags = new Array(nFrames).fill(false);
      let hits = 0;
      for (let t = 0; t < nFrames; t++) {
        const c = ncc(ref, extractHighPass(t, x0, y0, bw, bh));
        if (c >= 0.24) {
          flags[t] = true;
          hits++;
        }
      }

      // Stationary watermarks on non-IG clips (e.g. semi-transparent TikTok @handles over moving video)
      // should stay blurred full-duration if they span both halves, rather than flickering off on low NCC!
      const isFullSpanStationary = !isIgDownloaded && z.startSec <= 0.25 && z.endSec >= dur - 0.5;
      if (!isFullSpanStationary && hits > 0 && hits < nFrames) {
        trackedFlags.set(z, flags);
        z.timeWindows = boolsToWindows(flags);
      }
    }

    // If an IG mirror zone was synthesized (no direct detectedAtSec), give it the exact complement
    // of the tracked opposite corner so ONLY the active corner is blurred at any second!
    if (isIgDownloaded) {
      const primaryEntry = Array.from(trackedFlags.entries())[0];
      if (primaryEntry) {
        const [, primaryFlags] = primaryEntry;
        for (const z of zones) {
          if (z.detectedAtSec == null && !z.timeWindows) {
            const compFlags = primaryFlags.map((v) => !v);
            const compWins = boolsToWindows(compFlags);
            if (compWins.length > 0) {
              z.timeWindows = compWins;
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal: fallback to existing zone timing
  }
}
