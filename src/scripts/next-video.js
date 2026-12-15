import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Bot, InputFile } from 'grammy';
import { CONFIG, PATHS } from '../config.js';
import { claimViralVideosForUser, formatCompactViews } from '../sources/collector.js';

const HOOK_CAPTIONS = [
  'Было такое? 😂 Отправь тому, кто узнал себя 👇',
  'Кто так же делает? 😂 Пиши в комментах 👇',
  'Жизненно на 100% 😂 Отправь другу 👇',
  'Досмотри до конца 😂 Кого напомнило? 👇',
  'Скинь тому самому другу 😂👇',
];

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function sendVideoToTelegram(bot, item, renderInfo = {}) {
  const hook = HOOK_CAPTIONS[Math.floor(Math.random() * HOOK_CAPTIONS.length)];
  const ttText = `${hook}\n#приколы #жиза #юмор #мемы #реки`;
  const igText = `${hook}\n\n#приколы #жиза #юмор #смешно #мемы #рилс #reels`;
  const viewsStr = item.views ? `🔥 Просмотров у оригинала: <b>${formatCompactViews(item.views)}</b>\n` : '';
  const bannerName = renderInfo?.bannerPath
    ? path.basename(renderInfo.bannerPath)
    : item.banner_used
      ? path.basename(item.banner_used)
      : '';

  const caption =
    `🎬 <b>Новый ролик #${item.id}</b>\n` +
    viewsStr +
    `🎨 Шаблон: <code>${escapeHtml(item.template_id)}</code>` +
    (bannerName ? ` | 🏷 <code>${escapeHtml(bannerName)}</code>` : '') +
    `\n\n<b>🎵 Описание для TikTok (тапни чтобы скопировать):</b>\n` +
    `<code>${escapeHtml(ttText)}</code>\n\n` +
    `<b>📸 Описание для Reels (тапни чтобы скопировать):</b>\n` +
    `<code>${escapeHtml(igText)}</code>`;

  await bot.api.sendVideo(CONFIG.adminChatId, new InputFile(item.rendered_path), {
    caption,
    parse_mode: 'HTML',
    supports_streaming: true,
  });

  console.log(`[next-video] ✅ Отправлен ролик #${item.id} (${item.source_id}/${item.external_id}): ${item.rendered_path}`);
}

async function main() {
  const bot = new Bot(CONFIG.telegramBotToken);

  if (process.argv[2] === '--send-latest') {
    const db = new DatabaseSync(PATHS.dbFile);
    const latest = db
      .prepare("SELECT * FROM items WHERE rendered_path IS NOT NULL AND rendered_path != '' ORDER BY id DESC LIMIT 1")
      .get();
    if (!latest || !fs.existsSync(latest.rendered_path)) {
      console.error('[next-video] ❌ Нет готового файла для отправки.');
      process.exit(1);
    }
    await sendVideoToTelegram(bot, latest);
    return;
  }

  const count = Math.max(1, Number.parseInt(process.argv[2] || '1', 10) || 1);
  let sentCount = 0;

  const result = await claimViralVideosForUser({
    chatId: String(CONFIG.adminChatId),
    count,
    onProgress: async (msg) => {
      console.log(`[next-video] ${msg}`);
    },
    onItemReady: async (arg) => {
      const item = arg?.item || arg;
      const renderInfo = arg?.renderInfo || {};
      await sendVideoToTelegram(bot, item, renderInfo);
      sentCount += 1;
    },
  });

  if (sentCount === 0) {
    console.error('[next-video] ❌ Не удалось собрать ни одного нового ролика.', result?.errors || []);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[next-video] Ошибка:', err);
  process.exit(1);
});
