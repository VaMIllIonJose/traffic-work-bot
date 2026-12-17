import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG, PATHS } from '../config.js';

const execFileAsync = promisify(execFile);

/**
 * Multi-provider AI Router with automatic failover & quota cooldowns.
 * Priority order (only configured keys are used):
 *   1. Gemini API (GEMINI_API_KEY or comma-separated GEMINI_API_KEYS) — supports Vision + Text!
 *   2. OpenRouter API (OPENROUTER_API_KEY) — supports free/cheap models
 *   3. Groq API (GROQ_API_KEY) — ultra-fast Llama 3.3 / Qwen
 *
 * When any key hits 429 / quota exceeded / auth error, it is placed on cooldown
 * and the router seamlessly falls back to the next provider without breaking the bot.
 */

const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes cooldown after 429 / quota error
const cooldownMap = new Map();
let quotaAlertCallback = null;

export function setAiQuotaAlertHandler(fn) {
  quotaAlertCallback = typeof fn === 'function' ? fn : null;
}

function getGeminiKeys() {
  const multi = String(process.env.GEMINI_API_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const single = String(process.env.GEMINI_API_KEY || '').trim();
  if (single && !multi.includes(single)) multi.unshift(single);
  return multi;
}

export function getConfiguredAiProviders() {
  const list = [];
  getGeminiKeys().forEach((key, idx) => {
    list.push({
      id: `gemini_${idx + 1}`,
      type: 'gemini',
      label: `Gemini #${idx + 1}`,
      key,
      model: (process.env.GEMINI_MODEL || 'gemini-2.0-flash').trim(),
      supportsVision: true,
    });
  });

  const openrouterKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (openrouterKey) {
    list.push({
      id: 'openrouter',
      type: 'openai_compat',
      label: 'OpenRouter',
      key: openrouterKey,
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      model: (process.env.OPENROUTER_MODEL || 'google/gemini-2.0-flash-exp:free').trim(),
      supportsVision: false,
    });
  }

  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (groqKey) {
    list.push({
      id: 'groq',
      type: 'openai_compat',
      label: 'Groq',
      key: groqKey,
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      model: (process.env.GROQ_MODEL || 'llama-3.3-70b-versatile').trim(),
      supportsVision: false,
    });
  }

  return list;
}

export function isAiRouterEnabled() {
  return getConfiguredAiProviders().length > 0;
}

function isOnCooldown(providerId) {
  const until = cooldownMap.get(providerId) || 0;
  return Date.now() < until;
}

function markCooldown(provider, reason) {
  cooldownMap.set(provider.id, Date.now() + COOLDOWN_MS);
  console.warn(`[aiRouter] ${provider.label} временно отключён на 30 мин (${reason})`);
  if (quotaAlertCallback) {
    try {
      quotaAlertCallback(provider, reason);
    } catch {
      // ignore alert errors
    }
  }
}

let discoveredGeminiModel = null;

async function resolveWorkingGeminiModel(apiKey) {
  if (discoveredGeminiModel) return discoveredGeminiModel;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(8_000) }
    );
    if (!res.ok) return null;
    const json = await res.json();
    const models = Array.isArray(json?.models) ? json.models : [];
    const usable = models
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
    // Prefer newest flash model (supports fast multimodal vision + text on Free Tier)
    const preferred =
      usable.find((n) => /^gemini-3.*flash/i.test(n) && !/thinking|tts|audio|image/i.test(n)) ||
      usable.find((n) => /^gemini-2\.5-flash-lite/i.test(n)) ||
      usable.find((n) => /^gemini-flash-latest$/i.test(n)) ||
      usable.find((n) => /flash/i.test(n) && !/1\.5|2\.0|tts|audio|image|live/i.test(n)) ||
      usable.find((n) => /flash/i.test(n)) ||
      usable[0];
    if (preferred) {
      discoveredGeminiModel = preferred;
      console.log(`[aiRouter] Автовыбрана актуальная модель Gemini: ${preferred}`);
      return preferred;
    }
  } catch {
    // ignore
  }
  return null;
}

async function callGemini(provider, { prompt, imagePaths = [], timeoutMs = 10_000 }) {
  const parts = [];
  for (const imgPath of imagePaths.slice(0, 3)) {
    if (imgPath && fs.existsSync(imgPath)) {
      const b64 = fs.readFileSync(imgPath).toString('base64');
      parts.push({ inline_data: { mime_type: 'image/jpeg', data: b64 } });
    }
  }
  parts.push({ text: prompt });

  const tryModel = async (modelName) => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      modelName
    )}:generateContent?key=${encodeURIComponent(provider.key)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 512 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
      err.status = res.status;
      throw err;
    }

    const json = await res.json();
    const text = json?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join(' ')
      .trim();
    if (!text) throw new Error('Empty Gemini response');
    return text;
  };

  const primaryModel = discoveredGeminiModel || provider.model;
  try {
    return await tryModel(primaryModel);
  } catch (err) {
    // If configured model returned 404 (deprecated/unavailable), auto-discover latest working Flash model once!
    if (Number(err?.status) === 404) {
      const fallbackModel = await resolveWorkingGeminiModel(provider.key);
      if (fallbackModel && fallbackModel !== primaryModel) {
        return await tryModel(fallbackModel);
      }
    }
    throw err;
  }
}

async function callOpenAiCompat(provider, { prompt, timeoutMs = 10_000 }) {
  const headers = {
    Authorization: `Bearer ${provider.key}`,
    'Content-Type': 'application/json',
  };
  if (provider.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://bothost.ru';
    headers['X-Title'] = 'TRAFFIC WORK Bot';
  }

  const res = await fetch(provider.endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: provider.model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 80,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status}: ${body.slice(0, 180)}`);
    err.status = res.status;
    throw err;
  }

  const json = await res.json();
  const text = String(json?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error(`Empty ${provider.label} response`);
  return text;
}

/**
 * Generates short text (optionally with vision keyframes on Gemini) across all configured
 * AI providers with automatic failover on 429/quota/network errors.
 * Returns { text, provider } or null if no provider succeeded.
 */
export async function generateAiText({ prompt, imagePaths = [], timeoutMs = 9_000, requireVision = false }) {
  const providers = getConfiguredAiProviders().filter((p) => (!requireVision || p.supportsVision));
  if (!providers.length) return null;

  for (const p of providers) {
    if (isOnCooldown(p.id)) continue;
    try {
      const text =
        p.type === 'gemini'
          ? await callGemini(p, { prompt, imagePaths, timeoutMs })
          : await callOpenAiCompat(p, { prompt, timeoutMs });
      return { text, provider: p.label };
    } catch (err) {
      const status = Number(err?.status || 0);
      const msg = String(err?.message || err);
      if (status === 429 || status === 402 || status === 403 || /quota|rate|limit|exhausted/i.test(msg)) {
        markCooldown(p, `HTTP ${status || 'limit'}`);
      } else {
        console.warn(`[aiRouter] ${p.label} ошибка: ${msg.slice(0, 140)} — переключаюсь на следующий API`);
      }
    }
  }
  return null;
}

export function getAiRouterStatusText() {
  const providers = getConfiguredAiProviders();
  if (!providers.length) return 'Локальный режим (без AI API ключей)';
  return providers
    .map((p) => `${p.label}${isOnCooldown(p.id) ? ' ⏳(лимит)' : ' ✅'}`)
    .join(' → ');
}

/**
 * Gemini Vision viral quality censor (runs BEFORE heavy FFmpeg render!).
 * Scores 3 keyframes from 1..10; returns { pass, score, reason } or null if Vision unavailable.
 */
export async function evaluateViralQualityWithVision(videoPath, meta, minScore = 7) {
  if (!isAiRouterEnabled() || !videoPath || !fs.existsSync(videoPath)) return null;
  const tmpDir = path.join(PATHS.data, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const dur = Math.max(2, Number(meta?.duration || 10));
  const stamps = [Math.max(0.5, dur * 0.2), Math.max(1.0, dur * 0.52), Math.max(1.5, dur * 0.82)];
  const framePaths = [];

  try {
    for (let i = 0; i < stamps.length; i++) {
      const f = path.join(tmpDir, `ai_censor_${Date.now()}_${i}.jpg`);
      await execFileAsync(
        CONFIG.ffmpegBin,
        [
          '-y', '-loglevel', 'error',
          '-ss', stamps[i].toFixed(2),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', 'scale=320:-2',
          '-q:v', '6',
          f,
        ],
        { timeout: 8_000 }
      );
      if (fs.existsSync(f)) framePaths.push(f);
    }
    if (!framePaths.length) return null;

    const prompt =
      'Ты жёсткий редактор миллионного TikTok/Reels канала с мемами и приколами. ' +
      'Посмотри на эти 3 кадра ролика и честно оцени его потенциал залётности от 1 до 10:\n' +
      '- 1..5: скучно, непонятная фигня, статичный текст/слайд, реклама, треш, странный обрывок без сюжета/юмора;\n' +
      '- 6: средненько, на грани;\n' +
      '- 7..10: живая реальная ситуация, смешной скетч, яркий фейл/экшен/животное, хочется досмотреть и переслать другу.\n' +
      'Верни ТОЛЬКО JSON без пояснений: {"score":8,"reason":"короткая причина на русском"}';

    const aiRes = await generateAiText({
      prompt,
      imagePaths: framePaths,
      timeoutMs: 10_000,
      requireVision: true,
    });
    if (!aiRes?.text) return null;
    const match = aiRes.text.match(/\{[\s\S]*?\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    const score = Number(parsed?.score);
    if (!Number.isFinite(score) || score < 1 || score > 10) return null;
    const reason = String(parsed?.reason || '').trim().slice(0, 80);
    return { pass: score >= minScore, score, reason };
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

/**
 * Post-render Gemini Vision QA Gate:
 * Checks 1 frame from the FINAL rendered video for fatal visual defects BEFORE sending to Telegram:
 * - Duplicate/double Playerok banner (donor's banner leaked inside our circle/square!)
 * - Giant blurry blob covering center/face of the video
 * - Visible donor rounded-rectangle border / donor background inside our circle
 */
export async function verifyRenderedVideoWithVision(renderedPath, duration = 10) {
  if (!isAiRouterEnabled() || !renderedPath || !fs.existsSync(renderedPath)) return { ok: true };
  const tmpDir = path.join(PATHS.data, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const framePath = path.join(tmpDir, `ai_qa_${Date.now()}.jpg`);
  try {
    const ts = Math.max(1.2, Math.min((Number(duration) || 10) * 0.4, (Number(duration) || 10) - 1.0));
    await execFileAsync(
      CONFIG.ffmpegBin,
      [
        '-y', '-loglevel', 'error',
        '-ss', ts.toFixed(2),
        '-i', renderedPath,
        '-frames:v', '1',
        '-vf', 'scale=360:-2',
        '-q:v', '5',
        framePath,
      ],
      { timeout: 8_000 }
    );
    if (!fs.existsSync(framePath)) return { ok: true };

    const prompt =
      'You are a strict QA inspector for a vertical meme video. Look at the circular/square video window in the middle of this frame (ignore the ONE valid Playerok banner at the very top above the circle and ignore the yellow text + rings below the circle).\n' +
      'Check ONLY for these 3 FATAL DEFECTS inside the circular/square video window:\n' +
      '1) DOUBLE BANNER: Is there a SECOND/duplicate Playerok or ad banner visible INSIDE the circle/square?\n' +
      '2) GIANT BLUR BLOB: Is a huge blurry smudge covering a big part (>20%) of the video or face inside the circle?\n' +
      '3) DONOR INNER FRAME: Is there a visible smaller rounded rectangle / donor background leaking inside our circle?\n' +
      'Reply ONLY with JSON: {"ok":true} if clean, or {"ok":false,"defect":"short Russian reason"} if any fatal defect exists.';

    const aiRes = await generateAiText({
      prompt,
      imagePaths: [framePath],
      timeoutMs: 9_000,
      requireVision: true,
    });
    if (!aiRes?.text) return { ok: true };
    const match = aiRes.text.match(/\{[\s\S]*?\}/);
    if (!match) return { ok: true };
    const parsed = JSON.parse(match[0]);
    if (parsed?.ok === false) {
      return { ok: false, defect: String(parsed.defect || 'дефект кадра').slice(0, 90) };
    }
    return { ok: true };
  } catch {
    return { ok: true };
  } finally {
    try {
      if (fs.existsSync(framePath)) fs.unlinkSync(framePath);
    } catch {}
  }
}
