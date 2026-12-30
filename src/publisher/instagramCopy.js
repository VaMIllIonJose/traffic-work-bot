// Use the same Japanese caption in the preview, the approval manifest and Upload-Post.
const captions = {
  memes: [
    '何度見ても、ここで笑ってしまう。😂✨',
    'こういう瞬間って、つい誰かに見せたくなる。🤭🔥',
    '笑いをこらえるの、難しすぎる。🤣',
    'まさかこんな展開になるとは。😳💥',
    '気づいたらもう一回見てた。👀✨',
    'なんだか元気が出る一場面。☀️😄',
  ],
  sketches: [
    'こういう人、身近にいませんか？😅',
    'このやりとり、どこかで見たことある。🤭✨',
    'この絶妙な間がたまらない。😂🔥',
    '笑っちゃうくらい、あるある。🙌😄',
  ],
  shock: [
    '一瞬の出来事に思わず息をのんだ。😳⚡',
    '何が起きたのか、思わず見返した。👀💥',
    'この先の展開、予想できましたか？🤯🔥',
  ],
  movie: [
    '何度でも見返したくなるワンシーン。🎬✨',
    'この場面、どの映画か分かりますか？🍿🤔',
    '短い一場面なのに、続きが気になる。🔥🎥',
  ],
};

export const TMM_COMMENT =
  'В TMM мы настроили бота, который сам собирает такие ролики. Хочешь так же? Пришли этот рилс в директ со словом «TMM» — покажу, как всё устроено.';

export function instagramCaption(item = {}) {
  const source = String(item.source_id || '').toLowerCase();
  const group = String(item.template_id || '').startsWith('movie_banner') ? 'movie'
    : source.includes('shock') ? 'shock'
    : /sketch|vine|alezha|dialog/.test(source) ? 'sketches'
    : 'memes';
  const pool = captions[group];
  return pool[Math.abs(Number.parseInt(item.id, 10) || 0) % pool.length];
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
