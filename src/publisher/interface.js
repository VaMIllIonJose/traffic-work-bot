import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { updateItem } from '../db.js';

/**
 * Stage 1 publisher adapter:
 * Moves/copies approved video into data/approved/ along with a structured JSON manifest.
 *
 * Stage 2 auto-posting (YouTube Shorts, TikTok, Instagram Reels) will consume these
 * approved items directly via official APIs or a social-posting API without changing Stage 1.
 */
export async function approveAndStageForPublish(item) {
  if (!item.rendered_path || !fs.existsSync(item.rendered_path)) {
    throw new Error(`Готовый видеофайл не найден: ${item.rendered_path}`);
  }

  fs.mkdirSync(PATHS.approved, { recursive: true });

  const baseName = `video_${String(item.id).padStart(5, '0')}_${item.template_id}`;
  const videoDest = path.join(PATHS.approved, `${baseName}.mp4`);
  const metaDest = path.join(PATHS.approved, `${baseName}.json`);

  fs.copyFileSync(item.rendered_path, videoDest);

  const manifest = {
    itemId: item.id,
    styleProfileId: item.profile_id || '',
    sourceId: item.source_id,
    externalId: item.external_id,
    sourceUrl: item.url,
    templateId: item.template_id,
    bannerUsed: item.banner_used,
    caption: item.caption || '',
    videoFile: path.basename(videoDest),
    approvedAt: new Date().toISOString(),
    platforms: {
      youtube: { status: 'queued', title: item.caption || 'Прикол дня #shorts' },
      tiktok: { status: 'queued', caption: item.caption || '#приколы #юмор #рекомендации' },
      instagram: { status: 'queued', caption: item.caption || '#приколы #юмор #reels' },
    },
  };

  fs.writeFileSync(metaDest, JSON.stringify(manifest, null, 2), 'utf8');

  return updateItem(item.id, {
    status: 'approved',
    approved_path: videoDest,
  });
}
