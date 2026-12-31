import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { probeVideo } from './probe.js';
// Frame zero is the clean cover. Display the CTA on every subsequent frame.
const CTA_START = 0.03;

const run = promisify(execFile);
export const TMM_VARIANTS = [
  { id: 'classic', label: 'Версия 1' },
  { id: 'teaser', label: 'Версия 2' },
  { id: 'replay', label: 'Версия 3' },
];

const GLASS_W = 780;
const GLASS_H = 144;
const GLASS_R = 72;
const GLASS_PAD = 40;
const GLASS_CW = GLASS_W + GLASS_PAD * 2;
const GLASS_CH = GLASS_H + GLASS_PAD * 2;
const GLASS_ORB_R = 50;
const GLASS_ORB_OFFSET_X = 22;
const GLASS_ORB_OFFSET_Y = 22;

export function tmmContact() {
  const name = (process.env.TMM_CONTACT || 'ferarristradale').trim().replace(/^@/, '');
  if (!/^[a-zA-Z0-9_]{5,32}$/.test(name)) throw new Error('Проверь ник в TMM_CONTACT');
  return '@' + name;
}

export function tmmLayout(template, options = {}) {
  const above = options.hookPosition === 'top' || options.hookPosition === 'none';
  const w = GLASS_W;
  const h = GLASS_H;
  const x = Math.round((1080 - w) / 2); // 150
  if (!['triple_circle', 'triple_square'].includes(template)) {
    return { x, y: 1340, w, h, r: GLASS_R, wide: false, pill: true };
  }
  // Never cover the top or bottom hook strip: float the Liquid Glass pill cleanly below all text/banners.
  if (options.playerokLayout) {
    return { x, y: above ? 1524 : 1605, w, h, r: GLASS_R, wide: false, pill: true };
  }
  if (above) return { x, y: 1264, w, h, r: GLASS_R, wide: false, pill: true };
  return { x, y: 1460, w, h, r: GLASS_R, wide: false, pill: true };
}

const clock = t => {
  const cs = Math.max(0, Math.round(t * 100));
  const pad = n => String(n).padStart(2, '0');
  return '0:' + pad(Math.floor(cs / 6000)) + ':' + pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100);
};

const clamp01 = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function capsuleSdf(x, y) {
  const dx = Math.max(0, Math.abs(x - GLASS_CW / 2) - (GLASS_W / 2 - GLASS_R));
  const dy = y - GLASS_CH / 2;
  return Math.hypot(dx, dy) - GLASS_R;
}

let glassAssetsPromise = null;
async function ensureLiquidGlassAssets() {
  const dir = path.join(PATHS.data, 'masks', `tmm-glass-${GLASS_W}x${GLASS_H}`);
  const maskPng = path.join(dir, 'mask.png');
  const glassPng = path.join(dir, 'glass.png');
  const xmapRaw = path.join(dir, 'xmap.raw');
  const ymapRaw = path.join(dir, 'ymap.raw');
  const allReady = await Promise.all(
    [maskPng, glassPng, xmapRaw, ymapRaw].map(p => fs.access(p).then(() => true, () => false))
  );
  if (allReady.every(Boolean)) {
    return { maskPng, glassPng, xmapRaw, ymapRaw };
  }
  if (glassAssetsPromise) return glassAssetsPromise;
  glassAssetsPromise = (async () => {
    await fs.mkdir(dir, { recursive: true });
    const maskBuf = Buffer.alloc(GLASS_W * GLASS_H);
    const xmapBuf = Buffer.alloc(GLASS_W * GLASS_H * 2);
    const ymapBuf = Buffer.alloc(GLASS_W * GLASS_H * 2);
    for (let y = 0; y < GLASS_H; y++) {
      for (let x = 0; x < GLASS_W; x++) {
        const gx = x + GLASS_PAD;
        const gy = y + GLASS_PAD;
        const d = capsuleSdf(gx, gy);
        maskBuf[y * GLASS_W + x] = Math.round(clamp01(0.5 - d / 1.4) * 255);
        let sx = x;
        let sy = y;
        if (d < 2 && d > -28) {
          const eps = 0.75;
          const nx = (capsuleSdf(gx + eps, gy) - capsuleSdf(gx - eps, gy)) / (2 * eps);
          const ny = (capsuleSdf(gx, gy + eps) - capsuleSdf(gx, gy - eps)) / (2 * eps);
          const bevel = Math.pow(smoothstep(-28, 0, d), 1.65) * 15.5;
          sx = clamp01(x - nx * bevel, 0, GLASS_W - 1);
          sy = clamp01(y - ny * bevel, 0, GLASS_H - 1);
        }
        const idx = (y * GLASS_W + x) * 2;
        xmapBuf.writeUInt16LE(Math.round(sx), idx);
        ymapBuf.writeUInt16LE(Math.round(sy), idx);
      }
    }
    const maskRaw = path.join(dir, 'mask.raw');
    await fs.writeFile(maskRaw, maskBuf);
    await fs.writeFile(xmapRaw, xmapBuf);
    await fs.writeFile(ymapRaw, ymapBuf);
    await run(CONFIG.ffmpegBin, [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${GLASS_W}x${GLASS_H}`, '-i', maskRaw,
      '-frames:v', '1', maskPng,
    ]);
    await fs.rm(maskRaw, { force: true });

    const buf = Buffer.alloc(GLASS_CW * GLASS_CH * 4);
    const orbCx = GLASS_PAD + GLASS_ORB_OFFSET_X + GLASS_ORB_R;
    const orbCy = GLASS_PAD + GLASS_ORB_OFFSET_Y + GLASS_ORB_R;
    for (let y = 0; y < GLASS_CH; y++) {
      for (let x = 0; x < GLASS_CW; x++) {
        const d = capsuleSdf(x, y);
        const ds = capsuleSdf(x, y - 12);
        let outR = 0, outG = 0, outB = 0, outA = 0;
        if (d > -0.5) {
          const outsideMask = clamp01((d + 0.5) / 1.5);
          outA = Math.exp(-(Math.max(0, ds) * Math.max(0, ds)) / (2 * 14 * 14)) * 0.36 * outsideMask;
        }
        const inAlpha = clamp01(0.5 - d / 1.35);
        if (inAlpha > 0) {
          const ny = (y - GLASS_PAD) / GLASS_H;
          const nx = (x - GLASS_PAD) / GLASS_W;
          let r = 12, g = 14, b = 22;
          let a = 0.09 * (0.8 + 0.35 * ny);

          const sheen = Math.pow(clamp01(1.0 - ny * 1.28), 2.2) * (0.62 + 0.38 * Math.cos((nx - 0.26) * Math.PI));
          if (sheen > 0) {
            const sa = sheen * 0.16;
            const na = a + sa * (1 - a);
            r = (r * a + 255 * sa * (1 - a)) / (na || 1);
            g = (g * a + 255 * sa * (1 - a)) / (na || 1);
            b = (b * a + 255 * sa * (1 - a)) / (na || 1);
            a = na;
          }

          // Subtle inner crystal caustic volume (zero outer white border)
          if (d > -13 && d < -0.8) {
            const band = Math.sin(clamp01((-d - 0.8) / 12.2) * Math.PI);
            const topLight = clamp01(0.75 - ny * 1.35);
            const botLight = clamp01(ny * 1.35 - 0.55);
            const ca = band * (topLight * 0.20 + botLight * 0.11);
            if (ca > 0) {
              const na = a + ca * (1 - a);
              r = (r * a + 255 * ca * (1 - a)) / (na || 1);
              g = (g * a + 250 * ca * (1 - a)) / (na || 1);
              b = (b * a + 245 * ca * (1 - a)) / (na || 1);
              a = na;
            }
          }

          const ga = a * inAlpha;
          const fa = ga + outA * (1 - ga);
          outR = (r * ga + outR * outA * (1 - ga)) / (fa || 1);
          outG = (g * ga + outG * outA * (1 - ga)) / (fa || 1);
          outB = (b * ga + outB * outA * (1 - ga)) / (fa || 1);
          outA = fa;

          // Translucent glossy Telegram orb (no border)
          const od = Math.hypot(x - orbCx, y - orbCy) - GLASS_ORB_R;
          const odShadow = Math.hypot(x - orbCx, y - (orbCy + 4)) - GLASS_ORB_R;
          if (od > -0.5 && odShadow < 12) {
            const sDist = Math.max(0, odShadow);
            const osa = Math.exp(-(sDist * sDist) / 50) * 0.24 * clamp01((od + 0.5) / 1.5);
            const nfa = osa + outA * (1 - osa);
            outR = (outR * outA * (1 - osa)) / (nfa || 1);
            outG = (outG * outA * (1 - osa)) / (nfa || 1);
            outB = (outB * outA * (1 - osa)) / (nfa || 1);
            outA = nfa;
          }
          const oa = clamp01(0.5 - od / 1.3);
          if (oa > 0) {
            const ony = (y - (orbCy - GLASS_ORB_R)) / (GLASS_ORB_R * 2);
            const onx = (x - (orbCx - GLASS_ORB_R)) / (GLASS_ORB_R * 2);
            let tr = 58 * (1 - ony) + 22 * ony;
            let tg = 194 * (1 - ony) + 126 * ony;
            let tb = 255 * (1 - ony) + 228 * ony;
            const hl = Math.pow(clamp01(1 - Math.hypot(onx - 0.34, ony - 0.22) * 1.55), 2.0) * 0.36;
            tr += (255 - tr) * hl;
            tg += (255 - tg) * hl;
            tb += (255 - tb) * hl;
            const effOa = oa * 0.84;
            const nfa = effOa + outA * (1 - effOa);
            outR = (tr * effOa + outR * outA * (1 - effOa)) / (nfa || 1);
            outG = (tg * effOa + outG * outA * (1 - effOa)) / (nfa || 1);
            outB = (tb * effOa + outB * outA * (1 - effOa)) / (nfa || 1);
            outA = nfa;
          }
        }
        const idx = (y * GLASS_CW + x) * 4;
        buf[idx] = Math.round(clamp01(outR / 255) * 255);
        buf[idx + 1] = Math.round(clamp01(outG / 255) * 255);
        buf[idx + 2] = Math.round(clamp01(outB / 255) * 255);
        buf[idx + 3] = Math.round(clamp01(outA) * 255);
      }
    }
    const glassRaw = path.join(dir, 'glass.raw');
    await fs.writeFile(glassRaw, buf);
    await run(CONFIG.ffmpegBin, [
      '-nostdin', '-v', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${GLASS_CW}x${GLASS_CH}`, '-i', glassRaw,
      '-frames:v', '1', glassPng,
    ]);
    await fs.rm(glassRaw, { force: true });
    return { maskPng, glassPng, xmapRaw, ymapRaw };
  })();
  try {
    return await glassAssetsPromise;
  } finally {
    glassAssetsPromise = null;
  }
}

// Vector overlay rendered by libass: animated paper plane (clipped to the glossy orb) + crisp typography.
const VARIANT_UNIQUIFY = [
  {
    geoFilter: 'scale=1092:1942:flags=lanczos,crop=1080:1920:4:8,setsar=1',
    eq: 'brightness=0.012:contrast=1.02:saturation=1.03',
    noise: 'alls=2:allf=t+u',
    audioRate: 48000,
    audioBitrate: '192k',
    pitchMult: 1.018,
    audioEq: 'equalizer=f=320:t=q:w=1.2:g=1.4,equalizer=f=2400:t=q:w=1.4:g=-1.3,equalizer=f=6200:t=q:w=1.5:g=1.2',
    roomNoiseColor: 'pink',
    roomNoiseAmp: 0.0015,
    wmPos: [448, 1782],
  },
  {
    geoFilter: 'scale=1100:1956:flags=lanczos,crop=1080:1920:14:16,setsar=1',
    eq: 'brightness=-0.010:contrast=1.03:saturation=0.98',
    noise: 'alls=3:allf=t',
    audioRate: 48000,
    audioBitrate: '160k',
    pitchMult: 0.981,
    audioEq: 'equalizer=f=240:t=q:w=1.3:g=-1.4,equalizer=f=1850:t=q:w=1.2:g=1.5,equalizer=f=5400:t=q:w=1.4:g=-1.1',
    roomNoiseColor: 'brown',
    roomNoiseAmp: 0.0018,
    wmPos: [486, 1756],
  },
  {
    geoFilter: 'scale=1108:1970:flags=lanczos,crop=1080:1920:22:20,setsar=1',
    eq: 'brightness=0.018:contrast=0.99:saturation=1.05',
    noise: 'alls=2:allf=u',
    audioRate: 48000,
    audioBitrate: '176k',
    pitchMult: 1.024,
    audioEq: 'equalizer=f=420:t=q:w=1.1:g=-1.2,equalizer=f=3100:t=q:w=1.3:g=1.6,equalizer=f=7500:t=q:w=1.5:g=1.3',
    roomNoiseColor: 'pink',
    roomNoiseAmp: 0.0013,
    wmPos: [412, 1804],
  },
];

function randomAppleCreationTime(seedOffset = 0) {
  const now = Date.now();
  const daysBack = 14 + Math.floor(Math.random() * 540) + seedOffset * 17;
  const jitterMs = Math.floor(Math.random() * 86_400_000);
  return new Date(now - daysBack * 86_400_000 - jitterMs).toISOString().replace(/\.\d{3}Z$/, '.000000Z');
}

export function tmmOverlay({ duration, template, options, variant, contact = tmmContact(), preview = false }) {
  const { x, y } = tmmLayout(template, options);
  const events = [];
  const begin = CTA_START;
  const end = duration + 0.25;

  const orbLeft = x + GLASS_ORB_OFFSET_X;
  const orbTop = y + GLASS_ORB_OFFSET_Y;
  const cx = orbLeft + GLASS_ORB_R;
  const cy = orbTop + GLASS_ORB_R;
  const cr = GLASS_ORB_R;

  const planePath = 'm 2 50 b 0 49 1 46 5 44 l 64 20 b 70 17 73 19 72 26 l 62 77 b 61 81 58 83 54 80 l 32 64 b 30 62 30 61 33 58 l 56 36 b 57 34 56 34 54 35 l 24 55 b 22 57 20 57 17 56 l 2 50';
  const circleClip = `\\clip(m ${cx} ${cy - cr} b ${cx + 28} ${cy - cr} ${cx + cr} ${cy - 28} ${cx + cr} ${cy} b ${cx + cr} ${cy + 28} ${cx + 28} ${cy + cr} ${cx} ${cy + cr} b ${cx - 28} ${cy + cr} ${cx - cr} ${cy + 28} ${cx - cr} ${cy} b ${cx - cr} ${cy - 28} ${cx - 28} ${cy - cr} ${cx} ${cy - cr})`;
  const planeEvent = (t0, t1, tags) => {
    if (t1 <= t0) return;
    events.push('Dialogue: 2,' + clock(t0) + ',' + clock(t1) + ',Handle,,0,0,0,,{\\an7\\p1\\1c&HFFFFFF&' + circleClip + '\\shad1.5\\4c&H000000&\\4a&HB8&' + tags + '}' + planePath);
  };
  const restX = orbLeft + 15;
  const restY = orbTop + 4;
  const tFlyOut = Math.min(end, begin + 1.65);
  const tReenter = Math.min(end, tFlyOut + 0.34);
  planeEvent(begin, tFlyOut, `\\pos(${restX},${restY})\\fscx90\\fscy90`);
  if (tFlyOut < end) {
    planeEvent(tFlyOut, tReenter, `\\move(${restX},${restY},${orbLeft + 88},${orbTop - 38},0,340)\\fscx90\\fscy90\\frz0\\t(0,340,\\frz-10\\fscx98\\fscy98)`);
  }
  if (tReenter < end) {
    planeEvent(tReenter, end, `\\move(${orbLeft - 52},${orbTop + 46},${restX},${restY},0,480)\\fscx76\\fscy76\\frz-12\\t(0,480,\\fscx90\\fscy90\\frz0)`);
  }

  const text = ['Хочешь так же? Напиши «TMM»', 'Нужен бот? Напиши «TMM»', 'Как это сделать? Пиши «TMM»'][variant];
  const handleFontSize = Math.min(58, Math.floor(880 / contact.length));
  events.push(`Dialogue: 3,${clock(begin)},${clock(end)},Sub,,0,0,0,,{\\an7\\pos(${x + 144},${y + 21})\\blur0.35}${text}`);
  events.push(`Dialogue: 3,${clock(begin)},${clock(end)},Handle,,0,0,0,,{\\an7\\pos(${x + 142},${y + 60})\\blur0.35}${contact}`);

  // Subtle translucent anti-duplicate watermark tag strictly after frame 0 (bare cover stays clean).
  const uniq = VARIANT_UNIQUIFY[variant] || VARIANT_UNIQUIFY[0];
  const bareTag = String(contact).replace(/^@/, '');
  const [wmX, wmY] = uniq.wmPos;
  if (!preview) events.push(`Dialogue: 1,0:00:00.05,${clock(end)},Sub,,0,0,0,,{\\an5\\pos(${wmX},${wmY})\\fs26\\1c&HFFFFFF&\\1a&HD4&\\3a&HFF&\\4a&HFF&\\shad0\\bord0}${bareTag}`);

  return '[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nScaledBorderAndShadow: yes\nWrapStyle: 2\n' +
    '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    'Style: Sub,Segoe UI Semibold,40,&H00DCF2FF,&H00FFFFFF,&H00000000,&H98000000,-1,0,0,0,100,100,0.4,0,1,0,2.2,7,0,0,0,1\n' +
    `Style: Handle,Segoe UI,${handleFontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0.3,0,1,0,2.6,7,0,0,0,1\n` +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + events.join('\n') + '\n';
}

function timeline(seconds) {
  // Keep original video structure and duration intact across all 3 uniquely encoded versions.
  return { start: 0, clip: 0, speed: 1, duration: seconds };
}

async function glassGraph({ input, meta, index, template, options, contact, cwd, glassAssets, preview = false }) {
  const { duration } = timeline(meta.duration);
  const { x: px, y: py } = tmmLayout(template, options);
  const begin = CTA_START;
  const ass = 'tmm-' + index + '.ass';
  await fs.writeFile(path.join(cwd, ass), tmmOverlay({ duration, template, options, variant: index, contact, preview }));

  const sources = ['-i', input];
  const filters = [];
  const video = '0:v';

  // Liquid Glass inputs: mask, borderless glass RGBA, xmap, ymap
  const maskIdx = 1;
  const glassIdx = 2;
  const xmapIdx = 3;
  const ymapIdx = 4;
  sources.push(
    '-loop', '1', '-framerate', '30', '-t', (duration+.2).toFixed(2), '-i', glassAssets.maskPng,
    '-loop', '1', '-framerate', '30', '-t', (duration+.2).toFixed(2), '-i', glassAssets.glassPng,
    '-f', 'rawvideo', '-pix_fmt', 'gray16le', '-s', `${GLASS_W}x${GLASS_H}`, '-i', glassAssets.xmapRaw,
    '-f', 'rawvideo', '-pix_fmt', 'gray16le', '-s', `${GLASS_W}x${GLASS_H}`, '-i', glassAssets.ymapRaw,
  );

  const uniq = VARIANT_UNIQUIFY[index] || VARIANT_UNIQUIFY[0];
  const enableExpr = `enable='gte(t,${begin.toFixed(3)})'`;
  const geoShift = preview ? '' : `,${uniq.geoFilter}`;
  const frameUniqFilter = preview ? 'null' : `eq=${uniq.eq},noise=${uniq.noise}`;
  filters.push(
    `[${video}]fps=30${geoShift},tpad=stop_mode=clone:stop=2,trim=end_frame=${Math.round(duration*30)},split=2[vbase][vforglass]`,
    `[vforglass]crop=${GLASS_W}:${GLASS_H}:${px}:${py},format=rgb24[gcrop]`,
    `[${xmapIdx}:v]loop=loop=-1:size=1:start=0,setpts=PTS-STARTPTS[xm]`,
    `[${ymapIdx}:v]loop=loop=-1:size=1:start=0,setpts=PTS-STARTPTS[ym]`,
    `[gcrop][xm][ym]remap,gblur=sigma=5.0,eq=brightness=0.03:contrast=1.06:saturation=1.35,format=rgba[grefract]`,
    `[${maskIdx}:v]format=gray[pmask]`,
    `[grefract][pmask]alphamerge[glass_bg]`,
    `[${glassIdx}:v]format=rgba[glass_fg]`,
    `[vbase][glass_bg]overlay=x=${px}:y=${py}:shortest=1:${enableExpr}[vg1]`,
    `[vg1][glass_fg]overlay=x=${px - GLASS_PAD}:y=${py - GLASS_PAD}:shortest=1:${enableExpr},${frameUniqFilter},ass=${ass}[out]`,
  );

  return { sources, filters, duration };
}

// Only pending owner previews need a separate clean input for MULTIPLY.
export const tmmBasePath = previewPath => previewPath + '.tmm-base.mp4';

export async function discardTmmBase(item) {
  if (!item.rendered_path || !JSON.parse(item.render_options || '{}').tmmPreview) return;
  await fs.rm(tmmBasePath(item.rendered_path), { force: true }).catch(err =>
    console.warn('[TMM] Clean input cleanup failed:', err.message));
}

export async function renderTmmPreview(outputPath, template, options) {
  const output = path.resolve(outputPath);
  const input = tmmBasePath(output);
  const meta = await probeVideo(input);
  const glassAssets = await ensureLiquidGlassAssets();
  const cwd = await fs.mkdtemp(path.join(path.dirname(output), '.preview-'));
  try {
    const { sources, filters } = await glassGraph({
      input, meta, template, options, index: 0, preview: true, cwd, glassAssets,
    });
    const rate = Math.min(8500, Math.floor(42 * 8192 / meta.duration) - 200);
    if (rate < 550) throw new Error('Слишком длинное видео для отправки в Telegram');
    const previewCrf = Math.min(18, Number(CONFIG.ffmpegCrf) || 18);
    await run(CONFIG.ffmpegBin, [
      '-nostdin', '-v', 'error', '-y', ...sources, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
      '-map', '[out]', '-map', '0:a:0?', '-c:a', 'copy',
      '-c:v', 'libx264', '-threads', '2', '-preset', CONFIG.ffmpegPreset, '-crf', String(previewCrf),
      '-maxrate', rate + 'k', '-bufsize', rate * 2 + 'k', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-movflags', '+faststart', output,
    ], { cwd, timeout: 300000, maxBuffer: 2 ** 20 });
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}

async function encode(input, output, meta, index, template, options, contact, cwd, glassAssets) {
  const audio = '0:a:0';
  const uniq = VARIANT_UNIQUIFY[index];
  // A plain pack never loads the contact, ASS text (including the faint handle) or glass assets.
  const { sources, filters, duration } = contact
    ? await glassGraph({input, meta, index, template, options, contact, cwd, glassAssets})
    : { sources: ['-i', input], duration: meta.duration,
        filters: [`[0:v]fps=30,${uniq.geoFilter},eq=${uniq.eq},noise=${uniq.noise}[out]`] };
  // Distinct anti-ACRCloud acoustic signature per variant: ±1.8–2.4% formant/pitch shift,
  // 3-band parametric EQ, subtle organic room-tone noise bed, and -14 LUFS loudness mastering.
  let finalAudioMap = audio;
  if (meta.hasAudio) {
    const srcAudioLabel = audio === '[mix]' ? '[mix]' : '[0:a]';
    const pitchedRate = Math.round(uniq.audioRate * uniq.pitchMult);
    const invTempo = (1 / uniq.pitchMult).toFixed(5);
    const noiseSeed = 1000 + index * 7919 + Math.floor(Math.random() * 5000);
    const durStr = duration.toFixed(3);
    filters.push(
      `anoisesrc=color=${uniq.roomNoiseColor}:r=${uniq.audioRate}:a=${uniq.roomNoiseAmp}:d=${durStr}:s=${noiseSeed},aformat=channel_layouts=stereo[amb_${index}]`,
      `${srcAudioLabel}aresample=${uniq.audioRate},asetrate=${pitchedRate},aresample=${uniq.audioRate},atempo=${invTempo},${uniq.audioEq},aformat=channel_layouts=stereo[avoice_${index}]`,
      `[avoice_${index}][amb_${index}]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,loudnorm=I=-14:TP=-1.0:LRA=11,aresample=${uniq.audioRate},atrim=0:${durStr},asetpts=PTS-STARTPTS[auniq]`
    );
    finalAudioMap = '[auniq]';
  }

  const fakeDate = randomAppleCreationTime(index);
  const rate = Math.min(9500, Math.floor(42 * 8192 / duration) - 200);
  if (rate < 550) throw new Error('Слишком длинное видео для отправки в Telegram');
  const args = ['-nostdin', '-v', 'error', '-y', ...sources, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
    '-map', '[out]', ...(meta.hasAudio ? ['-map', finalAudioMap, '-c:a', 'aac', '-b:a', uniq.audioBitrate, '-ar', String(uniq.audioRate)] : ['-an']),
    '-c:v', 'libx264', '-threads', '2', '-preset', CONFIG.ffmpegPreset, '-crf', String(18 + index), '-maxrate', rate + 'k', '-bufsize', rate * 2 + 'k',
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart',
    '-map_metadata', '-1',
    '-metadata', `creation_time=${fakeDate}`,
    '-metadata:s:v:0', `creation_time=${fakeDate}`,
    '-metadata:s:v:0', 'handler_name=ISO Media file produced by Apple Inc.',
    '-metadata:s:a:0', `creation_time=${fakeDate}`,
    output];
  await run(CONFIG.ffmpegBin, args, { cwd, timeout: 300000, maxBuffer: 2 ** 20 });
  const result = await probeVideo(output);
  if (result.sizeBytes > 49_000_000 || result.width !== meta.width || result.height !== meta.height ||
    Math.abs(result.duration - duration) > .22 || result.hasAudio !== meta.hasAudio) throw new Error('Проверка экспорта TMM не пройдена');
  return { ...TMM_VARIANTS[index], file: path.basename(output), duration: result.duration };
}

export async function makeTmmPack({ inputPath, dir, template, options = {}, contact = null, only }) {
  const input = path.resolve(inputPath);
  const meta = await probeVideo(input);
  if (!meta.duration || meta.duration < 1 || meta.width !== 1080 || meta.height !== 1920) {
    throw new Error('Для TMM нужен вертикальный монтаж 1080 × 1920 от одной секунды');
  }
  await fs.mkdir(dir, { recursive: true });
  const glassAssets = contact ? await ensureLiquidGlassAssets() : null;
  const cwd = await fs.mkdtemp(path.join(path.resolve(dir), '.render-'));
  const files = [];
  try {
    for (const [index, spec] of TMM_VARIANTS.entries()) {
      if (only && only !== spec.id) continue;
      const output = path.join(cwd, spec.id + '.mp4');
      files.push(await encode(input, output, meta, index, template, options, contact, cwd, glassAssets));
    }
    for (const { file } of files) await fs.rename(path.join(cwd, file), path.join(dir, file));
    return files;
  } finally {
    await fs.rm(cwd, { force: true, recursive: true });
  }
}
