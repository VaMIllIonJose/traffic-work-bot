import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { generateDemoAssets } from '../assets/generateDemoAssets.js';
import { listTemplates } from '../video/templates.js';
import { renderVideo } from '../video/renderer.js';
import { probeVideo } from '../video/probe.js';

const execFileAsync = promisify(execFile);

/**
 * Generates a realistic 4-second 9:16 synthetic donor video (with fake competitor top/bottom ads
 * and a dynamic colored square in the middle + audio tone), then renders ALL templates and verifies
 * every output via ffprobe!
 */
async function main() {
  console.log('=== TEST RENDER: Проверка всех шаблонов FFmpeg ===');
  await generateDemoAssets({ force: false });

  const testDir = path.join(PATHS.data, 'test-renders');
  fs.mkdirSync(testDir, { recursive: true });
  const fakeDonorPath = path.join(testDir, 'synthetic_donor_9x16.mp4');

  console.log('[1/2] Генерирую синтетический ролик-донор 1080x1920 (4 сек, со звуком и чужими баннерами)...');
  await execFileAsync(CONFIG.ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4',
    '-vf',
    'drawbox=x=0:y=0:w=1080:h=420:color=#111111@1:t=fill,drawbox=x=0:y=1500:w=1080:h=420:color=#990000@1:t=fill',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    fakeDonorPath,
  ]);

  const templates = listTemplates();
  console.log(`[2/2] Рендерю все ${templates.length} шаблонов...`);

  for (const tpl of templates) {
    const outPath = path.join(testDir, `out_${tpl.id}.mp4`);
    const started = Date.now();
    const res = await renderVideo({
      inputPath: fakeDonorPath,
      outputPath: outPath,
      templateId: tpl.id,
    });
    const elapsed = ((Date.now() - started) / 1000).toFixed(2);
    const probed = await probeVideo(outPath);

    if (probed.width !== 1080 || probed.height !== 1920 || !probed.hasAudio || probed.duration < 3) {
      throw new Error(
        `Проверка не пройдена для ${tpl.id}: ${probed.width}x${probed.height}, audio=${probed.hasAudio}, dur=${probed.duration}`
      );
    }

    console.log(
      `  ✅ ${tpl.id.padEnd(14)} | ${probed.width}x${probed.height} | ${probed.duration.toFixed(1)}s | audio=${probed.hasAudio} | баннер=${path.basename(res.bannerPath || 'none')} | ${elapsed}s`
    );
  }

  console.log(`\n🎉 Все ${templates.length} шаблонов успешно отрендерены и проверены! Файлы лежат в:\n${testDir}`);
}

main().catch((err) => {
  console.error('❌ Ошибка тест-рендера:', err);
  process.exit(1);
});
