import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { probeVideo } from './probe.js';
import { addMovTracks, MOV_RESERVE } from './movTracks.js';

const run = promisify(execFile);
export const devices = [
  { name: 'iPhone 13 mini', crf: 20, max: 8000, make: 'Apple', model: 'iPhone 13 mini', software: '17.5.1', audioRate: 48000, audioBitrate: '160k' },
  { name: 'iPhone 15 Pro', crf: 18, max: 10000, make: 'Apple', model: 'iPhone 15 Pro', software: '18.1', audioRate: 48000, audioBitrate: '192k' },
  { name: 'Универсальный', crf: 21, max: 7500, make: '', model: '', software: '', audioRate: 48000, audioBitrate: '160k' },
];
export const places = [
  ['Без гео', ''], ['Лос-Анджелес', '+34.0522-118.2437/'],
  ['Москва', '+55.7558+037.6173/'], ['Казань', '+55.7961+049.1064/'],
  ['Дубай', '+25.2048+055.2708/'], ['Бали · Денпасар', '-08.6500+115.2167/'],
];

function randomRecentIsoDate() {
  const daysBack = 3 + Math.floor(Math.random() * 180);
  const jitterMs = Math.floor(Math.random() * 86_400_000);
  return new Date(Date.now() - daysBack * 86_400_000 - jitterMs).toISOString().replace(/\.\d{3}Z$/, '.000000Z');
}

async function shortSha256(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 10);
}

export async function exportMov(file, dir, deviceIndex, placeIndex) {
  const { outputPath } = await exportMovWithReport(file, dir, deviceIndex, placeIndex);
  return outputPath;
}

export async function exportMovWithReport(file, dir, deviceIndex, placeIndex) {
  const device = devices[deviceIndex ?? 1] || devices[1];
  const [city, geo] = places[placeIndex] || places[0];
  const src = await probeVideo(file.path);
  const srcHash = await shortSha256(file.path);
  const rate = Math.min(device.max, Math.floor((42 * 8192) / src.duration) - 200);
  if (rate < 550) throw Error('Слишком длинное видео для Telegram');

  const createdIso = randomRecentIsoDate();
  const output = path.join(dir, `${file.id}.mov`);
  const tags = {
    creation_time: createdIso,
    'com.apple.quicktime.creationdate': createdIso,
    ...(device.make ? { 'com.apple.quicktime.make': device.make } : {}),
    ...(device.model ? { 'com.apple.quicktime.model': device.model } : {}),
    ...(device.software ? { 'com.apple.quicktime.software': device.software } : {}),
    ...(geo ? { 'com.apple.quicktime.location.ISO6709': geo, 'com.apple.quicktime.location.name': city } : {}),
  };

  await run(
    CONFIG.ffmpegBin,
    [
      '-nostdin', '-v', 'error', '-y', '-i', file.path,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx265', '-preset', 'veryfast', '-x265-params', 'pools=2:frame-threads=2:log-level=error',
      '-crf', String(device.crf), '-maxrate', `${rate}k`, '-bufsize', `${rate * 2}k`, '-tag:v', 'hvc1',
      '-vf','scale=out_color_matrix=bt709','-colorspace','bt709','-color_trc','bt709','-color_primaries','bt709','-color_range','tv','-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', String(device.audioRate), '-b:a', device.audioBitrate,
      '-movflags', '+use_metadata_tags','-moov_size',String(MOV_RESERVE),
      ...(device.make ? ['-metadata:s:v:0', 'handler_name=Core Media Video', '-metadata:s:a:0', 'handler_name=Core Media Audio'] : []),
      ...Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]),
      output,
    ],
    { timeout: 600_000 }
  );

  await addMovTracks(output,src);
  const out = await probeVideo(output);
  if (
    out.codec !== 'hevc' ||
    out.width !== src.width ||
    out.height !== src.height ||
    out.hasAudio !== src.hasAudio ||
    Math.abs(out.duration - src.duration) > 0.15 ||
    out.sizeBytes > 49_000_000
  ) {
    throw Error('Ошибка проверки MOV');
  }
  const outHash = await shortSha256(output);
  const report = [
    `Кодек: ${src.codec} → ${out.codec} (hvc1)`,
    `Длина: ${src.duration.toFixed(2)}с → ${out.duration.toFixed(2)}с (без изменений)`,
    `Вес: ${(src.sizeBytes / 1048576).toFixed(2)} → ${(out.sizeBytes / 1048576).toFixed(2)} МБ`,
    `Аудио: AAC ${device.audioRate / 1000} kHz / ${device.audioBitrate}`,
    `Дата: ${createdIso.slice(0, 10)} | Хеш: ${srcHash} → ${outHash}`,
  ].join('\n');

  return { outputPath: output, report, src, out, createdIso, srcHash, outHash };
}
