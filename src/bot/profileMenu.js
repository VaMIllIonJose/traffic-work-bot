import { InlineKeyboard } from 'grammy';
import {
  listProfiles, getActiveProfileId, profileName, getSourceById, reusableReels, hasSeenItem,
} from '../db.js';
import { getUserStyleSummary } from '../userStyles.js';
import { pausedDonors, getDonor } from './instagramDonor.js';

export function positionLabel(position) {
  return position === 'top' ? 'Над кружком' : 'Под кружком';
}

export function profileSummary(chatId, id = getActiveProfileId(chatId)) {
  const style = getUserStyleSummary(chatId, id);
  const bg = style.backgroundPreset?.label || (style.background ? 'Свой фон' : '🌅 Закат');
  return `👤 ${profileName(chatId, id)}\n${bg} · блюр ${style.backgroundBlurPct}%\n💬 ${positionLabel(style.hookPosition)} · ${style.ringsEnabled ? 'с кольцами' : 'без колец'}`;
}

export async function showProfiles(ctx, mode = 'ig', offset = 0) {
  const chatId = String(ctx.chat.id);
  const active = getActiveProfileId(chatId);
  const profiles = listProfiles(chatId);
  const keyboard = new InlineKeyboard();
  for (const p of profiles.slice(offset, offset + 8)) {
    const prefix = active === p.id ? '✅ ' : '👤 ';
    keyboard.text(prefix + p.name, `pr:pick:${mode}:${p.id || 'main'}`).row();
  }
  if (offset) keyboard.text('← Назад', `pr:list:${mode}:${Math.max(0, offset-8)}`);
  if (offset + 8 < profiles.length) keyboard.text('Дальше →', `pr:list:${mode}:${offset+8}`);
  if (keyboard.inline_keyboard.at(-1).length) keyboard.row();
  keyboard.text('➕ Создать профиль', 'pr:new').row()
    .text('🎨 Настроить текущий', 'style:home');
  await ctx.reply(`Выбери профиль для работы\n\n${profileSummary(chatId)}\n\nУ каждого профиля свои настройки, одобрения и пропуски. Профиль оформления не переключает аккаунт Upload-Post.`,
    { reply_markup: keyboard });
}

export async function showProfileStart(ctx, keyboard) {
  const chatId = String(ctx.chat.id);
  const state = getDonor(chatId);
  const donor = state?.sourceId && getSourceById(state.sourceId);
  const paused = pausedDonors(chatId);
  const messages = [profileSummary(chatId)];
  if (donor) messages.push('📌 ' + donor.target + ' · пропуски ' + state.skips + '/3');
  if (paused.size) {
    const mins = Math.ceil((Math.min(...paused.values()) - Date.now()) / 60000);
    messages.push(`На перерыве — ${paused.size}. Ближайший возврат через ${Math.max(1,mins)} мин.`);
  }
  messages.push('', 'Что собираем?');
  await ctx.reply(messages.join('\n'), { reply_markup: keyboard });
}

export async function showReplays(ctx, before = Number.MAX_SAFE_INTEGER) {
  const chatId = String(ctx.chat.id);
  const id = getActiveProfileId(chatId);
  const blocked = pausedDonors(chatId, id);
  const items = reusableReels(chatId, id, before);
  const kb = new InlineKeyboard();
  const unique = new Set();
  const lines = ['🎞 Одобренные Reels из других профилей', 'Соберу из исходника в стиле «' + profileName(chatId, id) + '».'];
  let last;
  for (const item of items) {
    last = item;
    if (blocked.has(item.source_id) || unique.has(item.url) || hasSeenItem(item.source_id, item.external_id, item.url, chatId, id)) continue;
    unique.add(item.url);
    lines.push('', `#${item.id} · ${profileName(chatId, item.profile_id)} · ${getSourceById(item.source_id)?.target}`, item.url.split('?')[0].slice(0,160));
    kb.text('Собрать #' + item.id, `pr:reuse:${id || 'main'}:${item.id}`);
    if (unique.size % 2 === 0) kb.row();
    if (unique.size >= 6) break;
  }
  if (!unique.size) lines.push('', 'Здесь пока нет доступных роликов.');
  if (kb.inline_keyboard.at(-1).length) kb.row();
  if (last && (items.length === 30 || last !== items.at(-1))) kb.text('Более ранние', 'pr:library:' + last.id).row();
  kb.text('← К подбору', 'pr:start');
  await ctx.reply(lines.join('\n'), { reply_markup: kb, link_preview_options: { is_disabled: true } });
}
