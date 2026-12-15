import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS, ensureDirectories } from '../config.js';

const execFileAsync = promisify(execFile);

function findSystemFont() {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Windows/Fonts/arialbd.ttf',
          'C:/Windows/Fonts/segoeui.ttf',
          'C:/Windows/Fonts/arial.ttf',
        ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
          '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
        ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function escapeDrawtextPath(fontPath) {
  // FFmpeg filter syntax requires escaping colons in Windows drive paths (C\:/...)
  return fontPath.replace(/\\/g, '/').replace(/:/g, '\\:');
}

async function runFfmpeg(args) {
  await execFileAsync(CONFIG.ffmpegBin, args, { maxBuffer: 10 * 1024 * 1024 });
}

export async function generateDemoAssets({ force = false } = {}) {
  ensureDirectories();
  const font = findSystemFont();

  const bgPath = path.join(PATHS.backgrounds, 'default-bg.png');
  const banner1Path = path.join(PATHS.banners, 'demo-banner-1.png');
  const banner2Path = path.join(PATHS.banners, 'demo-banner-2.png');

  // 1. Sleek 1080x1920 dark gradient background
  if (force || !fs.existsSync(bgPath)) {
    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=#0A0F1E:s=1080x1920:d=1',
      '-vf',
      "geq=r='clip(10+22*Y/H+16*(1-abs(X/W-0.5)*2),0,255)':g='clip(14+18*Y/H+10*(1-abs(X/W-0.5)*2),0,255)':b='clip(32+46*Y/H+24*(1-abs(X/W-0.5)*2),0,255)'",
      '-frames:v', '1',
      bgPath,
    ]);
    console.log(`[assets] Создан тестовый фон: ${bgPath}`);
  }

  // 2. Demo Banner #1 (vibrant orange-red CTA bar)
  if (force || !fs.existsSync(banner1Path)) {
    const textFilters = font
      ? `,drawtext=fontfile='${escapeDrawtextPath(font)}':text='ВАШ БАННЕР #1  •  ПОДПИСЫВАЙСЯ':fontcolor=white:fontsize=44:x=(w-text_w)/2:y=56,drawtext=fontfile='${escapeDrawtextPath(font)}':text='Замените файл в assets/banners/':fontcolor=#FFE0B2:fontsize=30:x=(w-text_w)/2:y=130`
      : '';

    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=#FF4D2D:s=960x220:d=1',
      '-vf',
      `format=rgba,drawbox=x=0:y=0:w=960:h=220:color=#FF9900@0.25:t=fill,drawbox=x=8:y=8:w=944:h=204:color=white@0.85:t=5${textFilters}`,
      '-frames:v', '1',
      banner1Path,
    ]);
    console.log(`[assets] Создан тестовый баннер #1: ${banner1Path}`);
  }

  // 3. Demo Banner #2 (electric blue/violet CTA bar for banner rotation)
  if (force || !fs.existsSync(banner2Path)) {
    const textFilters = font
      ? `,drawtext=fontfile='${escapeDrawtextPath(font)}':text='ВАШ БАННЕР #2  •  РОТАЦИЯ РЕКЛАМЫ':fontcolor=white:fontsize=42:x=(w-text_w)/2:y=56,drawtext=fontfile='${escapeDrawtextPath(font)}':text='Можно ставить PNG, GIF или MP4':fontcolor=#D1E8FF:fontsize=30:x=(w-text_w)/2:y=130`
      : '';

    await runFfmpeg([
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=#2563EB:s=960x220:d=1',
      '-vf',
      `format=rgba,drawbox=x=0:y=0:w=960:h=220:color=#7C3AED@0.35:t=fill,drawbox=x=8:y=8:w=944:h=204:color=white@0.85:t=5${textFilters}`,
      '-frames:v', '1',
      banner2Path,
    ]);
    console.log(`[assets] Создан тестовый баннер #2: ${banner2Path}`);
  }

  return { bgPath, banner1Path, banner2Path };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  generateDemoAssets({ force: process.argv.includes('--force') }).catch((err) => {
    console.error('[assets] Ошибка:', err.message);
    process.exit(1);
  });
}
