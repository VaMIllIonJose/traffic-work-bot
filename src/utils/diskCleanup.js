import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';

/**
 * Safely cleans old temporary/cache media files from data/raw, data/rendered, and data/tmp
 * to prevent unbounded disk growth (NEVER touches data/approved or data/local_pool!).
 */
export function runDiskCleanup({
  rawMaxAgeHours = 48,
  renderedMaxAgeHours = 48,
  tmpMaxAgeHours = 6,
} = {}) {
  const now = Date.now();
  const targets = [
    { dir: PATHS.raw, maxAgeMs: rawMaxAgeHours * 3600 * 1000, label: 'raw' },
    { dir: PATHS.rendered, maxAgeMs: renderedMaxAgeHours * 3600 * 1000, label: 'rendered' },
    { dir: path.join(PATHS.data, 'tmp'), maxAgeMs: tmpMaxAgeHours * 3600 * 1000, label: 'tmp' },
  ];

  let removedFiles = 0;
  let freedBytes = 0;

  for (const t of targets) {
    if (!t.dir || !fs.existsSync(t.dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(t.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const full = path.join(t.dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > t.maxAgeMs) {
          fs.unlinkSync(full);
          removedFiles++;
          freedBytes += st.size;
        }
      } catch {
        // ignore locked/in-use files
      }
    }
  }

  const freedMb = Number((freedBytes / (1024 * 1024)).toFixed(1));
  if (removedFiles > 0) {
    console.log(`[cleanup] Автоочистка диска: удалено ${removedFiles} старых файлов, освобождено ${freedMb} МБ.`);
  }
  return { removedFiles, freedMb };
}
