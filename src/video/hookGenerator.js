import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorker, PSM } from 'tesseract.js';
import { CONFIG, PATHS } from '../config.js';
import { loadTemplatesConfig } from './templates.js';
import { generateAiText, isAiRouterEnabled } from '../ai/aiRouter.js';

const execFileAsync = promisify(execFile);
let rusOcrWorkerPromise = null;

async function getRusOcrWorker() {
  if (!rusOcrWorkerPromise) {
    const cacheDir = path.join(PATHS.data, 'tessdata');
    fs.mkdirSync(cacheDir, { recursive: true });
    rusOcrWorkerPromise = (async () => {
      const worker = await createWorker('rus', 1, {
        cachePath: cacheDir,
        logger: () => {},
      });
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      });
      return worker;
    })();
  }
  return rusOcrWorkerPromise;
}

const BANNED_CLICKBAIT_RE =
  /(досмотри|смотри\s+до\s+конца|жди\s+концовк|концовка\s+убил|это\s+надо\s+видеть|подпишись|подписывайся|ставь\s+лайк|ссылка\s+в\s+шапке|продолжение\s+в)/i;

// Donors that use pure clean framing without generated top/bottom text hooks
export const CLEAN_NO_HOOK_SOURCES = new Set(['ig_krugvine_rus', 'ig_lisa_schitaet']);

const TOPIC_RULES = [
  {
    re: /(мотивац|мотиватор|поднять|вдохнов|успех|дисциплин)/i,
    hooks: ['СКИНЬ ГЛАВНОМУ МОТИВАТОРУ', 'ОТМЕТЬ СВОЕГО МОТИВАТОРА', 'КОГДА ВКЛЮЧИЛ ДИСЦИПЛИНУ'],
  },
  {
    re: /(стройк|строит|ремонт|прораб|цемент|кирпич|перфоратор|плитк|электрик|сантехник)/i,
    hooks: ['СКИНЬ МАСТЕРУ РЕМОНТА', 'ОТПРАВЬ ТОМУ КТО В РЕМОНТЕ', 'КОГДА НАНЯЛ БРИГАДУ'],
  },
  {
    re: /(велик|велосипед|самокат|scooter|байк|мотоцикл|мопед)/i,
    hooks: ['СКИНЬ ДРУГУ НА ДВУХ КОЛЁСАХ', 'ОТПРАВЬ ТОМУ САМОМУ ГОНЩИКУ', 'КОГДА ВЫЕХАЛ ПРОКАТИТЬСЯ'],
  },
  {
    re: /(tt_shock|повезло|нежданчик|чудом|улетел|пролетел|сальто)/i,
    hooks: ['ОТПРАВЬ БЕЗ КОНТЕКСТА', 'В МИЛЛИМЕТРЕ ОТ ФЕЙЛА', 'СКИНЬ ВЕЗУЧЕМУ ДРУГУ'],
  },
  {
    re: /(коты|котов|кошк|котя|котик|мяу|cat|kitty|kitten|питомц)/i,
    hooks: ['СКИНЬ ВЛАДЕЛЬЦУ КОТА', 'КОГДА В ДОМЕ ЕСТЬ КОТ', 'ОТПРАВЬ КОШАТНИКУ'],
  },
  {
    re: /(собак|пёс|пес\b|щен|животн|звер|animal|dog|pet)/i,
    hooks: ['СКИНЬ ВЛАДЕЛЬЦУ ПСА', 'ОТПРАВЬ ЛЮБИТЕЛЮ ЖИВОТНЫХ', 'КОГДА ЗАВЁЛ ПИТОМЦА'],
  },
  {
    re: /(работ|офис|начальник|босс|пятниц|понедельник|коллег|зарплат|смен)/i,
    hooks: ['СКИНЬ КОЛЛЕГЕ ПО РАБОТЕ', 'ОТПРАВЬ В РАБОЧИЙ ЧАТ', 'КОГДА ВЫШЕЛ НА СМЕНУ'],
  },
  {
    re: /(деньг|денег|бабл|кредит|долг|ипотек|миллион|богат|цен[аы])/i,
    hooks: ['СКИНЬ ТОМУ КТО ЖДЁТ ЗП', 'КОГДА ПРИШЛА ЗАРПЛАТА', 'ОТПРАВЬ ТРАНЖИРЕ'],
  },
  {
    re: /(утро|утром|спать|будильник|не высп|подъём|подъем)/i,
    hooks: ['СКИНЬ СОННОМУ ДРУГУ', 'КОГДА ПРОЗВЕНЕЛ БУДИЛЬНИК', 'КАЖДОЕ УТРО ПОНЕДЕЛЬНИКА'],
  },
  {
    re: /(магазин|касс|пятёрочк|пятерочк|продукт|покупк|скидк|очеред)/i,
    hooks: ['ЗАШЁЛ ТОЛЬКО ЗА ХЛЕБОМ', 'СКИНЬ ЛЮБИТЕЛЮ АКЦИЙ', 'ЗНАКОМАЯ СИТУАЦИЯ НА КАССЕ'],
  },
  {
    re: /(машин|авто\b|водител|дтп|дорог|гаи|дпс|прав[аы]\b|парковк|рул[ья]|бмв|мерс|китайц)/i,
    hooks: ['ОТПРАВЬ ВЛАДЕЛЬЦУ АВТО', 'СКИНЬ ТОМУ КТО ЗА РУЛЁМ', 'ВОДИТЕЛИ СРАЗУ ПОЙМУТ'],
  },
  {
    re: /(метро|автобус|маршрутк|трамвай|поезд|такси|транспорт)/i,
    hooks: ['СКИНЬ ЛЮБИТЕЛЮ ТАКСИ', 'УТРО В ЧАС ПИК', 'ОТПРАВЬ ПОПУТЧИКУ'],
  },
  {
    re: /(девушк|парен|жен[ауы]|муж\b|отношен|свадьб|любов|свидан)/i,
    hooks: ['ОТПРАВЬ ВТОРОЙ ПОЛОВИНКЕ', 'СКИНЬ И НИЧЕГО НЕ ПИШИ', 'ЗНАКОМО КАЖДОЙ ПАРЕ'],
  },
  {
    re: /(школ|учёб|учеб|экзамен|универ|учител|урок|физр|студент|пар[аы]\b)/i,
    hooks: ['СКИНЬ ОДНОКРУППНИКУ', 'ОТПРАВЬ ЛУЧШЕМУ СОСЕДУ ПО ПАРТЕ', 'СТУДЕНТЫ ПОЙМУТ СРАЗУ'],
  },
  {
    re: /(ед[аыу]|кухн|готов|шашлык|пицц|бургер|поесть|диет|голод|кофе|чай)/i,
    hooks: ['СКИНЬ ТОМУ КТО НА ДИЕТЕ', 'ОТПРАВЬ ЛЮБИТЕЛЮ ПОЕСТЬ', 'Я В ДВА ЧАСА НОЧИ'],
  },
  {
    re: /(спорт|зал\b|качал|футбол|трениров|бой\b|бокс|бег\b|пресс|турник)/i,
    hooks: ['СКИНЬ НАПАРНИКУ ПО ЗАЛУ', 'КОГДА ОБЕЩАЛ НАЧАТЬ С ПОНЕДЕЛЬНИКА', 'ОТПРАВЬ СПОРТСМЕНУ'],
  },
  {
    re: /(мам[ауы]|бат[яи]|отец|пап[ауы]|ребён|ребен|дети|сын\b|дочь|бабушк)/i,
    hooks: ['ОТПРАВЬ В СЕМЕЙНЫЙ ЧАТ', 'КОГДА БАТЯ ВЗЯЛСЯ ЗА ДЕЛО', 'УЗНАЛИ СВОИХ РОДИТЕЛЕЙ?'],
  },
  {
    re: /(друг|брат|кент|кореш|пацан|компани|тусовк)/i,
    hooks: ['У КАЖДОГО ЕСТЬ ТАКОЙ ДРУГ', 'СКИНЬ ЛУЧШЕМУ КЕНТУ', 'ОТПРАВЬ И НЕ ОБЪЯСНЯЙ'],
  },
  {
    re: /(игр[аыу]|гейм|комп|дота|кс\b|майнкрафт|тиммейт|катка)/i,
    hooks: ['СКИНЬ СВОЕМУ ТИММЕЙТУ', 'КОГДА ЗАШЛИ НА ОДНУ КАТКУ', 'ОТПРАВЬ В ИГРОВОЙ ЧАТ'],
  },
  {
    re: /(фейл|fail|пранк|prank|упал|разбил|сломал)/i,
    hooks: ['СКИНЬ МАСТЕРУ НЕЛОВКИХ СИТУАЦИЙ', 'ОТПРАВЬ БЕЗ КОНТЕКСТА', 'У КАЖДОГО ЕСТЬ ТАКОЙ ДРУГ'],
  },
];

async function extractRussianTextFromVideo(inputPath, duration = 10) {
  if (!inputPath || !fs.existsSync(inputPath)) return '';
  const tmpDir = path.join(PATHS.data, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dur = Math.max(2, Number(duration) || 10);
  const stamps = [
    Math.max(0.5, dur * 0.2),
    Math.max(1.0, dur * 0.5),
    Math.max(1.5, dur * 0.8),
  ];
  const files = [];
  const collected = [];
  try {
    const worker = await getRusOcrWorker();
    for (let i = 0; i < stamps.length; i++) {
      const f = path.join(tmpDir, `hook_ocr_${Date.now()}_${i}.png`);
      files.push(f);
      await execFileAsync(
        CONFIG.ffmpegBin,
        [
          '-y', '-loglevel', 'error',
          '-ss', stamps[i].toFixed(2),
          '-i', inputPath,
          '-frames:v', '1',
          '-vf', 'scale=540:-2',
          f,
        ],
        { timeout: 8_000 }
      );
      if (fs.existsSync(f)) {
        const { data } = await worker.recognize(f);
        const text = String(data?.text || '').replace(/\s+/g, ' ').trim();
        if (/[а-яё]{3,}/i.test(text)) collected.push(text);
      }
    }
  } catch {
    // non-fatal, fall back to caption/default hooks
  } finally {
    for (const f of files) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
  }
  return collected.join(' ').trim();
}

function stripHashtagsAndNoise(text) {
  return String(text || '')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[a-z0-9._-]+/gi, ' ')
    .replace(/[^\p{L}\p{N}\s?!.,/—–-]/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function wrapTwoLines(text, maxLineLen = 22) {
  const words = text.split(/\s+/).filter(Boolean);
  if (text.length <= maxLineLen || words.length <= 1) return [text];

  const line1 = [];
  const line2 = [];
  for (const w of words) {
    const candidate = [...line1, w].join(' ');
    if (line2.length === 0 && (line1.length === 0 || candidate.length <= maxLineLen)) {
      line1.push(w);
    } else {
      line2.push(w);
    }
  }
  if (!line2.length) return [line1.join(' ')];
  return [line1.join(' '), line2.join(' ')];
}

/**
 * Picks a contextual 1-2 line Russian hook caption matching the video's actual idea/topic.
 */
export function pickContextualHookLines(rawCaption = '', sourceId = '', extraOcrText = '') {
  if (CLEAN_NO_HOOK_SOURCES.has(String(sourceId || '').trim())) {
    return [];
  }
  const cleaned = stripHashtagsAndNoise(rawCaption);
  const hasCyrillic = /[а-яё]/i.test(cleaned);

  // 1. If the video has a crisp short Russian title/caption (6..34 chars) and is NOT stale clickbait, prefer single-line!
  if (hasCyrillic && cleaned.length >= 6 && cleaned.length <= 34 && !BANNED_CLICKBAIT_RE.test(cleaned)) {
    return wrapTwoLines(cleaned.toUpperCase(), 24);
  }

  // 2. Otherwise match topic keywords across the full raw caption + OCR on-screen Russian text + sourceId
  const haystack = `${rawCaption} ${extraOcrText} ${sourceId}`;
  for (const rule of TOPIC_RULES) {
    if (rule.re.test(haystack)) {
      const picked = rule.hooks[Math.floor(Math.random() * rule.hooks.length)];
      return wrapTwoLines(picked, 24);
    }
  }

  // 3. Fallback to templates.json list
  try {
    const cfg = loadTemplatesConfig();
    const list = Array.isArray(cfg.topHookTexts)
      ? cfg.topHookTexts.filter((t) => Boolean(t) && !BANNED_CLICKBAIT_RE.test(t))
      : [];
    if (list.length) {
      const picked = list[Math.floor(Math.random() * list.length)];
      return wrapTwoLines(picked, 24);
    }
  } catch {
    // ignore
  }
  return ['ОТПРАВЬ ТОМУ САМОМУ'];
}

async function generateAiVideoHook(inputPath, duration, rawCaption, ocrText) {
  if (!isAiRouterEnabled()) return null;
  const tmpDir = path.join(PATHS.data, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dur = Math.max(2, Number(duration) || 10);
  const framePaths = [];
  try {
    if (inputPath && fs.existsSync(inputPath)) {
      const stamps = [Math.max(0.5, dur * 0.22), Math.max(1.0, dur * 0.52), Math.max(1.5, dur * 0.80)];
      for (let i = 0; i < stamps.length; i++) {
        const f = path.join(tmpDir, `ai_hook_${Date.now()}_${i}.jpg`);
        await execFileAsync(
          CONFIG.ffmpegBin,
          [
            '-y', '-loglevel', 'error',
            '-ss', stamps[i].toFixed(2),
            '-i', inputPath,
            '-frames:v', '1',
            '-vf', 'scale=360:-2',
            '-q:v', '6',
            f,
          ],
          { timeout: 8_000 }
        );
        if (fs.existsSync(f)) framePaths.push(f);
      }
    }

    // NEVER pass foreign/Japanese IG whitewash captions (they are fake SEO descriptions unrelated to the meme!)
    const cleanCap = stripHashtagsAndNoise(rawCaption);
    const ruCaption = /[а-яё]{4,}/i.test(cleanCap) ? cleanCap : '';
    const contextHint = [ruCaption, ocrText]
      .filter(Boolean)
      .join(' | ')
      .slice(0, 220);

    const prompt =
      'Ты главный редактор вирусных Reels и TikTok с акцентом на метрику Sends per Reach (пересылки в ЛС). ' +
      'Посмотри на кадры и прочитай русские субтитры в кадре. ' +
      'Напиши ОДНУ ультра-короткую триггерную подпись В ОДНУ СТРОКУ, которая заставит зрителя переслать ролик другу/паре/коллеге или узнать себя ' +
      '(примеры: "ОТПРАВЬ ВЛАДЕЛЬЦУ БМВ", "СКИНЬ ТОМУ КТО НА ДИЕТЕ", "У КАЖДОГО ЕСТЬ ТАКОЙ ДРУГ", "КОГДА БАТЯ ВЗЯЛСЯ ЗА РЕМОНТ", "СКИНЬ И НИЧЕГО НЕ ПИШИ"). ' +
      'СТРОГО ЗАПРЕЩЕНО писать выгоревшие штампы: "ДОСМОТРИ ДО КОНЦА", "СМОТРИ ДО КОНЦА", "ЭТО НАДО ВИДЕТЬ", "КОНЦОВКА УБИЛА", "ШОК". ' +
      'Правила: 2-4 слова, МАКСИМУМ 24 символа, ЗАГЛАВНЫМИ БУКВАМИ, без мата, без эмодзи, без кавычек, без хештегов. ' +
      (contextHint ? `Контекст из ролика: ${contextHint}. ` : '') +
      'Верни ТОЛЬКО готовую фразу.';

    const aiRes = await generateAiText({ prompt, imagePaths: framePaths, timeoutMs: 10_000 });
    if (!aiRes?.text) return null;
    const cleaned = aiRes.text
      .split(/\r?\n/)[0]
      .replace(/["'«»`*#]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    const words = cleaned.split(/\s+/).filter(Boolean);
    const lastWord = words[words.length - 1] || '';
    // Reject truncated/broken fragments or banned clickbait clichés
    if (
      /[А-ЯЁ]/i.test(cleaned) &&
      !BANNED_CLICKBAIT_RE.test(cleaned) &&
      cleaned.length >= 9 &&
      cleaned.length <= 34 &&
      words.length >= 2 &&
      lastWord.length >= 3
    ) {
      return wrapTwoLines(cleaned, 24);
    }
    return null;
  } catch {
    return null;
  } finally {
    for (const f of framePaths) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
  }
}

export async function pickContextualHookLinesAsync(
  rawCaption = '',
  sourceId = '',
  inputPath = '',
  duration = 10
) {
  if (CLEAN_NO_HOOK_SOURCES.has(String(sourceId || '').trim())) {
    return [];
  }
  // 1. Try AI Router (Gemini Vision -> OpenRouter -> Groq) FIRST — 0 MB RAM and <1s!
  const aiLines = await generateAiVideoHook(inputPath, duration, rawCaption, '');
  if (aiLines?.length) return aiLines;

  // 2. Only run heavy local Russian OCR if NO AI Vision key is configured AND caption has no Cyrillic
  const cleaned = stripHashtagsAndNoise(rawCaption);
  const hasCyrillic = /[а-яё]/i.test(cleaned);
  let ocrText = '';
  if (!hasCyrillic && inputPath && !isAiRouterEnabled()) {
    ocrText = await extractRussianTextFromVideo(inputPath, duration);
  }

  // 3. Guaranteed local fallback (OCR + topic rules + neutral viral hooks)
  const lines = pickContextualHookLines(rawCaption, sourceId, ocrText);
  return lines.length ? lines : ['ОТПРАВЬ ДРУГУ'];
}
