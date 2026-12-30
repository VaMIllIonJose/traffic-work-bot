import { CONFIG } from '../config.js';

// Independent of paid access, unlimited quotas and TMM export permissions.
export function isTmmOwnerAccount(chatId) {
  const id = String(chatId ?? '').trim();
  return id === '8349464872' || id === String(CONFIG.adminChatId || '7811283320');
}

export const canUseFirstComment = isTmmOwnerAccount;

// Proven clean Japanese whitewash caption used across top-performing Reels donors.
const PROVEN_JAPANESE_CAPTION =
  '買ってもらえなかったお菓子のバーコードを見たこの子、そこから急に動きが速くなった。';

export const TMM_COMMENT =
  'В TMM мы настроили бота, который сам собирает такие ролики. Хочешь так же? Пришли этот рилс в директ со словом «TMM» — покажу, как всё устроено.';

export function instagramCaption() {
  return PROVEN_JAPANESE_CAPTION;
}

export function safeInstagramCaption(value) {
  const text = String(value || '').trim();
  return /[ぁ-んァ-ヶ]/u.test(text) && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}\uFE0F\u200Dー々、。！？「」\s]+$/u.test(text)
    ? text : instagramCaption();
}

export function instagramPreview(item, recipient = item?.assigned_to) {
  const lines = [
    '<b>🇯🇵 Описание Reels</b>',
    `<code>${instagramCaption(item)}</code>`,
  ];
  if (canUseFirstComment(recipient)) lines.push(
    '<b>💬 Первый комментарий TMM</b>',
    `<code>${TMM_COMMENT}</code>`,
  );
  return lines.join('\n');
}
