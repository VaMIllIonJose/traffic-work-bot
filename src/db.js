import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG, PATHS, ensureDirectories } from './config.js';

ensureDirectories();

const db = new DatabaseSync(PATHS.dbFile);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    target TEXT NOT NULL,
    label TEXT NOT NULL,
    template TEXT NOT NULL DEFAULT 'blur_banner',
    enabled INTEGER NOT NULL DEFAULT 1,
    notes TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    url TEXT DEFAULT '',
    caption TEXT DEFAULT '',
    raw_path TEXT DEFAULT '',
    rendered_path TEXT DEFAULT '',
    approved_path TEXT DEFAULT '',
    template_id TEXT NOT NULL,
    banner_used TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending_mod',
    tg_message_id INTEGER,
    error_message TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(source_id, external_id)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    niche TEXT NOT NULL,
    offer TEXT NOT NULL,
    daily_goal INTEGER NOT NULL DEFAULT 3,
    owner TEXT DEFAULT '',
    url TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS publish_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    item_id INTEGER,
    day TEXT NOT NULL,
    post_url TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(channel_id) REFERENCES channels(id) ON DELETE CASCADE
  );
`);

for (const alterSql of [
  "ALTER TABLE items ADD COLUMN render_options TEXT DEFAULT '{}'",
  "ALTER TABLE sources ADD COLUMN category TEXT DEFAULT 'memes'",
  "ALTER TABLE sources ADD COLUMN preset_key TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE items ADD COLUMN profile_id TEXT DEFAULT ''",
  "ALTER TABLE items ADD COLUMN assigned_to TEXT DEFAULT ''",
  "ALTER TABLE items ADD COLUMN views INTEGER DEFAULT 0",
  "ALTER TABLE channels ADD COLUMN handle TEXT DEFAULT ''",
  "ALTER TABLE channels ADD COLUMN email TEXT DEFAULT ''",
  "ALTER TABLE channels ADD COLUMN videos_given INTEGER DEFAULT 0",
]) {
  try {
    db.exec(alterSql);
  } catch {
    // column already exists
  }
}

// Empty profile id denotes the original account, including all pre-profile items.
export function getActiveProfileId(chatId) {
  return getSetting(`active_style_${chatId}`, '');
}

export function styleKey(chatId, profileId = getActiveProfileId(chatId)) {
  if (profileId && !/^p\d+$/.test(profileId)) throw new Error('Некорректный профиль');
  return profileId ? `${chatId}_${profileId}` : String(chatId);
}

export function listProfiles(chatId) {
  return JSON.parse(getSetting(`style_profiles_${chatId}`, '[{"id":"","name":"Основной"}]'));
}

export function selectProfile(chatId, id) {
  if (!listProfiles(chatId).some(p => p.id === id)) throw new Error('Профиль не найден');
  setSetting(`active_style_${chatId}`, id);
}

export function saveProfileName(chatId, value, create = false) {
  const name = String(value).trim().replace(/\s+/g, ' ');
  const profiles = listProfiles(chatId);
  const id = create ? 'p' + profiles.length : getActiveProfileId(chatId);
  if (!name || [...name].length > 28) throw new Error('Название должно содержать от 1 до 28 символов.');
  if (profiles.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('Такое название уже есть. Введи другое.');
  }
  if (create) profiles.push({ id, name });
  else profiles.find(p => p.id === id).name = name;
  setSetting(`style_profiles_${chatId}`, JSON.stringify(profiles));
  selectProfile(chatId, id);
  return id;
}

export function profileName(chatId, id = getActiveProfileId(chatId)) {
  return listProfiles(chatId).find(p => p.id === id)?.name || 'Основной';
}

export function getAllowedUsers() {
  try {
    return JSON.parse(getSetting('allowed_users', '{}'));
  } catch {
    return {};
  }
}

const DEFAULT_USER_VIDEO_LIMIT = Math.max(
  1,
  Number.parseInt(process.env.USER_VIDEO_LIMIT || '10', 10) || 10
);
const UNLIMITED_CHAT_IDS = new Set(
  String(process.env.UNLIMITED_CHAT_IDS || '8349464872')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

export function isUnlimitedUser(chatId, adminChatId = '') {
  const id = String(chatId || '').trim();
  if (!id) return true;
  if (adminChatId && id === String(adminChatId)) return true;
  return UNLIMITED_CHAT_IDS.has(id);
}

export function getUserVideoQuota(chatId, adminChatId = '') {
  const id = String(chatId || '').trim();
  if (isUnlimitedUser(id, adminChatId)) {
    return { unlimited: true, limit: Infinity, used: 0, remaining: Infinity };
  }
  const limitRaw = Number.parseInt(
    getSetting(`user_quota_limit_${id}`, String(DEFAULT_USER_VIDEO_LIMIT)),
    10
  );
  const usedRaw = Number.parseInt(getSetting(`user_quota_used_${id}`, '0'), 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : DEFAULT_USER_VIDEO_LIMIT;
  const used = Number.isFinite(usedRaw) && usedRaw >= 0 ? usedRaw : 0;
  return { unlimited: false, limit, used, remaining: Math.max(0, limit - used) };
}

export function consumeUserVideoQuota(chatId, adminChatId = '', count = 1) {
  const id = String(chatId || '').trim();
  if (isUnlimitedUser(id, adminChatId)) return getUserVideoQuota(id, adminChatId);
  const q = getUserVideoQuota(id, adminChatId);
  const nextUsed = q.used + Math.max(1, Number(count) || 1);
  setSetting(`user_quota_used_${id}`, String(nextUsed));
  return { unlimited: false, limit: q.limit, used: nextUsed, remaining: Math.max(0, q.limit - nextUsed) };
}

export function addUserVideoQuota(chatId, delta = 10) {
  const id = String(chatId || '').trim();
  const q = getUserVideoQuota(id, '');
  const nextLimit = q.limit + Math.max(1, Number(delta) || 10);
  setSetting(`user_quota_limit_${id}`, String(nextLimit));
  return { unlimited: false, limit: nextLimit, used: q.used, remaining: Math.max(0, nextLimit - q.used) };
}

export function addAllowedUser(chatId, name = '') {
  const users = getAllowedUsers();
  users[String(chatId)] = name || String(chatId);
  setSetting('allowed_users', JSON.stringify(users));
  return users;
}

export function removeAllowedUser(chatId) {
  const users = getAllowedUsers();
  delete users[String(chatId)];
  setSetting('allowed_users', JSON.stringify(users));
  return users;
}

function instagramHandle(target) {
  return String(target).trim().toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\//, '')
    .replace(/^@/, '').split(/[/?#]/)[0];
}

export function seedSourcesFromConfig() {
  if (!fs.existsSync(PATHS.sourcesFile)) return;
  const raw = fs.readFileSync(PATHS.sourcesFile, 'utf8');
  const list = JSON.parse(raw);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO sources (id, type, category, target, label, template, enabled, notes, preset_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const syncCategory = db.prepare(`
    UPDATE sources SET category = ?, label = ?, notes = ? WHERE id = ?
  `);
  for (const s of list) {
    let preset = '';
    if (s.scope === 'owner_preset') {
      if (!CONFIG.adminChatId) continue;
      // Bind on first import. A restart or profile switch must not move this donor.
      preset = styleKey(CONFIG.adminChatId);
      const existing = getSources().find(row => row.type === 'instagram' &&
        instagramHandle(row.target) === instagramHandle(s.target));
      if (existing) continue;
    }
    const cat = s.category || (s.type === 'local_folder' ? 'personal' : 'memes');
    insert.run(
      s.id,
      s.type,
      cat,
      s.target,
      s.label || s.target,
      s.template || 'triple_circle',
      s.enabled ? 1 : 0,
      s.notes || '',
      preset
    );
    syncCategory.run(cat, s.label || s.target, s.notes || '', s.id);
  }
  if (CONFIG.adminChatId) {
    const names = presetDonors(CONFIG.adminChatId);
    if (names.length) console.log('[reels] Active preset', profileName(CONFIG.adminChatId), names.join(' '));
  }
}

export function presetDonors(chatId, profileId = getActiveProfileId(chatId)) {
  const key = styleKey(chatId, profileId);
  return getSources(true).filter(s => s.preset_key && s.preset_key === key)
    .map(s => '@' + instagramHandle(s.target));
}

export function sourcesForProfile(chatId, profileId = getActiveProfileId(chatId)) {
  const key = styleKey(chatId, profileId);
  return getSources(true).filter(s => !s.preset_key || s.preset_key === key);
}

export function getSources(onlyEnabled = false) {
  const sql = onlyEnabled
    ? 'SELECT * FROM sources WHERE enabled = 1 ORDER BY created_at ASC'
    : 'SELECT * FROM sources ORDER BY created_at ASC';
  return db.prepare(sql).all();
}

export function getSourceById(id) {
  return db.prepare('SELECT * FROM sources WHERE id = ?').get(id);
}

export function upsertSource({
  id,
  type,
  category = 'memes',
  target,
  label,
  template = 'triple_circle',
  enabled = true,
  notes = '',
}) {
  db.prepare(`
    INSERT INTO sources (id, type, category, target, label, template, enabled, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      category = excluded.category,
      target = excluded.target,
      label = excluded.label,
      template = excluded.template,
      enabled = excluded.enabled,
      notes = excluded.notes
  `).run(id, type, category, target, label || target, template, enabled ? 1 : 0, notes);
  return getSourceById(id);
}

export function toggleSource(id) {
  const src = getSourceById(id);
  if (!src) return null;
  const next = src.enabled ? 0 : 1;
  db.prepare('UPDATE sources SET enabled = ? WHERE id = ?').run(next, id);
  return getSourceById(id);
}

export function updateSourceTemplate(id, template) {
  db.prepare('UPDATE sources SET template = ? WHERE id = ?').run(template, id);
  return getSourceById(id);
}

export function deleteSource(id) {
  const res = db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  return res.changes > 0;
}

// Ignore tracking parameters and Instagram permalink variants when checking a skip.
function instagramCode(url) {
  return String(url || '').match(/^https?:\/\/(?:[\w-]+\.)?instagram\.com\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]+)(?:[/?#]|$)/i)?.[1] || '';
}
db.function('instagram_code', { deterministic: true }, instagramCode);
db.exec('CREATE INDEX IF NOT EXISTS items_by_owner_source ON items(assigned_to, source_id)');
db.exec("CREATE INDEX IF NOT EXISTS items_by_profile ON items(assigned_to, COALESCE(profile_id, ''), id)");
const seenReel = db.prepare(`
  SELECT 1 FROM items
  WHERE assigned_to = ? AND (source_id = ? OR status != 'rejected')
    AND COALESCE(profile_id, '') = ?
    AND (external_id IN (?, ?) OR (url != '' AND url = ?) OR instagram_code(url) = ?)
  LIMIT 1
`);

export function hasSeenItem(sourceId, externalId, url = '', assignedTo = '', profileId = getActiveProfileId(assignedTo)) {
  const ext = String(externalId);
  const uid = String(assignedTo || '').trim();
  if (uid) {
    const scopedExt = `${ext}::u${uid}`;
    const code = instagramCode(url);
    if (code || getSourceById(sourceId)?.type === 'instagram') {
      return Boolean(seenReel.get(uid, sourceId, profileId, ext, scopedExt, String(url), code || null));
    }
    const row = url
      ? db
          .prepare(
            "SELECT id FROM items WHERE assigned_to = ? AND (external_id = ? OR external_id = ? OR (url != '' AND url = ?)) LIMIT 1"
          )
          .get(uid, ext, scopedExt, String(url))
      : db
          .prepare('SELECT id FROM items WHERE assigned_to = ? AND (external_id = ? OR external_id = ?) LIMIT 1')
          .get(uid, ext, scopedExt);
    return Boolean(row);
  }
  if (instagramCode(url)) {
    return Boolean(db.prepare("SELECT 1 FROM items WHERE status != 'rejected' AND (external_id = ? OR url = ?) LIMIT 1")
      .get(ext, String(url)));
  }
  const row = url
    ? db
        .prepare("SELECT id FROM items WHERE external_id = ? OR (url != '' AND url = ?) LIMIT 1")
        .get(ext, String(url))
    : db.prepare('SELECT id FROM items WHERE external_id = ? LIMIT 1').get(ext);
  return Boolean(row);
}

export function createItem({
  sourceId,
  externalId,
  url = '',
  caption = '',
  rawPath = '',
  renderedPath = '',
  templateId,
  bannerUsed = '',
  status = 'pending_mod',
  assignedTo = '',
  profileId = getActiveProfileId(assignedTo),
  views = 0,
  renderOptions = {},
}) {
  const uid = String(assignedTo || '').trim();
  let finalExternalId = String(externalId);
  if (uid) {
    const conflict = db
      .prepare('SELECT id FROM items WHERE source_id = ? AND external_id = ? LIMIT 1')
      .get(sourceId, finalExternalId);
    if (conflict) {
      finalExternalId = `${finalExternalId}::u${uid}`;
      const conflict2 = db
        .prepare('SELECT id FROM items WHERE source_id = ? AND external_id = ? LIMIT 1')
        .get(sourceId, finalExternalId);
      if (conflict2) {
        finalExternalId = `${finalExternalId}_${Date.now()}`;
      }
    }
  }
  const info = db
    .prepare(`
      INSERT INTO items (
        source_id, external_id, url, caption, raw_path, rendered_path,
        template_id, banner_used, status, profile_id, assigned_to, views, render_options
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      sourceId,
      finalExternalId,
      url,
      caption,
      rawPath,
      renderedPath,
      templateId,
      bannerUsed,
      status,
      profileId,
      uid,
      Number(views) || 0,
      JSON.stringify(renderOptions)
    );
  return getItemById(Number(info.lastInsertRowid));
}

export function getItemById(id) {
  return db.prepare('SELECT * FROM items WHERE id = ?').get(id);
}

export function updateItem(id, patch) {
  const allowed = [
    'render_options',
    'rendered_path',
    'approved_path',
    'template_id',
    'banner_used',
    'status',
    'tg_message_id',
    'caption',
    'error_message',
  ];
  const sets = [];
  const values = [];
  for (const key of allowed) {
    if (patch[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(patch[key]);
    }
  }
  if (!sets.length) return getItemById(id);
  sets.push("updated_at = datetime('now')");
  values.push(id);
  db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return getItemById(id);
}

export function reusableReels(chatId, profileId, beforeId = Number.MAX_SAFE_INTEGER) {
  return db.prepare(`
    SELECT i.* FROM items i JOIN sources s ON s.id = i.source_id
    WHERE i.assigned_to = ? AND COALESCE(i.profile_id, '') != ?
      AND i.status IN ('approved', 'published') AND i.id < ?
      AND s.type = 'instagram' AND s.enabled = 1 AND i.url != ''
    ORDER BY i.id DESC LIMIT 30
  `).all(String(chatId), profileId, beforeId);
}

export function getPendingItems(limit = 20, assignedTo = null, profileId = null) {
  if (assignedTo && profileId !== null) {
    return db.prepare("SELECT * FROM items WHERE status = 'pending_mod' AND assigned_to = ? AND COALESCE(profile_id, '') = ? ORDER BY id DESC LIMIT ?")
      .all(String(assignedTo), profileId, limit);
  }
  if (assignedTo) {
    return db
      .prepare(
        "SELECT * FROM items WHERE status = 'pending_mod' AND (assigned_to = ? OR assigned_to = '') ORDER BY id DESC LIMIT ?"
      )
      .all(String(assignedTo), limit);
  }
  return db
    .prepare("SELECT * FROM items WHERE status = 'pending_mod' ORDER BY id DESC LIMIT ?")
    .all(limit);
}

export function getUnnotifiedPendingItems(limit = 10) {
  return db
    .prepare("SELECT * FROM items WHERE status = 'pending_mod' AND tg_message_id IS NULL ORDER BY id ASC LIMIT ?")
    .all(limit);
}

export function getStats(assignedTo = null) {
  const rows = assignedTo
    ? db.prepare('SELECT status, COUNT(*) as cnt FROM items WHERE assigned_to = ? GROUP BY status').all(String(assignedTo))
    : db.prepare('SELECT status, COUNT(*) as cnt FROM items GROUP BY status').all();
  const counts = { pending_mod: 0, approved: 0, rejected: 0, error: 0, total: 0 };
  for (const r of rows) {
    counts[r.status] = Number(r.cnt);
    counts.total += Number(r.cnt);
  }
  const sources = db.prepare('SELECT COUNT(*) as cnt FROM sources WHERE enabled = 1').get();
  counts.activeSources = Number(sources?.cnt || 0);
  counts.teamMembers = Object.keys(getAllowedUsers()).length;
  return counts;
}

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function getLocalDayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function seedDefaultChannels() {
  const cnt = db.prepare('SELECT COUNT(*) as c FROM channels').get()?.c || 0;
  if (cnt > 0) return;

  const starter = [
    {
      name: 'Playerok Reels #1 (Приколы/Скетчи)',
      platform: 'instagram',
      niche: 'Приколы и скетчи',
      offer: 'Playerok',
      daily_goal: 3,
      owner: 'Команда',
      notes: 'Только Playerok, запрещены армия/криминал/чужие реакции',
    },
    {
      name: 'Playerok TikTok #2 (Приколы/Скетчи)',
      platform: 'tiktok',
      niche: 'Приколы и скетчи',
      offer: 'Playerok',
      daily_goal: 3,
      owner: 'Команда',
      notes: 'От 12 сек — мидролл 700 ₽/100к',
    },
    {
      name: 'CS2 Нарезки #1',
      platform: 'tiktok',
      niche: 'CS2 / Игры',
      offer: 'CS-дроп / Баннер',
      daily_goal: 3,
      owner: 'Команда',
      notes: 'Хайлайты, моменты, кейсы CS2',
    },
    {
      name: 'CS2 Нарезки #2',
      platform: 'youtube',
      niche: 'CS2 / Игры',
      offer: 'CS-дроп / Баннер',
      daily_goal: 2,
      owner: 'Команда',
      notes: 'YouTube Shorts по CS2 (без лицензионной музыки)',
    },
    {
      name: 'Кино-нарезки Reels #1',
      platform: 'instagram',
      niche: 'Фильмы и сериалы',
      offer: 'LiteVPN / VPN',
      daily_goal: 3,
      owner: 'Команда',
      notes: '⚠️ НЕ лить на YouTube (Content ID)! В Reels заходит спокойно',
    },
    {
      name: 'Кино-нарезки TikTok #2',
      platform: 'tiktok',
      niche: 'Фильмы и сериалы',
      offer: 'LiteVPN / VPN',
      daily_goal: 3,
      owner: 'Команда',
      notes: '⚠️ НЕ лить на YouTube (Content ID)!',
    },
    {
      name: 'VPN / Оффер #1 (Shorts)',
      platform: 'youtube',
      niche: 'Мемы / Реакции',
      offer: 'Dato VPN / LiteVPN',
      daily_goal: 3,
      owner: 'Команда',
      notes: 'Можно реакции, мемы, универсальный контент',
    },
    {
      name: 'VPN / Оффер #2 (Reels)',
      platform: 'instagram',
      niche: 'Юмор / Вирусное',
      offer: 'BUXU / Platega / VPN',
      daily_goal: 3,
      owner: 'Команда',
      notes: 'Резервный канал под баннерную рекламу',
    },
  ];

  const ins = db.prepare(`
    INSERT INTO channels (name, platform, niche, offer, daily_goal, owner, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const ch of starter) {
    ins.run(ch.name, ch.platform, ch.niche, ch.offer, ch.daily_goal, ch.owner, ch.notes);
  }
}

export function listChannelsWithTodayProgress(day = getLocalDayKey()) {
  const rows = db
    .prepare(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM publish_logs l WHERE l.channel_id = c.id AND l.day = ?) as today_count,
        (SELECT COUNT(*) FROM publish_logs l WHERE l.channel_id = c.id) as total_count,
        (SELECT MAX(l.created_at) FROM publish_logs l WHERE l.channel_id = c.id) as last_published_at
      FROM channels c
      WHERE c.active = 1
      ORDER BY c.id ASC
    `)
    .all(day);

  return rows.map((r) => ({
    ...r,
    today_count: Number(r.today_count || 0),
    total_count: Number(r.total_count || 0),
    daily_goal: Number(r.daily_goal || 3),
    content_id_warning:
      r.platform === 'youtube' && /фильм|кино|сериал/i.test(`${r.niche} ${r.name}`),
  }));
}

export function createChannel({
  name,
  platform,
  niche,
  offer,
  daily_goal = 3,
  owner = '',
  handle = '',
  email = '',
  videos_given = 0,
  url = '',
  notes = '',
}) {
  const info = db
    .prepare(`
      INSERT INTO channels (name, platform, niche, offer, daily_goal, owner, handle, email, videos_given, url, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      String(name || '').trim(),
      String(platform || 'instagram').toLowerCase(),
      String(niche || '').trim(),
      String(offer || '').trim(),
      Math.max(1, Number.parseInt(daily_goal, 10) || 3),
      String(owner || '').trim(),
      String(handle || '').trim(),
      String(email || '').trim(),
      Math.max(0, Number.parseInt(videos_given, 10) || 0),
      String(url || '').trim(),
      String(notes || '').trim()
    );
  return db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(info.lastInsertRowid));
}

export function updateChannel(id, patch) {
  const allowed = [
    'name',
    'platform',
    'niche',
    'offer',
    'daily_goal',
    'owner',
    'handle',
    'email',
    'videos_given',
    'url',
    'notes',
    'active',
  ];
  const sets = [];
  const vals = [];
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = ?`);
      if (k === 'daily_goal') {
        vals.push(Math.max(1, Number.parseInt(patch[k], 10) || 1));
      } else if (k === 'videos_given') {
        vals.push(Math.max(0, Number.parseInt(patch[k], 10) || 0));
      } else {
        vals.push(patch[k]);
      }
    }
  }
  if (!sets.length) return db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
  vals.push(id);
  db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
}

export function adjustVideosGiven(channelId, delta = 1) {
  db.prepare('UPDATE channels SET videos_given = MAX(0, COALESCE(videos_given, 0) + ?) WHERE id = ?').run(
    Number(delta) || 0,
    Number(channelId)
  );
  return db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(channelId));
}

export function deleteChannel(id) {
  return db.prepare('DELETE FROM channels WHERE id = ?').run(id).changes > 0;
}

export function logPublish({ channelId, itemId = null, postUrl = '', note = '', day = getLocalDayKey() }) {
  const info = db
    .prepare(`
      INSERT INTO publish_logs (channel_id, item_id, day, post_url, note)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(Number(channelId), itemId ? Number(itemId) : null, day, String(postUrl || ''), String(note || ''));
  return db.prepare('SELECT * FROM publish_logs WHERE id = ?').get(Number(info.lastInsertRowid));
}

export function undoLastPublishToday(channelId, day = getLocalDayKey()) {
  const row = db
    .prepare('SELECT id FROM publish_logs WHERE channel_id = ? AND day = ? ORDER BY id DESC LIMIT 1')
    .get(Number(channelId), day);
  if (!row) return false;
  return db.prepare('DELETE FROM publish_logs WHERE id = ?').run(row.id).changes > 0;
}

export function getRecentPublishHistory(days = 7) {
  return db
    .prepare(`
      SELECT l.day, COUNT(*) as count
      FROM publish_logs l
      WHERE l.day >= date('now', 'localtime', ?)
      GROUP BY l.day
      ORDER BY l.day DESC
    `)
    .all(`-${Math.max(1, days - 1)} days`);
}

export function getRecentLogs(limit = 25) {
  return db
    .prepare(`
      SELECT l.*, c.name as channel_name, c.platform, c.offer
      FROM publish_logs l
      JOIN channels c ON c.id = l.channel_id
      ORDER BY l.id DESC
      LIMIT ?
    `)
    .all(limit);
}

export function getCycleStartDay() {
  let start = getSetting('cycle_start_day', '');
  if (!start) {
    start = getLocalDayKey();
    setSetting('cycle_start_day', start);
  }
  return start;
}

export function setCycleStartDay(dayStr) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dayStr || '').trim())) {
    setSetting('cycle_start_day', String(dayStr).trim());
  }
  return getCycleStartDay();
}

function addDaysToDayKey(dayKey, offsetDays) {
  const [y, m, d] = String(dayKey).split('-').map((x) => Number.parseInt(x, 10));
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function getThirtyDayMatrix(startDay = getCycleStartDay(), numDays = 30) {
  const days = [];
  for (let i = 0; i < numDays; i++) {
    days.push(addDaysToDayKey(startDay, i));
  }
  const firstDay = days[0];
  const lastDay = days[days.length - 1];

  const rows = db
    .prepare(`
      SELECT channel_id, day, COUNT(*) as count
      FROM publish_logs
      WHERE day >= ? AND day <= ?
      GROUP BY channel_id, day
    `)
    .all(firstDay, lastDay);

  const counts = {};
  for (const r of rows) {
    const cid = String(r.channel_id);
    if (!counts[cid]) counts[cid] = {};
    counts[cid][r.day] = Number(r.count || 0);
  }

  return { startDay, days, counts };
}

seedSourcesFromConfig();
if (getSetting('migration_disable_legacy_ig_v1', '') !== '1') {
  for (const oldId of ['ig_marme_laugh', 'ig_memprikol_krug', 'ig_exxelent892', 'ig_yapster_blah', 'ig_thienlao196']) {
    db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(oldId);
  }
  setSetting('migration_disable_legacy_ig_v1', '1');
}
if (getSetting('migration_reenable_ig_batch2_v1', '') !== '1') {
  for (const id of ['ig_exxelent892', 'ig_yapster_blah']) {
    db.prepare('UPDATE sources SET enabled = 1 WHERE id = ?').run(id);
  }
  setSetting('migration_reenable_ig_batch2_v1', '1');
}
if (getSetting('migration_reenable_all_ig_v1', '') !== '1') {
  for (const id of ['ig_marme_laugh', 'ig_memprikol_krug', 'ig_thienlao196']) {
    db.prepare('UPDATE sources SET enabled = 1 WHERE id = ?').run(id);
  }
  setSetting('migration_reenable_all_ig_v1', '1');
}
if (getSetting('migration_audit_cleanup_dec2026', '') !== '1') {
  for (const id of [
    'ig_pryanik65', 'ig_naizkrug2', 'ig_bikspesel', 'ig_w4x_anything',
    'ig_memodel0707', 'ig_chipatochipsi', 'ig_meme_sich',
    'ig_pososatoo', 'ig_memmer777',
  ]) {
    db.prepare('UPDATE sources SET enabled = 0 WHERE id = ?').run(id);
  }
  setSetting('migration_audit_cleanup_dec2026', '1');
}
if (getSetting('migration_lenno_quota_20_v1', '') !== '1') {
  const lennoId = '1060054052';
  const users = getAllowedUsers();
  if (!users[lennoId]) addAllowedUser(lennoId, 'Len No');
  const curLimit = Number.parseInt(getSetting(`user_quota_limit_${lennoId}`, '0'), 10) || 0;
  if (curLimit < 20) setSetting(`user_quota_limit_${lennoId}`, '20');
  setSetting('migration_lenno_quota_20_v1', '1');
}
seedDefaultChannels();

export default db;
