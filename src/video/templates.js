import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ROOT_DIR } from '../config.js';
import { getSetting, setSetting } from '../db.js';

const MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov']);
const ANIMATED_EXTS = new Set(['.mp4', '.webm', '.mov', '.gif']);

export function loadTemplatesConfig() {
  const raw = fs.readFileSync(PATHS.templatesFile, 'utf8');
  return JSON.parse(raw);
}

export function getTemplate(templateId) {
  const cfg = loadTemplatesConfig();
  const id = templateId && cfg.templates[templateId] ? templateId : cfg.defaultTemplate;
  return {
    id,
    output: cfg.output || { width: 1080, height: 1920, fps: 30 },
    ...cfg.templates[id],
  };
}

export function listTemplates() {
  const cfg = loadTemplatesConfig();
  return Object.entries(cfg.templates).map(([id, tpl]) => ({
    id,
    name: tpl.name,
    description: tpl.description,
    mode: tpl.mode,
  }));
}

export function listAvailableBanners() {
  if (!fs.existsSync(PATHS.banners)) return [];
  return fs
    .readdirSync(PATHS.banners)
    .filter((f) => MEDIA_EXTS.has(path.extname(f).toLowerCase()))
    .sort()
    .map((f) => path.join(PATHS.banners, f));
}

export function pickBanner(bannerSpec) {
  if (!bannerSpec || bannerSpec === 'none') return null;

  if (bannerSpec === 'rotate' || bannerSpec === 'random') {
    const banners = listAvailableBanners();
    if (!banners.length) return null;
    if (bannerSpec === 'random') {
      return banners[Math.floor(Math.random() * banners.length)];
    }
    const idx = Number.parseInt(getSetting('banner_rotate_idx', '0'), 10) || 0;
    const chosen = banners[idx % banners.length];
    setSetting('banner_rotate_idx', String((idx + 1) % banners.length));
    return chosen;
  }

  const resolved = path.isAbsolute(bannerSpec) ? bannerSpec : path.resolve(ROOT_DIR, bannerSpec);
  return fs.existsSync(resolved) ? resolved : null;
}

function pickRotatingFromSubdir(subdirName, settingKey) {
  const dir = path.join(PATHS.backgrounds, subdirName);
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => MEDIA_EXTS.has(path.extname(f).toLowerCase()))
    .sort()
    .map((f) => path.join(dir, f));
  if (!files.length) return null;
  const idx = Number.parseInt(getSetting(settingKey, '0'), 10) || 0;
  setSetting(settingKey, String((idx + 1) % files.length));
  return files[idx % files.length];
}

function pickRandomFromSubdir(subdirName, lastSettingKey) {
  const dir = path.join(PATHS.backgrounds, subdirName);
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => MEDIA_EXTS.has(path.extname(f).toLowerCase()))
    .sort()
    .map((f) => path.join(dir, f));
  if (!files.length) return null;
  if (files.length === 1) return files[0];
  const lastPicked = lastSettingKey ? getSetting(lastSettingKey, '') : '';
  const candidates = files.filter((f) => f !== lastPicked);
  const pool = candidates.length ? candidates : files;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  if (lastSettingKey) setSetting(lastSettingKey, chosen);
  return chosen;
}

export function resolveBackground(bgSpec) {
  if (!bgSpec) return null;

  if (bgSpec === 'parkour_rotate') {
    const picked =
      pickRandomFromSubdir('parkour', 'parkour_bg_last') ||
      pickRotatingFromSubdir('satisfying', 'satisfying_bg_idx');
    if (picked) return picked;
  }

  if (bgSpec === 'rings_rotate') {
    const picked =
      pickRandomFromSubdir('rings', 'rings_bg_last') ||
      pickRotatingFromSubdir('satisfying', 'satisfying_bg_idx');
    if (picked) return picked;
  }

  if (bgSpec === 'satisfying_rotate') {
    const picked =
      pickRandomFromSubdir('rings', 'rings_bg_last') ||
      pickRotatingFromSubdir('satisfying', 'satisfying_bg_idx');
    if (picked) return picked;
  }

  const resolved = path.isAbsolute(bgSpec) ? bgSpec : path.resolve(ROOT_DIR, bgSpec);
  if (fs.existsSync(resolved)) return resolved;

  const fallback = path.join(PATHS.backgrounds, 'default-bg.png');
  return fs.existsSync(fallback) ? fallback : null;
}

export function isAnimatedAsset(filePath) {
  if (!filePath) return false;
  return ANIMATED_EXTS.has(path.extname(filePath).toLowerCase());
}
