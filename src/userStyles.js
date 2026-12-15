import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.js';
import { getSetting, setSetting } from './db.js';

const MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov']);

export const BUILTIN_BACKGROUNDS = [
  { id: 'sunset', label: '🌅 Майнкрафт: Закат', relPath: 'backgrounds/parkour/parkour_sunset_1.mp4' },
  { id: 'parkour', label: '🏃 Майнкрафт: Паркур', relPath: 'backgrounds/parkour/parkour_mc_1.mp4' },
  { id: 'mc_village', label: '🌸 Майнкрафт: Сакура 4K', relPath: 'backgrounds/dynamic/mc_village.mp4' },
  { id: 'cs_surf_1', label: '🏄 CS Surf: Карта #1', relPath: 'backgrounds/dynamic/cs_surf_1.mp4' },
  { id: 'cs_surf_2', label: '🏄 CS Surf: Карта #2', relPath: 'backgrounds/dynamic/cs_surf_2.mp4' },
  { id: 'cs_surf_3', label: '🏄 CS Surf: Карта #3', relPath: 'backgrounds/dynamic/cs_surf_3.mp4' },
  { id: 'gta_ramp', label: '🏎 GTA 5 мега-рампа', relPath: 'backgrounds/dynamic/gta_ramp.mp4' },
  { id: 'subway', label: '🏃‍♂️ Subway Surfers', relPath: 'backgrounds/dynamic/subway.mp4' },
  { id: 'night_drive', label: '🚗 Ночной дрифт / Токио', relPath: 'backgrounds/dynamic/night_drive.mp4' },
  { id: 'space_flight', label: '🌌 Полёт в космосе', relPath: 'backgrounds/dynamic/space_flight.mp4' },
];

export function resolveBuiltinBackgroundPath(presetId) {
  const found = BUILTIN_BACKGROUNDS.find((b) => b.id === presetId);
  if (!found) return null;
  const full = path.join(PATHS.assets, found.relPath);
  return fs.existsSync(full) ? full : null;
}

export function userAssetsDir(chatId) {
  return path.join(PATHS.assets, 'users', String(chatId));
}

export function userBannersDir(chatId) {
  return path.join(userAssetsDir(chatId), 'banners');
}

export function getUserTemplate(chatId) {
  return getSetting(`user_tpl_${chatId}`, '') || null;
}

export function setUserTemplate(chatId, templateId) {
  setSetting(`user_tpl_${chatId}`, templateId || '');
}

export function getUserBackgroundPreset(chatId) {
  return getSetting(`user_bg_preset_${chatId}`, '') || null;
}

export function setUserBackgroundPreset(chatId, presetId) {
  setSetting(`user_bg_preset_${chatId}`, presetId || '');
}

export function getUserBackgroundBlur(chatId) {
  const raw = Number.parseInt(getSetting(`user_bg_blur_${chatId}`, '0'), 10);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, raw));
}

export function setUserBackgroundBlur(chatId, blurPct) {
  const pct = Math.max(0, Math.min(100, Number.parseInt(String(blurPct || 0), 10) || 0));
  setSetting(`user_bg_blur_${chatId}`, String(pct));
  return pct;
}

export function getUserBackground(chatId) {
  const presetId = getUserBackgroundPreset(chatId);
  if (presetId) {
    const presetPath = resolveBuiltinBackgroundPath(presetId);
    if (presetPath) return presetPath;
  }
  const dir = userAssetsDir(chatId);
  if (!fs.existsSync(dir)) return null;
  const f = fs
    .readdirSync(dir)
    .find((n) => n.startsWith('bg.') && MEDIA_EXTS.has(path.extname(n).toLowerCase()));
  return f ? path.join(dir, f) : null;
}

export function listUserBanners(chatId) {
  const dir = userBannersDir(chatId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => MEDIA_EXTS.has(path.extname(n).toLowerCase()))
    .sort()
    .map((n) => path.join(dir, n));
}

export function pickUserBanner(chatId) {
  const list = listUserBanners(chatId);
  if (!list.length) return null;
  const key = `user_banner_idx_${chatId}`;
  const idx = Number.parseInt(getSetting(key, '0'), 10) || 0;
  setSetting(key, String((idx + 1) % list.length));
  return list[idx % list.length];
}

export function saveUserAsset(chatId, kind, buffer, ext = '.png') {
  const cleanExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (kind === 'bg') {
    setUserBackgroundPreset(chatId, '');
    const dir = userAssetsDir(chatId);
    fs.mkdirSync(dir, { recursive: true });
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith('bg.')) fs.unlinkSync(path.join(dir, n));
    }
    const out = path.join(dir, `bg${cleanExt}`);
    fs.writeFileSync(out, buffer);
    return out;
  }

  const dir = userBannersDir(chatId);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `banner_${Date.now()}${cleanExt}`);
  fs.writeFileSync(out, buffer);
  return out;
}

export function clearUserStyle(chatId) {
  const dir = userAssetsDir(chatId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  setUserTemplate(chatId, '');
  setUserBackgroundPreset(chatId, '');
  setUserBackgroundBlur(chatId, 0);
}

export function getUserStyleSummary(chatId) {
  const presetId = getUserBackgroundPreset(chatId);
  const presetObj = BUILTIN_BACKGROUNDS.find((b) => b.id === presetId) || null;
  return {
    template: getUserTemplate(chatId),
    background: getUserBackground(chatId),
    backgroundPreset: presetObj,
    backgroundBlurPct: getUserBackgroundBlur(chatId),
    banners: listUserBanners(chatId),
  };
}
