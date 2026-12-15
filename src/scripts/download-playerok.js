import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PATHS } from '../config.js';

const execFileAsync = promisify(execFile);
const PUBLIC_KEY = 'https://disk.yandex.ru/d/D_g2CsSWXOLs0g';

const FILES_TO_DOWNLOAD = [
  {
    remotePath: '/MP4/Стандартный баннер/instagram1.mp4',
    localPath: path.join(PATHS.assets, 'offers', 'playerok', 'standard', 'instagram1.mp4'),
  },
  {
    remotePath: '/MP4/MIDROLL/banner_car_centr.mp4',
    localPath: path.join(PATHS.assets, 'offers', 'playerok', 'midroll', 'banner_car_centr.mp4'),
  },
  {
    remotePath: '/MP4/MIDROLL/banner_pers_centr.mp4',
    localPath: path.join(PATHS.assets, 'offers', 'playerok', 'midroll', 'banner_pers_centr.mp4'),
  },
];

async function downloadYandexFile(remotePath, localPath) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 1_000_000) {
    console.log(`[playerok] Уже скачан: ${localPath}`);
    return;
  }

  const metaUrl =
    'https://cloud-api.yandex.net/v1/disk/public/resources/download?public_key=' +
    encodeURIComponent(PUBLIC_KEY) +
    '&path=' +
    encodeURIComponent(remotePath);

  const metaRes = await fetch(metaUrl);
  if (!metaRes.ok) {
    throw new Error(`Yandex API HTTP ${metaRes.status} для ${remotePath}`);
  }
  const { href } = await metaRes.json();
  if (!href) throw new Error(`Нет ссылки download для ${remotePath}`);

  console.log(`[playerok] Скачиваю ${remotePath} ...`);
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  await execFileAsync(curlBin, ['-fSL', '--retry', '2', '-o', localPath, href], {
    maxBuffer: 10 * 1024 * 1024,
    timeout: 180_000,
  });

  const sizeMb = (fs.statSync(localPath).size / 1024 / 1024).toFixed(1);
  console.log(`[playerok] Готово: ${path.basename(localPath)} (${sizeMb} MB)`);
}

async function main() {
  for (const item of FILES_TO_DOWNLOAD) {
    await downloadYandexFile(item.remotePath, item.localPath);
  }
}

main().catch((err) => {
  console.error('[playerok] Ошибка:', err.message);
  process.exit(1);
});
