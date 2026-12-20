import cron from 'node-cron';
import { CONFIG } from './config.js';
import { generateDemoAssets } from './assets/generateDemoAssets.js';
import { collectAllEnabledSources } from './sources/collector.js';
import { createTelegramBot } from './bot/telegramBot.js';
import { startDashboardServer } from './dashboard/server.js';
import { runDiskCleanup } from './utils/diskCleanup.js';

async function main() {
  console.log('=== TRAFFIC WORK — Video Factory (Stage 1) ===');
  if (CONFIG.monidApiKey) {
    console.log(`[reels] Profile rings default off, 6h donor sessions, 3 skips, ${CONFIG.instagramPagesPerScan} new pages per scan`);
  }

  // Auto-clean old raw/rendered/tmp files (>48h) on startup and every 6 hours (never touches approved/local_pool!)
  runDiskCleanup();
  const cleanupTimer = setInterval(() => runDiskCleanup(), 6 * 60 * 60 * 1000);

  // Ensure demo background & banners exist if user hasn't added custom assets yet
  await generateDemoAssets({ force: false });

  // Launch local web dashboard (http://localhost:3333) for monitoring 8-10 channels
  const dashboardServer = startDashboardServer();

  if (!CONFIG.telegramBotToken) {
    console.error(
      '\n[ERROR] Не найден TELEGRAM_BOT_TOKEN!\n' +
        '1. Скопируйте .env.example в .env\n' +
        '2. Создайте бота у @BotFather и вставьте токен в TELEGRAM_BOT_TOKEN=...\n' +
        '3. Запустите снова: npm start\n'
    );
    process.exit(1);
  }

  const { bot, sendItemForModeration } = createTelegramBot();

  let cronTask = null;
  if (CONFIG.collectCron && cron.validate(CONFIG.collectCron)) {
    console.log(`[cron] Автосбор включён по расписанию: "${CONFIG.collectCron}"`);
    cronTask = cron.schedule(CONFIG.collectCron, async () => {
      if (!CONFIG.adminChatId) {
        console.log('[cron] Пропуск автосбора: не задан ADMIN_CHAT_ID');
        return;
      }
      console.log('[cron] Запуск планового сбора видео...');
      try {
        const res = await collectAllEnabledSources(CONFIG.maxItemsPerSource, {
          onItemReady: async (item) => {
            await sendItemForModeration(CONFIG.adminChatId, item);
          },
        });
        console.log(
          `[cron] Проверено источников: ${res.sourcesChecked}, новых роликов: ${res.created.length}, ошибок: ${res.errors.length}`
        );
      } catch (err) {
        console.error('[cron] Ошибка автосбора:', err.message);
      }
    });
  } else {
    console.log('[cron] Автосбор по расписанию отключён (ручной режим через /collect).');
  }

  const shutdown = () => {
    console.log('\n[app] Остановка...');
    clearInterval(cleanupTimer);
    if (cronTask) cronTask.stop();
    if (dashboardServer) dashboardServer.close();
    bot.stop();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

    console.log('[app] Donor repair v2: multi-frame banners, viewport blur');
  console.log('[bot] Запуск Telegram-бота (long polling)...');
  await bot.api.setMyCommands([
    { command: 'start', description: 'Открыть главное меню' },
    { command: 'plan', description: 'План выкладок и настройка каналов' },
    { command: 'queue', description: 'Очередь готовых роликов' },
    { command: 'style', description: 'Мой баннер, фон и шаблон' },
    { command: 'get', description: 'Достать ролик по номеру (админ)' },
  ]);
  await bot.start({
    onStart: (botInfo) => {
      console.log(`[bot] Бот @${botInfo.username} успешно запущен!`);
    },
  });
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
