import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, PATHS, ROOT_DIR } from '../config.js';
import {
  getActiveProfileId,
  getSources,
  sourcesForProfile,
  hasSeenItem,
  createItem,
  getItemById,
  updateItem,
} from '../db.js';
import { probeVideo } from '../video/probe.js';
import { isSolidScreenGarbage } from '../video/autoCrop.js';
import { evaluateViralQualityWithVision, verifyRenderedVideoWithVision } from '../ai/aiRouter.js';
import { renderVideo } from '../video/renderer.js';
import { discardTmmBase, renderTmmPreview, tmmBasePath } from '../video/tmm.js';
import { isTmmOwnerAccount } from '../publisher/instagramCopy.js';
import { pausedDonors } from '../bot/instagramDonor.js';
import { getHookPosition, getRingsEnabled, getTmmEnabled, getUserBackground, getUserBackgroundBlur, getUserTemplate, pickUserBanner } from '../userStyles.js';
import { cleanCaption } from './captionCleaner.js';
import { fetchTelegramChannelVideos, downloadTelegramVideo } from './telegramPublic.js';
import {
  fetchProfileEntries,
  fetchYoutubeShortsSearch,
  downloadWithYtdlp,
} from './ytdlpScraper.js';
import {
  computeViralEngagementScore,
  fetchMonidInstagramReels,
  fetchMonidTikTokProfile,
  fetchMonidTikTokSearch,
  isMonidEnabled,
} from './monidScraper.js';

const GARBAGE_CAPTION_RE =
  /(?:#слайдшоу|#цитаты|#фото|#гороскоп|#психология|#новости|#мотивация|#аффирмации|#таро|#реклама|будьте бдительны|подпишись на тг|переходи в профиль чтобы купить)/i;

function isGarbageCaption(caption = '') {
  return GARBAGE_CAPTION_RE.test(String(caption || ''));
}

function safeSlug(str) {
  return String(str || 'item').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
}

// Serialize FFmpeg renders so simultaneous team requests never overload CPU/RAM on a local PC
let renderChain = Promise.resolve();
export function runSerializedRender(fn) {
  const next = renderChain.then(fn, fn);
  renderChain = next.catch(() => {});
  return next;
}

// In-memory reservation set prevents two concurrent users from ever claiming the same candidate
const inFlightClaims = new Set();

function resolveUserRenderOverrides(chatId, fallbackTemplate, profileId) {
  if (!chatId) {
    return {
      templateId: fallbackTemplate,
      bannerOverride: null,
      backgroundOverride: null,
      backgroundBlurPct: 0,
    };
  }
  return {
    hookPosition: getHookPosition(chatId, profileId),
    tmmEnabled: getTmmEnabled(chatId, profileId),
    ringsEnabled: getRingsEnabled(chatId, profileId),
    templateId: getUserTemplate(chatId, profileId) || fallbackTemplate,
    bannerOverride: pickUserBanner(chatId, profileId),
    backgroundOverride: getUserBackground(chatId, profileId),
    backgroundBlurPct: getUserBackgroundBlur(chatId, profileId),
  };
}

function savedRenderOptions(result, overrides, offerMode, cropRegion, pickup) {
  return {
    offerMode, cropRegion, pickup, hookPosition: overrides.hookPosition, ringsEnabled: overrides.ringsEnabled,
    blurPreset: result.blurMode,
    tmm: overrides.tmmEnabled === true && !result.templateId.startsWith('yt_reaction'),
    tmmPreview: result.tmmPreview === true,
    actualOffer: result.offerMode,
    playerokLayout: result.offerMode === 'standard' && !offerMode.startsWith('custom_'),
    staticBanner: Boolean(result.bannerPath && !result.offerMode),
  };
}

async function renderForUser(chatId, overrides, params) {
  const result = await renderVideo(params);
  const options = savedRenderOptions(result, overrides, params.offerMode, params.cropRegion || 'auto');
  if (!options.tmm || !isTmmOwnerAccount(chatId) || result.templateId.startsWith('movie_banner')) return result;

  const base = tmmBasePath(result.outputPath);
  await fs.promises.rename(result.outputPath, base);
  try {
    await renderTmmPreview(result.outputPath, result.templateId, options);
    return { ...result, tmmPreview: true };
  } catch (error) {
    await Promise.allSettled([base, result.outputPath].map(file => fs.promises.rm(file, { force: true })));
    throw error;
  }
}

/**
 * Processes an already downloaded raw video file through FFmpeg renderer and stores it in DB.
 */
export async function processRawVideo({
  sourceId,
  externalId,
  url = '',
  caption = '',
  rawPath,
  templateId,
  blurPreset = null,
  assignedTo = '',
  profileId = getActiveProfileId(assignedTo),
  views = 0,
  offerMode = 'playerok_auto',
  pickup,
}) {
  const meta = await probeVideo(rawPath);
  const overrides = resolveUserRenderOverrides(assignedTo, templateId, profileId);
  const chosenTemplate = templateId || overrides.templateId;
  const minDur = chosenTemplate === 'yt_reaction' ? Math.max(12, CONFIG.minVideoDurationSec) : CONFIG.minVideoDurationSec;
  if (meta.duration < minDur) {
    throw new Error(`Видео слишком короткое для ${chosenTemplate} (${meta.duration.toFixed(1)}s < ${minDur}s)`);
  }
  if (chosenTemplate === 'yt_reaction' && meta.duration > 33) {
    throw new Error(`Видео слишком длинное для ${chosenTemplate} (${meta.duration.toFixed(1)}s > 33s — нужен 12–33с под дубль со сплёвыванием воды)`);
  }
  const outFileName = `${Date.now()}_${safeSlug(sourceId)}_${safeSlug(externalId)}_${safeSlug(chosenTemplate)}.mp4`;
  const renderedPath = path.join(PATHS.rendered, outFileName);

  const result = await runSerializedRender(() =>
    renderForUser(assignedTo, overrides, {
      inputPath: rawPath,
      outputPath: renderedPath,
      templateId: chosenTemplate,
      bannerOverride:
        offerMode === 'none' || ['playerok_midroll', 'playerok_standard'].includes(offerMode)
          ? null
          : overrides.bannerOverride,
      hookPosition: overrides.hookPosition,
      ringsEnabled: overrides.ringsEnabled,
      backgroundOverride: overrides.backgroundOverride,
      backgroundBlurPct: overrides.backgroundBlurPct,
      blurPreset,
      offerMode,
      caption,
      sourceId,
    })
  );

  const item = createItem({
    sourceId,
    externalId,
    url,
    caption: cleanCaption(caption),
    rawPath,
    renderedPath: result.outputPath,
    templateId: result.templateId,
    bannerUsed: result.bannerPath ? path.basename(result.bannerPath) : '',
    status: 'pending_mod',
    profileId,
    assignedTo: String(assignedTo || ''),
    views: Number(views) || 0,
    renderOptions: savedRenderOptions(result, overrides, offerMode, 'auto', pickup),
  });

  item._blurZonesCount = result.blurZonesCount;
  item._blurMode = result.blurMode;
  item._offerReason = result.offerReason || '';
  return item;
}

/**
 * Re-renders an existing DB item with a different template and/or blur preset.
 */
export function rerenderItem(itemId, newTemplateId = null, blurPreset = null, cropRegion = null, offerOverride = null) {
  return runSerializedRender(() => rerenderItemNow(itemId, newTemplateId, blurPreset, cropRegion, offerOverride));
}

async function rerenderItemNow(itemId, newTemplateId, blurPreset, cropRegion, offerOverride) {
  const item = getItemById(itemId);
  if (!item) throw new Error(`Запись #${itemId} не найдена`);
  if (!item.raw_path || !fs.existsSync(item.raw_path)) {
    throw new Error(`Исходный файл для записи #${itemId} не найден`);
  }

  const targetTemplate = newTemplateId || item.template_id;
  const saved = JSON.parse(item.render_options || '{}');
  const previousOffer = item.banner_used?.includes('instagram') ? 'playerok_standard'
    : item.banner_used?.startsWith('banner_') ? 'playerok_midroll' : 'playerok_auto';
  const offerMode =
    offerOverride || saved.offerMode || previousOffer || 'playerok_standard';
  const selectedBlur = blurPreset ?? saved.blurPreset ?? null;
  const selectedCrop = cropRegion ?? saved.cropRegion ?? 'auto';
  const overrides = resolveUserRenderOverrides(item.assigned_to, targetTemplate, item.profile_id || '');
  const outFileName = `${Date.now()}_item${item.id}_${safeSlug(targetTemplate)}.mp4`;
  const renderedPath = path.join(PATHS.rendered, outFileName);

  const result = await renderForUser(item.assigned_to, overrides, {
      inputPath: item.raw_path,
      outputPath: renderedPath,
      templateId: targetTemplate,
      bannerOverride:
        offerMode === 'none' || ['playerok_midroll', 'playerok_standard'].includes(offerMode)
          ? null
          : overrides.bannerOverride,
      hookPosition: overrides.hookPosition,
      ringsEnabled: overrides.ringsEnabled,
      backgroundOverride: overrides.backgroundOverride,
      backgroundBlurPct: overrides.backgroundBlurPct,
      blurPreset: selectedBlur,
      cropRegion: selectedCrop,
      offerMode,
      caption: item.caption || '',
      sourceId: item.source_id || '',
    });

  const updated = updateItem(item.id, {
    rendered_path: result.outputPath,
    template_id: result.templateId,
    banner_used: result.bannerPath ? path.basename(result.bannerPath) : '',
    render_options: JSON.stringify(savedRenderOptions(result, overrides, offerMode, selectedCrop, saved.pickup)),
    status: 'pending_mod',
    approved_path: '',
  });

  if (item.rendered_path !== renderedPath) await discardTmmBase(item);
  if (item.rendered_path && item.rendered_path !== renderedPath && fs.existsSync(item.rendered_path)) {
    try {
      fs.unlinkSync(item.rendered_path);
    } catch {
      // ignore cleanup error
    }
  }

  updated._blurZonesCount = result.blurZonesCount;
  updated._blurMode = result.blurMode;
  updated._offerReason = result.offerReason || '';
  return updated;
}

/**
 * Scans enabled RU sources, ranks ALL unseen candidates globally by view count (most viral first!),
 * and claims `count` UNIQUE videos exclusively for `chatId` so no two users ever get the same clip.
 */
export async function claimViralVideosForUser({
  chatId,
  profileId = getActiveProfileId(chatId),
  count = 1,
  onlyTypes = null,
  onlySourceIds = null,
  excludedSourceId = null,
  donorScan = null,
  replayId = null,
  categoryFilter = null,
  templateOverride = null,
  offerMode = 'playerok_auto',
  onItemReady,
  onProgress,
  shouldStop,
}) {
  const paused = pausedDonors(chatId, profileId);
  // Explicit replays still use the user's own approved library across styles.
  const sourcePool = replayId ? getSources(true) : sourcesForProfile(chatId, profileId);
  let sources = sourcePool.filter(s => s.type !== 'instagram' || !paused.has(s.id));
  if (excludedSourceId) sources = sources.filter(s => s.id !== excludedSourceId);
  // Private local folder (local_pool) is strictly admin-only
  const isAdminUser = CONFIG.adminChatId && String(chatId) === String(CONFIG.adminChatId);
  if (!isAdminUser) {
    sources = sources.filter((s) => s.type !== 'local_folder');
  }
  if (categoryFilter) {
    sources = sources.filter((s) => (s.category || 'memes') === categoryFilter);
  }
  if (Array.isArray(onlyTypes) && onlyTypes.length) {
    sources = sources.filter((s) => onlyTypes.includes(s.type));
  }
  if (Array.isArray(onlySourceIds) && onlySourceIds.length) {
    sources = sources.filter((s) => onlySourceIds.includes(s.id));
  }

  // Shuffle all matching sources and query in waves of 3 so we never hit Monid 429
  // AND never give up empty if the first 2-3 channels timed out or had no unseen reels!
  const allShuffled = !onlySourceIds?.length
    ? sources.slice().sort(() => Math.random() - 0.5)
    : sources.slice();
  const waveSize = !onlySourceIds?.length && allShuffled.length > 3 ? 3 : allShuffled.length;
  const maxWaves = !onlySourceIds?.length && allShuffled.length > 3 ? Math.min(4, Math.ceil(allShuffled.length / waveSize)) : 1;

  const candidates = [];
  const errors = [];

  if (onProgress) {
    await onProgress(`🔥 Ищу самые популярные RU-видео (${allShuffled.length} источников)...`);
  }

  const fetchSourceEntries = async (source) => {
    if (replayId) {
      const old = getItemById(replayId);
      if (source.type !== 'instagram' || old?.source_id !== source.id ||
          old.assigned_to !== String(chatId) || (old.profile_id || '') === profileId ||
          !['approved', 'published'].includes(old.status) || !old.url) return [];
      return [{
        source, kind: 'instagram', externalId: old.external_id.replace(/::u-?\d+(?:_\d+)?$/, ''),
        url: old.url, downloadUrl: old.url, caption: old.caption, views: old.views,
        originalPath: old.raw_path && fs.existsSync(old.raw_path) ? old.raw_path : null,
      }];
    }
    if (source.type === 'telegram') {
      const posts = await fetchTelegramChannelVideos(source.target, 30);
      return posts.map((p) => ({
        source,
        kind: 'telegram',
        externalId: p.externalId,
        url: p.postUrl,
        downloadUrl: p.videoUrl,
        caption: p.caption,
        views: p.views || 0,
      }));
    }
    if (source.type === 'tiktok_search') {
      if (!isMonidEnabled()) return [];
      const entries = await fetchMonidTikTokSearch(source.target, 15);
      return entries.map((e) => ({
        source,
        kind: 'tiktok',
        externalId: e.externalId,
        url: e.url,
        downloadUrl: e.url,
        caption: e.caption,
        views: e.views || 0,
        likes: e.likes || 0,
        comments: e.comments || 0,
        shares: e.shares || 0,
        score: e.score || 0,
      }));
    }
    if (source.type === 'youtube_search') {
      const entries = await fetchYoutubeShortsSearch(source.target, 12);
      return entries.map((e) => ({
        source,
        kind: 'youtube',
        externalId: e.externalId,
        url: e.url,
        downloadUrl: e.url,
        caption: e.caption,
        views: e.views || 0,
      }));
    }
    if (source.type === 'instagram' && isMonidEnabled()) {
      // Filter before deciding whether to continue to older reels. Otherwise
      // a fully consumed first page permanently hides the rest of the profile.
      const entries = await fetchMonidInstagramReels(source.target, Math.max(12, count * 2), {
        scan: donorScan, maxNewPages: donorScan?.remaining,
        shouldStop,
        minFresh: Math.max(3, count * 2),
        accept: (e) => !isGarbageCaption(e.caption)
          && !inFlightClaims.has(`${String(chatId || 'global')}::${String(e.externalId)}`)
          && !hasSeenItem(source.id, e.externalId, e.url, chatId, profileId),
        onPageError: (err) => errors.push(`[${source.id}] ${err.message}`),
      });
      return entries.map((e) => ({
        source,
        kind: 'instagram',
        externalId: e.externalId,
        url: e.url,
        downloadUrl: e.url,
        caption: e.caption,
        views: e.views || 0,
        likes: e.likes || 0,
        comments: e.comments || 0,
        shares: e.shares || 0,
        score: e.score || 0,
      }));
    }
    if (source.type === 'tiktok' && isMonidEnabled()) {
      const entries = await fetchMonidTikTokProfile(source.target, 12);
      return entries.map((e) => ({
        source,
        kind: 'tiktok',
        externalId: e.externalId,
        url: e.url,
        downloadUrl: e.url,
        caption: e.caption,
        views: e.views || 0,
        likes: e.likes || 0,
        comments: e.comments || 0,
        shares: e.shares || 0,
        score: e.score || 0,
      }));
    }
    if (source.type === 'local_folder') {
      const dirPath = path.isAbsolute(source.target)
        ? source.target
        : path.resolve(ROOT_DIR, source.target);
      if (!fs.existsSync(dirPath)) return [];
      const exts = new Set(['.mp4', '.mov', '.mkv', '.webm']);
      const files = fs
        .readdirSync(dirPath)
        .filter((f) => exts.has(path.extname(f).toLowerCase()))
        .sort();
      return files.map((fileName) => {
        const full = path.join(dirPath, fileName);
        return {
          source,
          kind: 'local_folder',
          externalId: fileName,
          url: `local://${fileName}`,
          downloadUrl: full,
          caption: '',
          views: 0,
        };
      });
    }
    if (source.type === 'instagram' || source.type === 'tiktok' || source.type === 'youtube') {
      const entries = await fetchProfileEntries(source.target, source.type, 10);
      return entries.map((e) => ({
        source,
        kind: source.type,
        externalId: e.externalId,
        url: e.url,
        downloadUrl: e.url,
        caption: e.caption,
        views: e.views || 0,
      }));
    }
    return [];
  };

  for (let wave = 0; wave < maxWaves; wave++) {
    if (shouldStop && shouldStop()) break;
    const batch = allShuffled.slice(wave * waveSize, (wave + 1) * waveSize);
    if (!batch.length) break;
    const fetchResults = await Promise.allSettled(batch.map(fetchSourceEntries));
    for (let i = 0; i < fetchResults.length; i++) {
      const res = fetchResults[i];
      if (res.status === 'fulfilled') {
        candidates.push(...res.value);
      } else {
        errors.push(`[${batch[i].id}] ${res.reason?.message || res.reason}`);
      }
    }
    const unseenCount = candidates.filter((c) => {
      const key = `${String(chatId || 'global')}::${String(c.externalId)}`;
      return !inFlightClaims.has(key) && !hasSeenItem(c.source.id, c.externalId, c.url, chatId, profileId) && !isGarbageCaption(c.caption);
    }).length;
    if (unseenCount >= Math.max(3, count * 2)) break;
  }

  // Exclude previously seen items for this user, then rank by engagement.
  const rankScore = (c) => {
    const isDirectChannel = ['youtube', 'instagram', 'tiktok'].includes(c.source.type);
    if (isDirectChannel && (!c.views || c.views === 0) && (!c.likes || c.likes === 0)) return 2_000_000;
    if (c.score > 0) return c.score;
    return computeViralEngagementScore({
      views: c.views || 0,
      likes: c.likes || 0,
      comments: c.comments || 0,
      shares: c.shares || 0,
      durationSeconds: c.durationSeconds || c.duration || 0,
    });
  };
  const freshAll = candidates
    .filter((c) => {
      const key = `${String(chatId || 'global')}::${String(c.externalId)}`;
      if (inFlightClaims.has(key) || hasSeenItem(c.source.id, c.externalId, c.url, chatId, profileId)) return false;
      if (!replayId && isGarbageCaption(c.caption)) return false;
      return true;
    });

  // Viral threshold: for Instagram/TikTok, strictly prefer 500K+ viral hits whenever available!
  const viral500k = freshAll.filter((c) => Number(c.views || 0) >= 500_000);
  const viral150k = freshAll.filter((c) => Number(c.views || 0) >= 150_000);
  // For a pinned donor, keep lower-view candidates available if the top ones fail QA.
  const pool = onlySourceIds?.length === 1 && onlyTypes?.[0] === 'instagram'
    ? freshAll
    : viral500k.length >= count ? viral500k : viral150k.length >= count ? viral150k : freshAll;

  const fresh = pool
    .map((c) => {
      // Prioritize videos nobody in the team has claimed yet, AND apply weighted jitter
      // among top candidates so different accounts never get the exact same #1 -> #2 -> #3 sequence!
      const alreadyTakenByOther = Boolean(chatId && c.kind !== 'instagram' && hasSeenItem(c.source.id, c.externalId, c.url, ''));
      const base = Math.max(1000, rankScore(c));
      const noveltyMult = alreadyTakenByOther ? 0.35 : 1.0;
      const jitter = 0.72 + Math.random() * 0.56;
      return { ...c, _sortKey: base * noveltyMult * jitter };
    })
    .sort((a, b) => b._sortKey - a._sortKey);

  const created = [];
  let aiRejectedCount = 0;
  const preferredTpl = chatId ? getUserTemplate(chatId, profileId) : null;

  for (const cand of fresh) {
    if (created.length >= count || (shouldStop && shouldStop())) break;

    const claimKey = `${String(chatId || 'global')}::${String(cand.externalId)}`;
    if (inFlightClaims.has(claimKey) || hasSeenItem(cand.source.id, cand.externalId, cand.url, chatId, profileId)) {
      continue;
    }
    inFlightClaims.add(claimKey);

    try {
      if (onProgress) {
        const statsParts = [];
        if (cand.views) statsParts.push(`${formatCompactViews(cand.views)} просм.`);
        if (cand.comments) statsParts.push(`${formatCompactViews(cand.comments)} комм.`);
        if (cand.shares) statsParts.push(`${formatCompactViews(cand.shares)} реп.`);
        const viewsHint = statsParts.length ? ` (${statsParts.join(', ')})` : '';
        await onProgress(
          `🎬 Монтирую топ-ролик из ${cand.source.label || cand.source.id}${viewsHint}...`
        );
      }

      const rawPath = cand.originalPath || (
        cand.kind === 'local_folder'
          ? cand.downloadUrl
          : cand.kind === 'telegram'
            ? await downloadTelegramVideo(cand.downloadUrl, `${cand.source.id}_${cand.externalId}`)
            : await downloadWithYtdlp(cand.downloadUrl, `${cand.source.id}_${cand.externalId}`, cand.kind));

      if (shouldStop && shouldStop()) break;

      // Auto-reject static stock photos, white text-card memes, black slides, and too-short clips!
      const rawMeta = await probeVideo(rawPath);
      const dur = Number(rawMeta.duration || 0);
      if (offerMode === 'playerok_midroll' && dur < 5) continue;
      const tooShortForSketch = categoryFilter === 'sketches' && dur < 13.0;
      const tooLongForSketch = categoryFilter === 'sketches' && dur > CONFIG.maxVideoDurationSec;
      const tooShortForMeme = categoryFilter === 'memes' && dur < 8.0;
      const tooShortForShock = categoryFilter === 'shock' && dur < 5.5;
      const tooLongForMeme =
        (categoryFilter === 'memes' || categoryFilter === 'shock') && dur > CONFIG.maxVideoDurationSec;
      const garbageReason =
        replayId || tooShortForSketch || tooLongForSketch || tooShortForMeme || tooShortForShock || tooLongForMeme
          ? null
          : await isSolidScreenGarbage(rawPath, rawMeta);

      // Gemini Vision quality censor (rejects unfunny/confusing/trash clips <7/10 BEFORE heavy FFmpeg render!)
      let aiRejectReason = null;
      if (
        !replayId &&
        !tooShortForSketch &&
        !tooLongForSketch &&
        !tooShortForMeme &&
        !tooShortForShock &&
        !tooLongForMeme &&
        !garbageReason &&
        cand.kind !== 'local_folder' &&
        aiRejectedCount < 4
      ) {
        const verdict = await evaluateViralQualityWithVision(rawPath, rawMeta, 7);
        if (verdict) {
          console.log(
            `[aiCensor] ${cand.source.id}/${cand.externalId} => ${verdict.score}/10 (${verdict.reason || 'ok'})`
          );
          if (!verdict.pass) {
            aiRejectedCount++;
            aiRejectReason = `ИИ-цензор ${verdict.score}/10: ${verdict.reason || 'слабый сюжет'}`;
          }
        }
      }

      if (
        tooShortForSketch ||
        tooLongForSketch ||
        tooShortForMeme ||
        tooShortForShock ||
        tooLongForMeme ||
        Boolean(garbageReason) ||
        Boolean(aiRejectReason)
      ) {
        const reason = tooShortForSketch
          ? `слишком короткий для скетча (${dur.toFixed(1)}с < 13с)`
          : tooLongForSketch
            ? `слишком длинный для скетча (${dur.toFixed(1)}с > ${CONFIG.maxVideoDurationSec}с)`
            : tooShortForMeme
              ? `слишком короткий обрывок для мема (${dur.toFixed(1)}с < 8с)`
              : tooShortForShock
                ? `слишком короткий для шок-видео (${dur.toFixed(1)}с < 5.5с)`
                : tooLongForMeme
                  ? `слишком длинный для мема/шока (${dur.toFixed(1)}с > ${CONFIG.maxVideoDurationSec}с)`
                  : aiRejectReason
                    ? aiRejectReason
                    : typeof garbageReason === 'string'
                      ? garbageReason
                      : 'текстовый слайд / стоп-картинка';
        console.log(`[collector] Пропущен (${reason}): ${cand.source.id}/${cand.externalId}`);
        createItem({
          sourceId: cand.source.id,
          externalId: cand.externalId,
          url: cand.url,
          caption: cand.caption,
          rawPath: '',
          renderedPath: '',
          templateId: preferredTpl || cand.source.template,
          status: 'rejected',
          profileId,
          assignedTo: String(chatId || ''),
          views: cand.views,
        });
        try {
          if (!cand.originalPath && cand.kind !== 'local_folder' && fs.existsSync(rawPath)) fs.unlinkSync(rawPath);
        } catch {
          // ignore
        }
        continue;
      }

      const item = await processRawVideo({
        sourceId: cand.source.id,
        externalId: cand.externalId,
        url: cand.url,
        caption: cand.caption,
        rawPath,
        templateId: templateOverride || preferredTpl || cand.source.template,
        profileId,
        assignedTo: chatId,
        views: cand.views,
        offerMode,
        pickup: { onlyTypes, categoryFilter },
      });

      // Post-render QA Gate: never send a video with duplicate Playerok banner, giant blur blob, or leaked donor frame!
      if (cand.kind !== 'local_folder' && aiRejectedCount < 5 && item?.rendered_path) {
        const qa = await verifyRenderedVideoWithVision(item.rendered_path, dur);
        if (!qa.ok) {
          aiRejectedCount++;
          console.log(`[aiQA] Забракован готовый рендер #${item.id} (${qa.defect}) — беру следующий ролик!`);
          updateItem(item.id, { status: 'rejected', error_message: `QA: ${qa.defect}` });
          await discardTmmBase(item);
          try {
            if (fs.existsSync(item.rendered_path)) fs.unlinkSync(item.rendered_path);
          } catch {}
          continue;
        }
      }

      created.push(item);
      if (onItemReady) await onItemReady(item);
    } catch (err) {
      if (String(err?.message || '').includes('SKIP_BAD_DONOR')) {
        console.log(`[collector] Пропущен невырезаемый донор-баннер: ${cand.source.id}/${cand.externalId}`);
        createItem({
          sourceId: cand.source.id,
          externalId: cand.externalId,
          url: cand.url,
          caption: cand.caption,
          rawPath: '',
          renderedPath: '',
          templateId: preferredTpl || cand.source.template,
          status: 'rejected',
          profileId,
          assignedTo: String(chatId || ''),
          views: cand.views,
        });
      } else {
        errors.push(`[${cand.source.id}/${cand.externalId}] ${err.message}`);
      }
    } finally {
      inFlightClaims.delete(claimKey);
    }
  }

  return {
    sourcesChecked: sources.length,
    candidatesFound: fresh.length,
    created,
    errors,
    stopped: Boolean(shouldStop && shouldStop()),
  };
}

export function formatCompactViews(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

/**
 * Legacy helper for CLI `npm run collect` (claims viral videos globally).
 */
export async function collectAllEnabledSources(
  maxItemsPerSource = CONFIG.maxItemsPerSource,
  { onItemReady, onProgress, shouldStop, onlyTypes = null, chatId = '' } = {}
) {
  return claimViralVideosForUser({
    chatId,
    count: maxItemsPerSource,
    onlyTypes,
    onItemReady,
    onProgress,
    shouldStop,
  });
}

/**
 * On-demand viral YouTube Shorts search from Telegram command (/yt <query>).
 */
export async function searchAndIngestYoutubeShorts(
  query,
  count = 2,
  templateId = 'cover_banner',
  onItemReady,
  chatId = ''
) {
  const entries = await fetchYoutubeShortsSearch(query, count * 5);
  const created = [];
  const errors = [];
  const sourceId = 'yt_manual_search';
  const preferredTpl = chatId ? getUserTemplate(chatId) : null;

  for (const entry of entries) {
    if (created.length >= count) break;
    const claimKey = `${String(chatId || 'global')}::${sourceId}::${entry.externalId}`;
    if (inFlightClaims.has(claimKey) || hasSeenItem(sourceId, entry.externalId, entry.url, chatId)) continue;
    inFlightClaims.add(claimKey);
    try {
      const rawPath = await downloadWithYtdlp(entry.url, `ytq_${entry.externalId}`, 'youtube');
      const item = await processRawVideo({
        sourceId,
        externalId: entry.externalId,
        url: entry.url,
        caption: entry.caption,
        rawPath,
        templateId: preferredTpl || templateId,
        assignedTo: chatId,
        views: entry.views,
      });
      created.push(item);
      if (onItemReady) await onItemReady(item);
    } catch (err) {
      errors.push(`[${entry.externalId}] ${err.message}`);
    } finally {
      inFlightClaims.delete(claimKey);
    }
  }
  return { created, errors };
}

/**
 * On-demand viral TikTok search via Monid.ai (/tt <query>).
 */
export async function searchAndIngestTikTok(
  query,
  count = 2,
  templateId = 'blur_banner',
  onItemReady,
  chatId = ''
) {
  const entries = await fetchMonidTikTokSearch(query, count * 6);
  const created = [];
  const errors = [];
  const sourceId = 'tt_manual_search';
  const preferredTpl = chatId ? getUserTemplate(chatId) : null;

  for (const entry of entries) {
    if (created.length >= count) break;
    const claimKey = `${String(chatId || 'global')}::${sourceId}::${entry.externalId}`;
    if (inFlightClaims.has(claimKey) || hasSeenItem(sourceId, entry.externalId, entry.url, chatId)) continue;
    inFlightClaims.add(claimKey);
    try {
      const rawPath = await downloadWithYtdlp(entry.url, `ttq_${entry.externalId}`, 'tiktok');
      const item = await processRawVideo({
        sourceId,
        externalId: entry.externalId,
        url: entry.url,
        caption: entry.caption,
        rawPath,
        templateId: preferredTpl || templateId,
        assignedTo: chatId,
        views: entry.views,
      });
      created.push(item);
      if (onItemReady) await onItemReady(item);
    } catch (err) {
      errors.push(`[${entry.externalId}] ${err.message}`);
    } finally {
      inFlightClaims.delete(claimKey);
    }
  }
  return { created, errors };
}

/**
 * Handles a direct URL dropped by a user into Telegram bot.
 */
export async function ingestDirectUrl(url, templateId, chatId = '') {
  const externalId = `url_${Date.now()}`;
  const lower = url.toLowerCase();
  const type = lower.includes('instagram')
    ? 'instagram'
    : lower.includes('tiktok')
      ? 'tiktok'
      : lower.includes('youtube') || lower.includes('youtu.be')
        ? 'youtube'
        : 'generic';

  const rawPath = await downloadWithYtdlp(url, externalId, type);
  return processRawVideo({
    sourceId: 'manual_url',
    externalId,
    url,
    caption: '',
    rawPath,
    templateId,
    assignedTo: chatId,
  });
}
