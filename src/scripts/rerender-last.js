import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Bot, InlineKeyboard, InputFile } from 'grammy';
import { CONFIG, PATHS } from '../config.js';
import { rerenderItem, formatCompactViews } from '../sources/collector.js';
import { instagramPreview } from '../publisher/instagramCopy.js';
import { setSetting } from '../db.js';

async function main() {
  const db = new DatabaseSync(PATHS.dbFile);
  const rows = db
    .prepare(
      `SELECT id, source_id, external_id, url, caption, raw_path, rendered_path, template_id, views
       FROM items
       WHERE raw_path IS NOT NULL AND raw_path != ''
       ORDER BY id DESC
       LIMIT 10`
    )
    .all();

  const target = rows.find((r) => fs.existsSync(r.raw_path));
  if (!target) {
    console.error('No item with existing raw_path found.');
    process.exit(1);
  }

  const tplId = process.argv[2] || 'triple_circle';
  console.log(`[rerender-last] Перерендериваю ролик #${target.id} (${target.source_id}/${target.external_id}) в ${tplId}...`);
  const res = await rerenderItem(target.id, tplId, {});
  const updated = res?.item || res || target;
  const renderInfo = res?.renderInfo || {};

  const bot = new Bot(CONFIG.telegramBotToken);
  const kb = new InlineKeyboard()
    .text('✅ Одобрить', `mod:approve:${updated.id}`)
    .text('🗑 Пропустить', `mod:reject:${updated.id}`)
    .row()
    .text('🔄 Шаблон', `mod:tplmenu:${updated.id}`)
    .text('✂️ Кроп', `mod:cropmenu:${updated.id}`)
    .text('🌫 Блюр', `mod:blurmenu:${updated.id}`);

  const viewsStr = updated.views ? `🔥 Просмотров у оригинала: ${formatCompactViews(updated.views)}\n` : '';
  const caption =
    `🔄 <b>Пересобран последний ролик #${updated.id}</b> (с новыми чистыми кольцами и без чёрного 0-го кадра)\n` +
    viewsStr +
    `🎨 Шаблон: <code>${updated.template_id}</code>\n` +
    (renderInfo.bannerPath ? `🏷 Баннер: <code>${renderInfo.bannerPath.split(/[\\/]/).pop()}</code>\n` : '') +
    (updated.url ? `🔗 ${updated.url}\n` : '') +
    instagramPreview(updated, CONFIG.adminChatId);

  await bot.api.sendVideo(CONFIG.adminChatId, new InputFile(updated.rendered_path), {
    caption,
    parse_mode: 'HTML',
    reply_markup: kb,
    supports_streaming: true,
  });

  console.log(`[rerender-last] ✅ Отправлено в Telegram (chat ${CONFIG.adminChatId}): ${updated.rendered_path}`);
}

main().catch((err) => {
  console.error('[rerender-last] Ошибка:', err);
  process.exit(1);
});
