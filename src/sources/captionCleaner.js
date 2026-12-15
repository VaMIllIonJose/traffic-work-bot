/**
 * Strips competitor @handles, Telegram/Instagram/TikTok links, and glued promo tails from captions.
 */
export function cleanCaption(rawText) {
  if (!rawText) return '';

  const lines = String(rawText)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => {
      if (/^(подпис(ывай|ать)|наш\s+канал|больше\s+видео|реклама|сотрудничеств|оригинал\s*:)/i.test(line)) {
        return false;
      }
      return true;
    })
    .map((line) =>
      line
        // Cut off inline glued promo tails like "Смотреть больше приколов 👉 Мы в MAX"
        .replace(/(?:смотреть\s+больше|больше\s+приколов|подпис(?:ывай|ать)\S*|наш\s+(?:тг|канал)|мы\s+в\s+(?:max|тг|telegram|вк|инст)|оригинал\s*:|источник\s*:).*/gi, '')
        // Remove full URLs and bare social domains
        .replace(/https?:\/\/\S+/gi, '')
        .replace(/\b(?:t\.me|telegram\.me|instagram\.com|instagr\.am|tiktok\.com|vk\.com|youtu\.be|youtube\.com)\/\S*/gi, '')
        // Remove @handles
        .replace(/(^|\s)@[a-z0-9._-]{2,}/gi, ' ')
        // Cleanup leftover trailing emojis/arrows/separators
        .replace(/[\s👉👇➡️📲🔥|•—–-]+$/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim()
    )
    .filter(Boolean);

  return lines.join(' ').slice(0, 350).trim();
}
