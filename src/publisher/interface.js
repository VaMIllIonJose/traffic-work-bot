import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { updateItem } from '../db.js';
import { canUseFirstComment, isTmmOwnerAccount, instagramCaption, TMM_COMMENT } from './instagramCopy.js';
import { discardTmmBase, makeTmmPack, tmmBasePath, tmmContact, TMM_VARIANTS } from '../video/tmm.js';

export function usesTmm(item) {
  return JSON.parse(item?.render_options || '{}').tmm === true;
}

// Older MULTIPLY packs have the owner's invitation baked in, including Telegram file_id copies.
export function restrictedTmmMedia(item, recipient = item?.assigned_to) {
  if (isTmmOwnerAccount(item?.assigned_to) && isTmmOwnerAccount(recipient)) return false;
  const options = JSON.parse(item?.render_options || '{}');
  return options.tmmPreview === true ||
    (options.tmm === true && !!item?.approved_path && options.tmmFunnel !== false);
}

export function approvedVersions(item) {
  if (!usesTmm(item) || !item.approved_path || item.status !== 'approved') return [];
  if (restrictedTmmMedia(item)) return [];
  return TMM_VARIANTS.map(v => ({
    ...v, path: path.join(path.dirname(item.approved_path), v.id + '.mp4'),
  }));
}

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
  const pack = usesTmm(item);
  let videoDest = path.join(PATHS.approved, `${baseName}.mp4`);
  const metaDest = path.join(PATHS.approved, `${baseName}.json`);

  let tmm;
  const options = JSON.parse(item.render_options || '{}');
  const owner = isTmmOwnerAccount(item.assigned_to);
  if (options.tmmPreview && !owner) throw new Error('Нужен новый предпросмотр без приглашения.');
  if (pack) {
    const contact = owner ? tmmContact() : null;
    options.tmmFunnel = owner;
    const inputPath = options.tmmPreview ? tmmBasePath(item.rendered_path) : item.rendered_path;
    if (!fs.existsSync(inputPath)) throw new Error('Основа MULTIPLY недоступна. Пересобери предпросмотр.');
    const dir = fs.mkdtempSync(path.join(PATHS.approved, baseName + '_tmm_'));
    try {
      const versions = await makeTmmPack({inputPath, dir, template: item.template_id, options, contact});
      videoDest = path.join(dir, versions[0].file);
      tmm = {...(contact && {contact}), versions: versions.map(v => ({...v, file: path.basename(dir) + '/' + v.file}))};
    } catch (error) {
      fs.rmSync(dir, {recursive:true, force:true});
      throw error;
    }
  } else {
    fs.copyFileSync(item.rendered_path, videoDest);
  }

  const manifest = {
    itemId: item.id,
    styleProfileId: item.profile_id || '',
    sourceId: item.source_id,
    externalId: item.external_id,
    sourceUrl: item.url,
    templateId: item.template_id,
    bannerUsed: item.banner_used,
    caption: item.caption || '',
    videoFile: tmm?.versions[0].file || path.basename(videoDest),
    tmm,
    approvedAt: new Date().toISOString(),
    platforms: {
      youtube: { status: 'queued', title: item.caption || 'Прикол дня #shorts' },
      tiktok: { status: 'queued', caption: item.caption || '#приколы #юмор #рекомендации' },
      instagram: { status: 'queued', caption: instagramCaption(item),
        ...(canUseFirstComment(item.assigned_to) ? { suggestedFirstComment: TMM_COMMENT } : {}) },
    },
  };

  fs.writeFileSync(metaDest, JSON.stringify(manifest, null, 2), 'utf8');

  const approved = updateItem(item.id, {
    status: 'approved',
    approved_path: videoDest,
    render_options: JSON.stringify(options),
  });
  await discardTmmBase(item);
  return approved;
}
