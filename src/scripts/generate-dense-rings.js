import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CONFIG, PATHS } from '../config.js';

const SIZE = 480;
const FPS = 30;
const DURATION_SEC = 28;
const TOTAL_FRAMES = FPS * DURATION_SEC;

const DENSE_THEMES = [
  {
    name: 'rings_dense_1_pastel',
    label: 'Плотная спираль — Пастель',
    palette: [
      [216, 174, 255],
      [174, 210, 255],
      [244, 182, 224],
      [168, 232, 232],
    ],
    ballColor: [255, 250, 255],
  },
  {
    name: 'rings_dense_2_sunset',
    label: 'Плотная спираль — Закат',
    palette: [
      [255, 206, 128],
      [245, 162, 132],
      [224, 160, 228],
      [255, 228, 168],
    ],
    ballColor: [255, 252, 235],
  },
  {
    name: 'rings_dense_3_neon',
    label: 'Плотная спираль — Неон Циан',
    palette: [
      [110, 235, 255],
      [130, 185, 255],
      [182, 148, 255],
      [120, 245, 215],
    ],
    ballColor: [235, 255, 255],
  },
  {
    name: 'rings_dense_4_ice',
    label: 'Плотная спираль — Серебро / Лёд',
    palette: [
      [232, 238, 246],
      [196, 210, 228],
      [216, 224, 238],
      [178, 198, 220],
    ],
    ballColor: [255, 255, 255],
  },
];

function normalizeAngle(a) {
  let x = a % (Math.PI * 2);
  if (x < 0) x += Math.PI * 2;
  return x;
}

function angleInGap(angle, gapCenter, gapHalf) {
  const diff = Math.abs(normalizeAngle(angle - gapCenter + Math.PI) - Math.PI);
  return diff <= gapHalf;
}

function setPixelBlend(buf, x, y, r, g, b, alpha = 1) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || alpha <= 0) return;
  const idx = (y * SIZE + x) * 3;
  if (alpha >= 0.99) {
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
  } else {
    buf[idx] = Math.min(255, Math.round(buf[idx] * (1 - alpha) + r * alpha));
    buf[idx + 1] = Math.min(255, Math.round(buf[idx + 1] * (1 - alpha) + g * alpha));
    buf[idx + 2] = Math.min(255, Math.round(buf[idx + 2] * (1 - alpha) + b * alpha));
  }
}

function drawFilledCircle(buf, cx, cy, radius, r, g, b, alpha = 1) {
  const r2 = radius * radius;
  const minX = Math.max(0, Math.floor(cx - radius - 1));
  const maxX = Math.min(SIZE - 1, Math.ceil(cx + radius + 1));
  const minY = Math.max(0, Math.floor(cy - radius - 1));
  const maxY = Math.min(SIZE - 1, Math.ceil(cy + radius + 1));
  for (let y = minY; y <= maxY; y++) {
    const dy = y - cy;
    for (let x = minX; x <= maxX; x++) {
      const dx = x - cx;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r2) {
        const dist = Math.sqrt(d2);
        const edge = Math.min(1, Math.max(0, radius - dist + 0.8));
        setPixelBlend(buf, x, y, r, g, b, alpha * edge);
      }
    }
  }
}

async function generateDenseRingVideo(theme, outPath) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;

  // 26 tightly-packed concentric rings (nearly flush!) forming a smooth hypnotic spiral gap
  const RING_COUNT = 26;
  const START_R = 40;
  const STEP_R = 7.4;
  const THICK = 5.4;

  const createRings = () =>
    Array.from({ length: RING_COUNT }, (_, i) => ({
      radius: START_R + i * STEP_R,
      thickness: THICK,
      // Phase-shifted gaps create the iconic spiral cutout!
      gapCenter: normalizeAngle(i * 0.14),
      gapHalf: 0.42,
      rotSpeed: 0.028 + i * 0.0004,
      color: theme.palette[i % theme.palette.length],
      alive: true,
    }));

  // Precompute polar lookup (radius, angle) for every pixel in 480x480 -> blazing fast rendering!
  const pixR = new Float32Array(SIZE * SIZE);
  const pixA = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    const dy = y - cy;
    for (let x = 0; x < SIZE; x++) {
      const dx = x - cx;
      const idx = y * SIZE + x;
      pixR[idx] = Math.hypot(dx, dy);
      pixA[idx] = normalizeAngle(Math.atan2(dy, dx));
    }
  }

  let rings = createRings();
  let bx = cx + 6;
  let by = cy - 10;
  let vx = 4.2;
  let vy = -3.1;
  const ballR = 8.0;
  const gravity = 0.25;
  const trail = [];
  const particles = [];

  const ff = spawn(
    CONFIG.ffmpegBin,
    [
      '-y',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      '-s', `${SIZE}x${SIZE}`,
      '-r', String(FPS),
      '-i', 'pipe:0',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outPath,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] }
  );

  let stderr = '';
  ff.stderr.on('data', (d) => (stderr += d.toString()));

  const frameBuf = Buffer.alloc(SIZE * SIZE * 3);
  const maxRingR = START_R + (RING_COUNT - 1) * STEP_R + THICK;

  for (let f = 0; f < TOTAL_FRAMES; f++) {
    frameBuf.fill(0);

    for (const rg of rings) {
      if (rg.alive) rg.gapCenter = normalizeAngle(rg.gapCenter + rg.rotSpeed);
    }

    // Physics sub-steps
    for (let s = 0; s < 2; s++) {
      vy += gravity * 0.5;
      bx += vx * 0.5;
      by += vy * 0.5;

      const dx = bx - cx;
      const dy = by - cy;
      const dist = Math.hypot(dx, dy) || 0.001;
      const ang = normalizeAngle(Math.atan2(dy, dx));

      const activeRing = rings.find((rg) => rg.alive);
      if (activeRing) {
        if (dist + ballR >= activeRing.radius - activeRing.thickness / 2) {
          if (angleInGap(ang, activeRing.gapCenter, activeRing.gapHalf + 0.08)) {
            activeRing.alive = false;
            for (let p = 0; p < 22; p++) {
              const pa = (p / 22) * Math.PI * 2 + Math.random() * 0.2;
              const spd = 1.6 + Math.random() * 3.4;
              particles.push({
                x: cx + Math.cos(pa) * activeRing.radius,
                y: cy + Math.sin(pa) * activeRing.radius,
                vx: Math.cos(pa) * spd,
                vy: Math.sin(pa) * spd,
                life: 1.0,
                color: activeRing.color,
              });
            }
          } else {
            const nx = dx / dist;
            const ny = dy / dist;
            const dot = vx * nx + vy * ny;
            if (dot > 0) {
              vx = (vx - 2 * dot * nx) * 1.01;
              vy = (vy - 2 * dot * ny) * 1.01;
              const spd = Math.hypot(vx, vy);
              if (spd > 11.2) {
                vx = (vx / spd) * 11.2;
                vy = (vy / spd) * 11.2;
              }
            }
            const push = activeRing.radius - activeRing.thickness / 2 - ballR - 0.4;
            bx = cx + nx * push;
            by = cy + ny * push;
          }
        }
      } else if (dist > SIZE * 0.48) {
        rings = createRings();
        bx = cx + (Math.random() - 0.5) * 10;
        by = cy - 8;
        vx = (Math.random() > 0.5 ? 1 : -1) * 4.2;
        vy = -3.0;
        trail.length = 0;
      }
    }

    // Fast polar pixel render of all 26 flush rings
    for (let i = 0; i < SIZE * SIZE; i++) {
      const r = pixR[i];
      if (r < START_R - THICK || r > maxRingR) continue;
      const ringIdx = Math.round((r - START_R) / STEP_R);
      if (ringIdx < 0 || ringIdx >= RING_COUNT) continue;
      const rg = rings[ringIdx];
      if (!rg.alive) continue;
      const dr = Math.abs(r - rg.radius);
      if (dr > rg.thickness * 0.5) continue;
      if (angleInGap(pixA[i], rg.gapCenter, rg.gapHalf)) continue;

      const edge = dr > rg.thickness * 0.5 - 0.8 ? (rg.thickness * 0.5 - dr) / 0.8 : 1.0;
      const o = i * 3;
      frameBuf[o] = Math.round(rg.color[0] * edge);
      frameBuf[o + 1] = Math.round(rg.color[1] * edge);
      frameBuf[o + 2] = Math.round(rg.color[2] * edge);
    }

    // Particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.life -= 0.05;
      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      drawFilledCircle(frameBuf, p.x, p.y, 2.4, p.color[0], p.color[1], p.color[2], p.life);
    }

    // Trail & ball
    trail.push({ x: bx, y: by });
    if (trail.length > 9) trail.shift();
    for (let i = 0; i < trail.length; i++) {
      const frac = (i + 1) / trail.length;
      drawFilledCircle(
        frameBuf,
        trail[i].x,
        trail[i].y,
        ballR * (0.4 + 0.5 * frac),
        theme.ballColor[0],
        theme.ballColor[1],
        theme.ballColor[2],
        frac * 0.45
      );
    }
    drawFilledCircle(frameBuf, bx, by, ballR, theme.ballColor[0], theme.ballColor[1], theme.ballColor[2], 1.0);

    if (!ff.stdin.write(frameBuf)) {
      await new Promise((resolve) => ff.stdin.once('drain', resolve));
    }
  }

  ff.stdin.end();
  await new Promise((resolve, reject) => {
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg exit ${code}: ${stderr.slice(-400)}`))));
  });
}

async function main() {
  const ringsDir = path.join(PATHS.backgrounds, 'rings');
  fs.mkdirSync(ringsDir, { recursive: true });

  for (const theme of DENSE_THEMES) {
    const outPath = path.join(ringsDir, `${theme.name}.mp4`);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 50_000) {
      console.log(`[dense-rings] ⏭ Пропускаю существующий ${theme.name}.mp4`);
      continue;
    }
    const t0 = Date.now();
    await generateDenseRingVideo(theme, outPath);
    const mb = (fs.statSync(outPath).size / 1024 / 1024).toFixed(2);
    console.log(`[dense-rings] ✅ ${theme.name}.mp4 (${theme.label}) — ${mb} MB за ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

main().catch((err) => {
  console.error('[dense-rings] Ошибка:', err);
  process.exit(1);
});
