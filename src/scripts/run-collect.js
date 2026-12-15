import { generateDemoAssets } from '../assets/generateDemoAssets.js';
import { collectAllEnabledSources } from '../sources/collector.js';

async function main() {
  await generateDemoAssets({ force: false });
  console.log('[collect] Запуск сбора по активным источникам...');
  const res = await collectAllEnabledSources();
  console.log(`[collect] Источников проверено: ${res.sourcesChecked}`);
  console.log(`[collect] Создано новых роликов: ${res.created.length}`);
  for (const item of res.created) {
    console.log(`  - #${item.id} [${item.source_id}] (${item.template_id}) -> ${item.rendered_path}`);
  }
  if (res.errors.length) {
    console.log(`[collect] Предупреждения/ошибки (${res.errors.length}):`);
    for (const e of res.errors) {
      console.log(`  ! ${e}`);
    }
  }
}

main().catch((err) => {
  console.error('[collect] Fatal:', err);
  process.exit(1);
});
