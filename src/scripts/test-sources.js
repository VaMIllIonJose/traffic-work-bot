import { fetchTelegramChannelVideos } from '../sources/telegramPublic.js';
import { getSources } from '../db.js';

async function main() {
  console.log('=== TEST SOURCES: Проверка парсинга публичных Telegram-каналов ===');
  const tgSources = getSources(false).filter((s) => s.type === 'telegram');

  for (const src of tgSources) {
    try {
      const posts = await fetchTelegramChannelVideos(src.target, 3);
      console.log(`  ✅ @${src.target.padEnd(18)} → найдено видеопостов: ${posts.length}${posts[0] ? ` (последний: ${posts[0].postUrl})` : ''}`);
    } catch (err) {
      console.log(`  ⚠️ @${src.target.padEnd(18)} → ошибка: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
