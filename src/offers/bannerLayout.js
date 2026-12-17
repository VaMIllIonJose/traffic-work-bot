import path from 'node:path';

// Geometry of the two supplied Playerok assets on the 1080 × 1920 canvas.
// The green canvas extends off-screen, but every visible frame stays inside.
// At 1160 px the new year clip has a median keyed bounding box of 857 × 492.
export function getStandardLayout(mode, offer, above) {
  if (!['triple_circle','triple_square'].includes(mode) ||
      offer?.offer !== 'playerok' || offer.mode !== 'standard') return null;
  const seasonal = path.basename(offer.bannerPath) === 'newyear_standard.mp4';
  return {
    circleY: above ? 228 : 524,
    rings: { diameter: 296, y: 1598 },
    overlay: {
      bannerWidth: seasonal ? 1160 : 1080,
      bannerY: seasonal ? (above ? 950 : -38) : (above ? 1010 : 0),
      slotHeight: null,
      fadeIn: false,
    },
  };
}
