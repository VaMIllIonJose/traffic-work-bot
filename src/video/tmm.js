import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { probeVideo } from './probe.js';
import { getStandardLayout } from '../offers/bannerLayout.js';

const run = promisify(execFile);
export const TMM_VARIANTS = [
  { id: 'classic', label: 'Классика' },
  { id: 'teaser', label: 'Тизер в начале' },
  { id: 'replay', label: 'Замедленный повтор' },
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
  const above = options.hookPosition === 'top';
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
  return { x, y: 1276, w, h, r: GLASS_R, wide: false, pill: true };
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
    eq: 'brightness=0.012:contrast=1.02:saturation=1.03',
    noise: 'alls=2:allf=t+u',
    audioRate: 48000,
    audioBitrate: '128k',
    pitchMult: 1.004,
    wmPos: [448, 1782],
  },
  {
    eq: 'brightness=-0.010:contrast=1.03:saturation=0.98',
    noise: 'alls=3:allf=t',
    audioRate: 44100,
    audioBitrate: '144k',
    pitchMult: 0.996,
    wmPos: [486, 1756],
  },
  {
    eq: 'brightness=0.018:contrast=0.99:saturation=1.05',
    noise: 'alls=2:allf=u',
    audioRate: 48000,
    audioBitrate: '112k',
    pitchMult: 1.006,
    wmPos: [412, 1804],
  },
];

function randomAppleCreationTime(seedOffset = 0) {
  const now = Date.now();
  const daysBack = 14 + Math.floor(Math.random() * 540) + seedOffset * 17;
  const jitterMs = Math.floor(Math.random() * 86_400_000);
  return new Date(now - daysBack * 86_400_000 - jitterMs).toISOString().replace(/\.\d{3}Z$/, '.000000Z');
}

export function tmmOverlay({ duration, template, options, variant, contact = tmmContact() }) {
  const { x, y } = tmmLayout(template, options);
  const events = [];
  const begin = Math.max(0.1, duration - Math.min(3.4, duration * 0.83));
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
  planeEvent(begin, tFlyOut, `\\move(${orbLeft - 52},${orbTop + 46},${restX},${restY},0,520)\\fad(90,0)\\fscx76\\fscy76\\frz-12\\t(0,520,\\fscx90\\fscy90\\frz0)`);
  if (tFlyOut < end) {
    planeEvent(tFlyOut, tReenter, `\\move(${restX},${restY},${orbLeft + 88},${orbTop - 38},0,340)\\fscx90\\fscy90\\frz0\\t(0,340,\\frz-10\\fscx98\\fscy98)`);
  }
  if (tReenter < end) {
    planeEvent(tReenter, end, `\\move(${orbLeft - 52},${orbTop + 46},${restX},${restY},0,480)\\fscx76\\fscy76\\frz-12\\t(0,480,\\fscx90\\fscy90\\frz0)`);
  }

  const text = ['Автопостинг таких видео → «TMM»', 'Видео постятся сами → «TMM»', 'Бот делает это сам → «TMM»'][variant];
  const handleFontSize = Math.min(58, Math.floor(880 / contact.length));
  events.push(`Dialogue: 3,${clock(begin)},${clock(end)},Sub,,0,0,0,,{\\an7\\pos(${x + 144},${y + 21})\\fad(145,0)\\blur0.6}${text}`);
  events.push(`Dialogue: 3,${clock(begin)},${clock(end)},Handle,,0,0,0,,{\\an7\\pos(${x + 142},${y + 60})\\fad(145,0)\\blur0.6}${contact}`);

  // Subtle translucent anti-duplicate watermark tag strictly after frame 0 (bare cover stays clean).
  const uniq = VARIANT_UNIQUIFY[variant] || VARIANT_UNIQUIFY[0];
  const bareTag = String(contact).replace(/^@/, '');
  const [wmX, wmY] = uniq.wmPos;
  events.push(`Dialogue: 1,0:00:00.05,${clock(end)},Sub,,0,0,0,,{\\an5\\pos(${wmX},${wmY})\\fs26\\1c&HFFFFFF&\\1a&HD4&\\3a&HFF&\\4a&HFF&\\shad0\\bord0}${bareTag}`);

  return '[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\nScaledBorderAndShadow: yes\nWrapStyle: 2\n' +
    '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    'Style: Sub,Segoe UI Semibold,36,&H00DCF2FF,&H00FFFFFF,&H00000000,&H98000000,-1,0,0,0,100,100,0.4,0,1,0,2.2,7,0,0,0,1\n' +
    `Style: Handle,Segoe UI,${handleFontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0.3,0,1,0,2.6,7,0,0,0,1\n` +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' + events.join('\n') + '\n';
}

function timeline(seconds, variant) {
  const clip = Math.round(Math.min(variant === 1 ? 1.1 : 1.8, seconds * 0.3) * 30) / 30;
  // Tease the moment without giving away the ending. Skip the final few frames on replay.
  const beforeEnd = variant === 1 ? Math.min(1.25, seconds * .13) : Math.min(.25, seconds * .03);
  const start = variant === 1 ? Math.round((seconds-clip)*15)/30 : Math.max(0, seconds - clip - beforeEnd);
  const speed = variant === 2 ? .75 : 1;
  return { start, clip, speed, duration: seconds + (variant === 0 ? 0 : clip / speed) };
}

async function encode(input, output, meta, index, template, options, contact, cwd, glassAssets) {
  const { start, clip, speed, duration } = timeline(meta.duration, index);
  const { x: px, y: py } = tmmLayout(template, options);
  const begin = Math.max(0.1, duration - Math.min(3.4, duration * 0.83));
  const ass = 'tmm-' + index + '.ass';
  await fs.writeFile(path.join(cwd, ass), tmmOverlay({ duration, template, options, variant: index, contact }));

  const sources = ['-i', input];
  const filters = [];
  let video = '0:v', audio = '0:a:0';
  if (index) {
    sources.push('-ss', start.toFixed(5), '-t', clip.toFixed(5), '-i', input);
    filters.push('[0:v]setpts=PTS-STARTPTS[main]',
      '[1:v]setpts=(PTS-STARTPTS)/' + speed + '[cut]');
    if (index === 1) {
      // Insert the teaser AFTER the bare cover. Do not replay the cover at the join.
      const layout = template==='triple_circle' && options.playerokLayout &&
        getStandardLayout(template,{offer:'playerok',mode:'standard',bannerPath:''},options.hookPosition==='top');
      const frames = Math.round(30 * meta.duration) + Math.round(30 * clip);
      filters.push(layout ? '[main]fps=30,split=3[head][rest][back]' : '[main]fps=30,split=2[head][rest]',
        '[head]trim=end_frame=1,setpts=PTS-STARTPTS[cover]',
        '[rest]trim=start_frame=1,setpts=PTS-STARTPTS[body]',
        '[cover][cut][body]concat=n=3:v=1:a=0,settb=1/30,setpts=N,tpad=stop_mode=clone:stop=2,fps=30,trim=end_frame='+frames+(layout?'[story]':'[edit]'));
      if (layout) {
        // Keep the background and ad on one continuous timeline through the cut.
        const y=layout.circleY;
        const mask=Buffer.alloc(920*920);
        for(let j=0;j<920;j++) for(let x=0;x<920;x++)
          mask[j*920+x]=Math.max(0,Math.min(255,(460-Math.hypot(x-459.5,j-459.5))*255));
        await fs.writeFile(path.join(cwd,'circle.pgm'),Buffer.concat([Buffer.from('P5\n920 920\n255\n'),mask]));
        filters.push('[back]settb=1/90000,setpts=PTS*'+duration/meta.duration+',fps=30,tpad=stop_mode=clone:stop=2,trim=end_frame='+frames+'[scene]',
          'movie=circle.pgm,format=gray,loop=loop=-1:size=1:start=0,fps=30[alpha]',
          '[story]crop=920:920:80:'+y+'[inside]',
          '[inside][alpha]alphamerge=shortest=1[round]',
          '[scene][round]overlay=80:'+y+':shortest=1[edit]');
      }
    } else {
      filters.push('[main][cut]concat=n=2:v=1:a=0[edit]');
    }
    if (meta.hasAudio) {
      filters.push('[0:a]asetpts=PTS-STARTPTS[maina]',
        '[1:a]asetpts=PTS-STARTPTS,atempo=' + speed + ',apad,atrim=duration=' + (clip / speed).toFixed(5) +
        ',afade=t=in:d=0.025,afade=t=out:st=' + (clip / speed - .04).toFixed(5) + ':d=0.04[cuta]');
      if (index === 1) {
        filters.push('[maina]asplit=2[ah][ar]',
          '[ah]atrim=end=0.033333,asetpts=PTS-STARTPTS[covera]',
          '[ar]atrim=start=0.033333,asetpts=PTS-STARTPTS[bodya]',
          '[covera][cuta][bodya]concat=n=3:v=0:a=1[mix]');
      } else {
        filters.push('[maina][cuta]concat=n=2:v=0:a=1[mix]');
      }
      audio = '[mix]';
    }
    video = 'edit';
  }

  // Liquid Glass inputs: mask, borderless glass RGBA, xmap, ymap
  const maskIdx = index ? 2 : 1;
  const glassIdx = maskIdx + 1;
  const xmapIdx = maskIdx + 2;
  const ymapIdx = maskIdx + 3;
  sources.push(
    '-loop', '1', '-framerate', '30', '-t', (duration+.2).toFixed(2), '-i', glassAssets.maskPng,
    '-loop', '1', '-framerate', '30', '-t', (duration+.2).toFixed(2), '-i', glassAssets.glassPng,
    '-f', 'rawvideo', '-pix_fmt', 'gray16le', '-s', `${GLASS_W}x${GLASS_H}`, '-i', glassAssets.xmapRaw,
    '-f', 'rawvideo', '-pix_fmt', 'gray16le', '-s', `${GLASS_W}x${GLASS_H}`, '-i', glassAssets.ymapRaw,
  );

  const uniq = VARIANT_UNIQUIFY[index] || VARIANT_UNIQUIFY[0];
  const enableExpr = `enable='gte(t,${begin.toFixed(3)})'`;
  const frameUniqFilter = `eq=${uniq.eq},noise=${uniq.noise}`;
  filters.push(
    `[${video}]fps=30,tpad=stop_mode=clone:stop=2,trim=end_frame=${Math.round(duration*30)},split=2[vbase][vforglass]`,
    `[vforglass]crop=${GLASS_W}:${GLASS_H}:${px}:${py},format=rgb24[gcrop]`,
    `[${xmapIdx}:v]loop=loop=-1:size=1:start=0,setpts=PTS-STARTPTS[xm]`,
    `[${ymapIdx}:v]loop=loop=-1:size=1:start=0,setpts=PTS-STARTPTS[ym]`,
    `[gcrop][xm][ym]remap,gblur=sigma=5.0,eq=brightness=0.03:contrast=1.06:saturation=1.35,format=rgba[grefract]`,
    `[${maskIdx}:v]format=gray[pmask]`,
    `[grefract][pmask]alphamerge,fade=t=in:st=${begin.toFixed(3)}:d=0.145:alpha=1[glass_bg]`,
    `[${glassIdx}:v]format=rgba,fade=t=in:st=${begin.toFixed(3)}:d=0.145:alpha=1[glass_fg]`,
    `[vbase][glass_bg]overlay=x=${px}:y=${py}:shortest=1:${enableExpr}[vg1]`,
    `[vg1][glass_fg]overlay=x=${px - GLASS_PAD}:y=${py - GLASS_PAD}:shortest=1:${enableExpr},${frameUniqFilter},ass=${ass}[out]`,
  );

  // Subtle unique audio fingerprint per variant (different sample rate, bitrate, and ±0.5% pitch).
  let finalAudioMap = audio;
  if (meta.hasAudio) {
    const srcAudioLabel = audio === '[mix]' ? '[mix]' : '[0:a]';
    const pitchedRate = Math.round(uniq.audioRate * uniq.pitchMult);
    const invTempo = (1 / uniq.pitchMult).toFixed(4);
    filters.push(
      `${srcAudioLabel}aresample=${uniq.audioRate},asetrate=${pitchedRate},aresample=${uniq.audioRate},atempo=${invTempo}[auniq]`
    );
    finalAudioMap = '[auniq]';
  }

  const fakeDate = randomAppleCreationTime(index);
  const rate = Math.min(6500, Math.floor(42 * 8192 / duration) - 192);
  if (rate < 550) throw new Error('Слишком длинное видео для отправки в Telegram');
  const args = ['-nostdin', '-v', 'error', '-y', ...sources, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
    '-map', '[out]', ...(meta.hasAudio ? ['-map', finalAudioMap, '-c:a', 'aac', '-b:a', uniq.audioBitrate, '-ar', String(uniq.audioRate)] : ['-an']),
    '-c:v', 'libx264', '-threads', '2', '-preset', CONFIG.ffmpegPreset, '-crf', String(19 + index), '-maxrate', rate + 'k', '-bufsize', rate * 2 + 'k',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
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

export async function makeTmmPack({ inputPath, dir, template, options = {}, contact = tmmContact(), only }) {
  const input = path.resolve(inputPath);
  const meta = await probeVideo(input);
  if (!meta.duration || meta.duration < 1 || meta.width !== 1080 || meta.height !== 1920) {
    throw new Error('Для TMM нужен вертикальный монтаж 1080 × 1920 от одной секунды');
  }
  await fs.mkdir(dir, { recursive: true });
  const glassAssets = await ensureLiquidGlassAssets();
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
