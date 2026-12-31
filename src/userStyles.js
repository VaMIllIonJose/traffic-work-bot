import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, PATHS } from './config.js';
import { getSetting, setSetting, getActiveProfileId, styleKey } from './db.js';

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

export function userAssetsDir(chatId, profileId = getActiveProfileId(chatId)) {
  return profileId ? path.join(PATHS.data, 'styles', styleKey(chatId, profileId)) : path.join(PATHS.assets, 'users', String(chatId));
}

export function userBannersDir(chatId, profileId = getActiveProfileId(chatId)) {
  return path.join(userAssetsDir(chatId, profileId), 'banners');
}

export function getUserTemplate(chatId, profileId = getActiveProfileId(chatId)) {
  return getSetting(`user_tpl_${styleKey(chatId, profileId)}`, '') || null;
}

export function setUserTemplate(chatId, templateId, profileId = getActiveProfileId(chatId)) {
  setSetting(`user_tpl_${styleKey(chatId, profileId)}`, templateId || '');
}

export function getUserBackgroundPreset(chatId, profileId = getActiveProfileId(chatId)) {
  return getSetting(`user_bg_preset_${styleKey(chatId, profileId)}`, '') || null;
}

export function setUserBackgroundPreset(chatId, presetId, profileId = getActiveProfileId(chatId)) {
  setSetting(`user_bg_preset_${styleKey(chatId, profileId)}`, presetId || '');
}

export function getUserBackgroundBlur(chatId, profileId = getActiveProfileId(chatId)) {
  const raw = Number.parseInt(getSetting(`user_bg_blur_${styleKey(chatId, profileId)}`, '0'), 10);
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, raw));
}

export function setUserBackgroundBlur(chatId, blurPct, profileId = getActiveProfileId(chatId)) {
  const pct = Math.max(0, Math.min(100, Number.parseInt(String(blurPct || 0), 10) || 0));
  setSetting(`user_bg_blur_${styleKey(chatId, profileId)}`, String(pct));
  return pct;
}

export function getUserBackground(chatId, profileId = getActiveProfileId(chatId)) {
  const presetId = getUserBackgroundPreset(chatId, profileId);
  if (presetId) {
    const presetPath = resolveBuiltinBackgroundPath(presetId);
    if (presetPath) return presetPath;
  }
  const dir = userAssetsDir(chatId, profileId);
  if (!fs.existsSync(dir)) return null;
  const f = fs
    .readdirSync(dir)
    .find((n) => n.startsWith('bg.') && MEDIA_EXTS.has(path.extname(n).toLowerCase()));
  return f ? path.join(dir, f) : null;
}

export function listUserBanners(chatId, profileId = getActiveProfileId(chatId)) {
  const dir = userBannersDir(chatId, profileId);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => MEDIA_EXTS.has(path.extname(n).toLowerCase()))
    .sort()
    .map((n) => path.join(dir, n));
}

export function pickUserBanner(chatId, profileId = getActiveProfileId(chatId)) {
  const list = listUserBanners(chatId, profileId);
  if (!list.length) return null;
  const key = `user_banner_idx_${styleKey(chatId, profileId)}`;
  const idx = Number.parseInt(getSetting(key, '0'), 10) || 0;
  setSetting(key, String((idx + 1) % list.length));
  return list[idx % list.length];
}

export function saveUserAsset(chatId, kind, buffer, ext = '.png', profileId = getActiveProfileId(chatId)) {
  const cleanExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (kind === 'bg') {
    setUserBackgroundPreset(chatId, '', profileId);
    const dir = userAssetsDir(chatId, profileId);
    fs.mkdirSync(dir, { recursive: true });
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith('bg.')) fs.unlinkSync(path.join(dir, n));
    }
    const out = path.join(dir, `bg${cleanExt}`);
    fs.writeFileSync(out, buffer);
    return out;
  }

  const dir = userBannersDir(chatId, profileId);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `banner_${Date.now()}${cleanExt}`);
  fs.writeFileSync(out, buffer);
  return out;
}

export function clearUserStyle(chatId, profileId = getActiveProfileId(chatId)) {
  const dir = userAssetsDir(chatId, profileId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  setUserTemplate(chatId, '', profileId);
  setUserBackgroundPreset(chatId, '', profileId);
  setUserBackgroundBlur(chatId, 0, profileId);
  setHookPosition(chatId, 'between', profileId);
  setRingsEnabled(chatId, false, profileId);
  setTmmEnabled(chatId, true, profileId);
  setSetting(`user_offer_mode_${styleKey(chatId, profileId)}`, '');
}

export function getUserStyleSummary(chatId, profileId = getActiveProfileId(chatId)) {
  const presetId = getUserBackgroundPreset(chatId, profileId);
  const presetObj = BUILTIN_BACKGROUNDS.find((b) => b.id === presetId) || null;
  return {
    hookPosition: getHookPosition(chatId, profileId),
    ringsEnabled: getRingsEnabled(chatId, profileId),
    tmmEnabled: getTmmEnabled(chatId, profileId),
    template: getUserTemplate(chatId, profileId),
    background: getUserBackground(chatId, profileId),
    backgroundPreset: presetObj,
    backgroundBlurPct: getUserBackgroundBlur(chatId, profileId),
    banners: listUserBanners(chatId, profileId),
  };
}

export function getRingsEnabled(chatId, profileId = getActiveProfileId(chatId)) {
  return getSetting(`style_rings_${styleKey(chatId, profileId)}`, '0') === '1';
}

const DEFAULT_TMM_ALLOWED_CHAT_IDS = new Set(['7811283320', '8349464872', '1060054052']);

export function isTmmAllowedChat(chatId) {
  const id = String(chatId || '').trim();
  if (!id) return false;
  if (CONFIG.adminChatId && id === String(CONFIG.adminChatId).trim()) return true;
  const fromEnv = String(process.env.TMM_ALLOWED_CHAT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv.length > 0) return fromEnv.includes(id);
  return DEFAULT_TMM_ALLOWED_CHAT_IDS.has(id);
}

export function getTmmEnabled(chatId, profileId = getActiveProfileId(chatId)) {
  if (!isTmmAllowedChat(chatId)) return false;
  return getSetting(`style_tmm_${styleKey(chatId, profileId)}`, '1') === '1';
}

export function setTmmEnabled(chatId, enabled, profileId = getActiveProfileId(chatId)) {
  if (!isTmmAllowedChat(chatId)) {
    setSetting(`style_tmm_${styleKey(chatId, profileId)}`, '0');
    return;
  }
  setSetting(`style_tmm_${styleKey(chatId, profileId)}`, enabled ? '1' : '0');
}

export function setRingsEnabled(chatId, enabled, profileId = getActiveProfileId(chatId)) {
  setSetting(`style_rings_${styleKey(chatId, profileId)}`, enabled ? '1' : '0');
}

export function getHookPosition(chatId, profileId = getActiveProfileId(chatId)) {
  return getSetting(`style_hook_position_${styleKey(chatId, profileId)}`, 'top');
}

export function setHookPosition(chatId, position, profileId = getActiveProfileId(chatId)) {
  if (!['between', 'top', 'none'].includes(position)) throw new Error('Выбери положение надписи');
  setSetting(`style_hook_position_${styleKey(chatId, profileId)}`, position);
}
