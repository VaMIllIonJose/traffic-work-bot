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

export function instagramPreview(item) {
  return [
    '<b>🇯🇵 Описание Reels</b>',
    `<code>${instagramCaption(item)}</code>`,
    '<b>💬 Первый комментарий TMM</b>',
    `<code>${TMM_COMMENT}</code>`,
  ].join('\n');
}
