import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { probeVideo } from '../video/probe.js';
import { renderVideo } from '../video/renderer.js';
import { PLAYEROK_DIRS } from '../offers/playerok.js';

const execFileAsync = promisify(execFile);

async function detectCornerHexColor(videoPath) {
  // Sample top-left pixel (10,10) at 1.0s to detect the exact chroma key background color
  const { stdout } = await execFileAsync(CONFIG.ffmpegBin, [
    '-ss', '1.0',
    '-i', videoPath,
    '-frames:v', '1',
    '-vf', 'crop=1:1:10:10,format=rgb24',
    '-f', 'rawvideo',
    'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 1024 * 1024 });

  if (!stdout || stdout.length < 3) return 'unknown';
  const r = stdout[0].toString(16).padStart(2, '0');
  const g = stdout[1].toString(16).padStart(2, '0');
  const b = stdout[2].toString(16).padStart(2, '0');
  return `0x${r}${g}${b}`.toUpperCase();
}

async function main() {
  console.log('=== TEST PLAYEROK: Проверка креативов и автовыбора по правилам ===');

  for (const dir of [PLAYEROK_DIRS.standard, PLAYEROK_DIRS.midroll]) {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    for (const f of files) {
      const full = path.join(dir, f);
      const meta = await probeVideo(full);
      const bgHex = await detectCornerHexColor(full);
      console.log(
        `  📦 ${path.basename(dir)}/${f} | ${meta.width}x${meta.height} | ${meta.duration.toFixed(2)}s | audio=${meta.hasAudio} | cornerColor=${bgHex}`
      );
    }
  }

  const testDir = path.join(PATHS.data, 'test-renders');
  fs.mkdirSync(testDir, { recursive: true });

  // 1. Short video (8s -> MUST pick standard banner without voiceover)
  const shortIn = path.join(testDir, 'playerok_in_8s.mp4');
  const shortOut = path.join(testDir, 'playerok_out_8s_standard.mp4');
  await execFileAsync(CONFIG.ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    shortIn,
  ]);

  const rShort = await renderVideo({
    inputPath: shortIn,
    outputPath: shortOut,
    templateId: 'blur_banner',
    blurPreset: 'none',
    offerMode: 'playerok_auto',
  });
  const pShort = await probeVideo(shortOut);
  console.log(
    `  ✅ 8s ролик  → режим=${rShort.offerMode} | ${rShort.offerReason} | итог=${pShort.duration.toFixed(1)}s | ${pShort.width}x${pShort.height}`
  );
  if (rShort.offerMode !== 'standard') {
    throw new Error(`Ожидался режим standard для 8s видео, получен: ${rShort.offerMode}`);
  }

  // 2. Longer video (16s -> MUST pick midroll WITH voiceover + freeze-frame)
  const longIn = path.join(testDir, 'playerok_in_16s.mp4');
  const longOut = path.join(testDir, 'playerok_out_16s_midroll.mp4');
  await execFileAsync(CONFIG.ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=16',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    longIn,
  ]);

  const rLong = await renderVideo({
    inputPath: longIn,
    outputPath: longOut,
    templateId: 'blur_banner',
    blurPreset: 'none',
    offerMode: 'playerok_auto',
  });
  const pLong = await probeVideo(longOut);
  console.log(
    `  ✅ 16s ролик → режим=${rLong.offerMode} | ${rLong.offerReason} | итог=${pLong.duration.toFixed(1)}s | ${pLong.width}x${pLong.height}`
  );
  if (rLong.offerMode !== 'midroll' || pLong.duration <= 17) {
    throw new Error(`Ожидался режим midroll (длительность > 17s), получено: ${rLong.offerMode}, ${pLong.duration}s`);
  }

  console.log('\n🎉 Автовыбор и монтаж Playerok (стандарт + мидролл со стоп-кадром и озвучкой) успешно проверены!');
}

main().catch((err) => {
  console.error('❌ Ошибка теста Playerok:', err);
  process.exit(1);
});
