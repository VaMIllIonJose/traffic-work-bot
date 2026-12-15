import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDirectories } from '../config.js';

ensureDirectories();

const isWin = process.platform === 'win32';
const filename = isWin ? 'yt-dlp.exe' : 'yt-dlp';
const targetPath = path.join(PATHS.bin, filename);
const downloadUrl = isWin
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

async function main() {
  if (fs.existsSync(targetPath) && !process.argv.includes('--force')) {
    console.log(`[setup:ytdlp] Уже установлен: ${targetPath}`);
    return;
  }

  console.log(`[setup:ytdlp] Скачиваю ${downloadUrl} ...`);
  const res = await fetch(downloadUrl, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Ошибка загрузки yt-dlp: HTTP ${res.status} ${res.statusText}`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(targetPath, buffer);
  if (!isWin) {
    fs.chmodSync(targetPath, 0o755);
  }

  console.log(`[setup:ytdlp] Готово! Сохранено в ${targetPath} (${(buffer.length / 1024 / 1024).toFixed(1)} MB)`);
}

main().catch((err) => {
  console.error('[setup:ytdlp] Ошибка:', err.message);
  process.exit(1);
});
