import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';
import { renderVideo } from '../video/renderer.js';

const execFileAsync = promisify(execFile);

async function main() {
  const testDir = path.join(PATHS.data, 'test-renders');
  const raw = path.join(testDir, 'wm_donor.mp4');
  const out = path.join(testDir, 'out_wm_blurred.mp4');

  console.log('[1/2] Создаю тестовое видео с водяным знаком @ENIONIKA...');
  await execFileAsync(CONFIG.ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-vf',
    "drawbox=x=370:y=110:w=330:h=160:color=black@0.92:t=fill,drawtext=fontfile='C\\:/Windows/Fonts/arialbd.ttf':text='@ENIONIKA':fontcolor=white:fontsize=46:x=400:y=190",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    raw,
  ]);

  console.log('[2/2] Запускаю авто-детектор водяных знаков (OCR) + FFmpeg блюр...');
  const t = Date.now();
  const res = await renderVideo({
    inputPath: raw,
    outputPath: out,
    templateId: 'blur_banner',
    blurPreset: 'auto',
  });
  console.log(
    `✅ Готово за ${((Date.now() - t) / 1000).toFixed(2)}s | режим=${res.blurMode} | найдено и заблюрено зон: ${res.blurZonesCount} | файл: ${res.outputPath}`
  );
  if (res.blurZonesCount < 1) {
    throw new Error('OCR не обнаружил @ENIONIKA на тестовом кадре!');
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Ошибка теста блюра:', err);
  process.exit(1);
});
