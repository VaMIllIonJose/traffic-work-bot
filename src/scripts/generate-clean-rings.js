import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CONFIG, PATHS } from '../config.js';

const SIZE = 480;
const FPS = 30;
const DURATION_SEC = 28;
const TOTAL_FRAMES = FPS * DURATION_SEC;

const THEMES = [
  {
    name: 'rings_clean_1_lavender',
    label: 'Лаванда / Пастель',
    palette: [
      [196, 155, 255],
      [158, 178, 255],
      [230, 168, 232],
      [135, 206, 250],
    ],
    ballColor: [255, 245, 255],
  },
  {
    name: 'rings_clean_2_gold',
    label: 'Тёплое золото',
    palette: [
      [255, 210, 110],
      [255, 168, 88],
      [255, 234, 158],
      [240, 140, 90],
    ],
    ballColor: [255, 252, 230],
  },
  {
    name: 'rings_clean_3_cyan',
    label: 'Мята / Бирюза (@lampa.krugi)',
    palette: [
      [94, 234, 212],
      [125, 211, 252],
      [244, 143, 177],
      [165, 243, 252],
    ],
    ballColor: [240, 255, 255],
  },
  {
    name: 'rings_clean_4_mono',
    label: 'Серебро / Минимализм',
    palette: [
      [235, 238, 245],
      [190, 198, 214],
      [255, 255, 255],
      [160, 170, 190],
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

function drawArcRing(buf, cx, cy, radius, thickness, gapCenter, gapHalf, color, alpha = 1) {
  const inner = radius - thickness / 2;
  const outer = radius + thickness / 2;
  const steps = Math.max(180, Math.round(radius * 5));
  const [r, g, b] = color;

  for (let i = 0; i < steps; i++) {
    const ang = (i / steps) * Math.PI * 2;
    if (angleInGap(ang, gapCenter, gapHalf)) continue;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    for (let rad = inner; rad <= outer; rad += 0.9) {
      const px = Math.round(cx + cos * rad);
      const py = Math.round(cy + sin * rad);
      setPixelBlend(buf, px, py, r, g, b, alpha);
    }
  }
}

async function generateRingVideo(theme, outPath) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;

  // Build 12 concentric rotating rings with gaps
  const createRings = () =>
    Array.from({ length: 12 }, (_, i) => ({
      radius: 44 + i * 16,
      thickness: 3.6,
      gapCenter: (i * 0.85) % (Math.PI * 2),
      gapHalf: 0.36,
      rotSpeed: (i % 2 === 0 ? 1 : -1) * (0.022 + (i % 4) * 0.006),
      color: theme.palette[i % theme.palette.length],
      alive: true,
    }));

  let rings = createRings();
  let bx = cx + 8;
  let by = cy - 12;
  let vx = 4.4;
  let vy = -3.2;
  const ballR = 8.5;
  const gravity = 0.24;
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

  for (let f = 0; f < TOTAL_FRAMES; f++) {
    frameBuf.fill(0); // pure black #000000 for clean colorkey transparency!

    // Update rings rotation
    for (const ring of rings) {
      if (ring.alive) {
        ring.gapCenter = normalizeAngle(ring.gapCenter + ring.rotSpeed);
      }
    }

    // Physics sub-steps for crisp collision
    for (let s = 0; s < 2; s++) {
      vy += gravity * 0.5;
      bx += vx * 0.5;
      by += vy * 0.5;

      const dx = bx - cx;
      const dy = by - cy;
      const dist = Math.hypot(dx, dy) || 0.001;
      const ang = normalizeAngle(Math.atan2(dy, dx));

      // Active innermost ring containing the ball
      const activeRing = rings.find((rg) => rg.alive);
      if (activeRing) {
        if (dist + ballR >= activeRing.radius - activeRing.thickness / 2) {
          if (angleInGap(ang, activeRing.gapCenter, activeRing.gapHalf + 0.08)) {
            // Shatter this ring into sparkling particles!
            activeRing.alive = false;
            for (let p = 0; p < 28; p++) {
              const pa = (p / 28) * Math.PI * 2 + Math.random() * 0.2;
              const spd = 1.8 + Math.random() * 3.8;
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
            // Elastic bounce off inner wall with slight energy keep
            const nx = dx / dist;
            const ny = dy / dist;
            const dot = vx * nx + vy * ny;
            if (dot > 0) {
              vx = (vx - 2 * dot * nx) * 1.015;
              vy = (vy - 2 * dot * ny) * 1.015;
              // Clamp max speed
              const spd = Math.hypot(vx, vy);
              if (spd > 11.5) {
                vx = (vx / spd) * 11.5;
                vy = (vy / spd) * 11.5;
              }
            }
            const push = activeRing.radius - activeRing.thickness / 2 - ballR - 0.5;
            bx = cx + nx * push;
            by = cy + ny * push;
          }
        }
      } else if (dist > SIZE * 0.48) {
        // All rings shattered -> smoothly respawn fresh set!
        rings = createRings();
        bx = cx + (Math.random() - 0.5) * 14;
        by = cy - 10;
        vx = (Math.random() > 0.5 ? 1 : -1) * (3.8 + Math.random() * 1.5);
        vy = -3.0;
        trail.length = 0;
      }
    }

    // Record motion trail
    trail.push({ x: bx, y: by });
    if (trail.length > 10) trail.shift();

    // Draw alive rings
    for (const ring of rings) {
      if (!ring.alive) continue;
      drawArcRing(frameBuf, cx, cy, ring.radius, ring.thickness, ring.gapCenter, ring.gapHalf, ring.color, 0.95);
    }

    // Draw shattering particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.08;
      p.life -= 0.045;
      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      drawFilledCircle(frameBuf, p.x, p.y, 2.6, p.color[0], p.color[1], p.color[2], p.life);
    }

    // Draw ball motion trail
    for (let i = 0; i < trail.length; i++) {
      const t = trail[i];
      const frac = (i + 1) / trail.length;
      drawFilledCircle(
        frameBuf,
        t.x,
        t.y,
        ballR * (0.4 + 0.55 * frac),
        theme.ballColor[0],
        theme.ballColor[1],
        theme.ballColor[2],
        frac * 0.45
      );
    }

    // Draw glowing ball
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

  // Remove old scraped TikTok rings that had TikTok "Follow" logos inside!
  for (const f of fs.readdirSync(ringsDir)) {
    if (f.startsWith('rings_dark_')) {
      fs.unlinkSync(path.join(ringsDir, f));
      console.log(`[rings] Удалён старый файл с лого TikTok: ${f}`);
    }
  }

  for (const theme of THEMES) {
    const outPath = path.join(ringsDir, `${theme.name}.mp4`);
    const t0 = Date.now();
    await generateRingVideo(theme, outPath);
    const mb = (fs.statSync(outPath).size / 1024 / 1024).toFixed(2);
    console.log(`[rings] ✅ ${theme.name}.mp4 (${theme.label}) — ${mb} MB за ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

main().catch((err) => {
  console.error('[rings] Ошибка:', err);
  process.exit(1);
});
