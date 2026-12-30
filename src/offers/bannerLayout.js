import path from 'node:path';

export const PINNED_PLAYEROK_STANDARD = 'newyear_clean.mov';

export function isSeasonalPlayerokStandard(bannerPath) {
  return [PINNED_PLAYEROK_STANDARD, 'newyear_standard.mp4'].includes(path.basename(bannerPath || ''));
}

// Banner geometry on the 1080 × 1920 canvas. Transparent margins can extend off-screen.
export function getStandardLayout(mode, offer, above) {
  if (!['triple_circle','triple_square'].includes(mode) ||
      offer?.offer !== 'playerok' || offer.mode !== 'standard') return null;
  const seasonal = isSeasonalPlayerokStandard(offer.bannerPath);
  return {
    circleY: above ? 162 : 524,
    rings: { diameter: 296, y: 1598 },
    overlay: {
      bannerWidth: seasonal ? 1160 : 1080,
      bannerY: seasonal ? (above ? 884 : -38) : (above ? 944 : 0),
      slotHeight: null,
      fadeIn: false,
    },
  };
}
