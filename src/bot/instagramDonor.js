import { getSetting, setSetting, getSourceById, getActiveProfileId, styleKey } from '../db.js';

export const SESSION_MS = 6 * 60 * 60 * 1000;
const SKIPS = 3;
const key = (chatId, profileId) => `ig_donor_v1_${styleKey(chatId, profileId)}`;

export function getDonor(chatId, profileId = getActiveProfileId(chatId)) {
  const k = key(chatId, profileId);
  const state = JSON.parse(getSetting(k, 'null'));
  if (!state) return null;
  if (!state.until) {
    // Start a bounded session for legacy selections on first use.
    state.until = Date.now() + SESSION_MS;
    setSetting(k, JSON.stringify(state));
    if (state.excluded) pauseDonor(chatId, profileId, state.excluded);
  }
  if (state.until <= Date.now()) return null;
  const { sourceId, skips, excluded } = state;
  return { sourceId, skips, excluded };
}

export function pausedDonors(chatId, profileId = getActiveProfileId(chatId)) {
  const k = `ig_paused_${styleKey(chatId, profileId)}`;
  const entries = JSON.parse(getSetting(k, '[]'));
  return new Map(entries.filter(([, until]) => until > Date.now()));
}

function pauseDonor(chatId, profileId, sourceId) {
  const paused = pausedDonors(chatId, profileId);
  paused.set(sourceId, Date.now() + SESSION_MS);
  setSetting(`ig_paused_${styleKey(chatId, profileId)}`, JSON.stringify([...paused]));
}

function save(chatId, profileId, sourceId, skips = 0, excluded = null) {
  const k = key(chatId, profileId);
  const old = JSON.parse(getSetting(k, 'null'));
  const until = sourceId && old?.sourceId === sourceId && old.until > Date.now()
    ? old.until : Date.now() + SESSION_MS;
  setSetting(k, JSON.stringify({ sourceId, skips, excluded, until }));
  if (excluded) pauseDonor(chatId, profileId, excluded);
}

// Only a decision on the user's own Instagram card may change their selection.
export function recordDonorDecision(chatId, item, action) {
  if (String(item.assigned_to) !== String(chatId)) return null;
  const source = getSourceById(item.source_id);
  if (source?.type !== 'instagram') return null;
  const profileId = item.profile_id || '';
  if (profileId !== getActiveProfileId(chatId)) return null;
  const current = getDonor(chatId, profileId);
  let message = '';
  if (pausedDonors(chatId, profileId).has(source.id)) {
    message = 'У этого донора ещё действует перерыв.';
  } else if (action === 'approve') {
    save(chatId, profileId, source.id);
    message = '📌 Донор закреплён. Пропуски 0/3.';
  } else if (current?.sourceId === source.id) {
    const skips = current.skips + 1;
    if (skips >= SKIPS) {
      save(chatId, profileId, null, 0, source.id);
      message = '🔄 Пропуски 3/3. Перерыв на 6 ч. Меняю донора.';
    } else {
      save(chatId, profileId, source.id, skips);
      message = `📌 Пропуски ${skips}/3. Продолжаю с тем же донором.`;
    }
  }
  const { offerMode } = JSON.parse(item.render_options || '{}');
  return {
    message,
    options: {
      profileId, count: 1, onlyTypes: ['instagram'],
      categoryFilter: source.category || 'memes',
      templateOverride: item.template_id,
      offerMode: offerMode || (item.template_id === 'yt_reaction' ? 'none' : 'playerok_standard'),
      label: 'Instagram Reels',
    },
  };
}

// Keep other modes and explicit source selections independent of the Instagram session.
export async function pickForDonor(options, claim) {
  const { chatId, onlyTypes, categoryFilter, onlySourceIds, shouldStop, onProgress, onItemReady } = options;
  if (onlyTypes?.length !== 1 || onlyTypes[0] !== 'instagram' || onlySourceIds?.length) return claim(options);
  const profileId = options.profileId ?? getActiveProfileId(chatId);
  options = { ...options, profileId };
  const state = getDonor(chatId, profileId);
  if (!state) return claim(options);
  const previous = state.sourceId || state.excluded;
  const donor = getSourceById(previous);
  if (donor && categoryFilter && (donor.category || 'memes') !== categoryFilter) return claim(options);

  if (state.sourceId && donor?.enabled && donor.type === 'instagram') {
    // If the quality filter rejected a whole batch, try older pages within the same API budget.
    const donorScan = {};
    for (let batch = 0; batch < 3; batch++) {
      donorScan.more = false;
      const result = await claim({ ...options, onlySourceIds: [donor.id], donorScan });
      if (result.created.length || result.stopped || shouldStop?.() || result.errors.length) return result;
      if (!donorScan.more || !result.candidatesFound) break;
    }
  }
  if (shouldStop?.()) return { created: [], errors: [], stopped: true };
  if (state.sourceId) {
    save(chatId, profileId, null, 0, previous);
    await onProgress?.('У донора нет доступных роликов. Выбираю другой Instagram-канал…');
  }
  return claim({
    ...options,
    excludedSourceId: previous,
    onItemReady: async item => {
      await onItemReady?.(item);
      if (getDonor(chatId, profileId)?.excluded === previous) save(chatId, profileId, item.source_id);
    },
  });
}
