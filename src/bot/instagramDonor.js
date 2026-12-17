import { getSetting, setSetting, getSourceById } from '../db.js';

const key = chatId => `ig_donor_v1_${chatId}`;
const SKIPS = 3;

export function getDonor(chatId) {
  return JSON.parse(getSetting(key(chatId), 'null'));
}

function save(chatId, sourceId, skips = 0, excluded = null) {
  const state = { sourceId, skips, excluded };
  setSetting(key(chatId), JSON.stringify(state));
  return state;
}

// Only a decision on the user's own Instagram card may change their selection.
export function recordDonorDecision(chatId, item, action) {
  if (String(item.assigned_to) !== String(chatId)) return null;
  const source = getSourceById(item.source_id);
  if (source?.type !== 'instagram') return null;
  const current = getDonor(chatId);
  let message = '';
  if (action === 'approve') {
    save(chatId, source.id);
    message = '📌 Донор закреплён. Пропуски 0/3.';
  } else if (current?.sourceId === source.id) {
    const skips = current.skips + 1;
    if (skips >= SKIPS) {
      save(chatId, null, 0, source.id);
      message = '🔄 Пропуски 3/3. Перехожу к другому донору.';
    } else {
      save(chatId, source.id, skips);
      message = `📌 Пропуски ${skips}/3. Продолжаю с тем же донором.`;
    }
  }
  const { offerMode } = JSON.parse(item.render_options || '{}');
  return {
    message,
    options: {
      count: 1, onlyTypes: ['instagram'],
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
  const state = getDonor(chatId);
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
    save(chatId, null, 0, previous);
    await onProgress?.('У донора нет доступных роликов. Выбираю другой Instagram-канал…');
  }
  return claim({
    ...options,
    excludedSourceId: previous,
    onItemReady: async item => {
      await onItemReady?.(item);
      if (getDonor(chatId)?.excluded === previous) save(chatId, item.source_id);
    },
  });
}
