import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { PATHS, ROOT_DIR } from '../config.js';
import { getCycleStartDay, getThirtyDayMatrix, listChannelsWithTodayProgress, getLocalDayKey } from '../db.js';

const PLATFORM_LABELS = {
  tiktok: 'TIKTOK',
  instagram: 'INSTAGRAM',
  youtube: 'YT SHORTS',
};

const PLATFORM_COLORS = {
  TIKTOK: { bg: 'FFD5F5FA', fg: 'FF0E7490' },
  INSTAGRAM: { bg: 'FFFCE7F3', fg: 'FF9D174D' },
  'YT SHORTS': { bg: 'FFFEE2E2', fg: 'FF991B1B' },
};

function colLetter(n) {
  let s = '';
  while (n > 0) {
    const mod = (n - 1) % 26;
    s = String.fromCharCode(65 + mod) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * Builds a professionally formatted multi-sheet Excel (.xlsx) tracker workbook
 * with live SUMIF formulas, dropdowns, 30-day conditional formatting, and niche grouping.
 */
export async function buildExcelWorkbook({ outputPath = null } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'TRAFFIC WORK';
  wb.created = new Date();

  const channels = listChannelsWithTodayProgress(getLocalDayKey());
  const matrix = getThirtyDayMatrix(getCycleStartDay(), 30);

  // Order cleanly by niche group so accounts under each niche sit together
  const nicheRank = (c) => {
    const txt = `${c.niche} ${c.offer}`.toLowerCase();
    if (txt.includes('playerok') || txt.includes('прикол') || txt.includes('скетч')) return 1;
    if (txt.includes('реакц') || c.platform === 'youtube') return 2;
    if (txt.includes('cs2') || txt.includes('cs-дроп')) return 3;
    if (txt.includes('кино') || txt.includes('фильм')) return 4;
    return 5;
  };
  const sortedChannels = [...channels].sort((a, b) => nicheRank(a) - nicheRank(b) || a.id - b.id);

  // ================= SHEET 1: Учёт 30 дней =================
  const ws = wb.addWorksheet('Учёт 30 дней', {
    views: [{ state: 'frozen', xSplit: 5, ySplit: 2 }],
  });

  // Title banner row 1
  const totalCols = 11 + 30;
  ws.mergeCells(1, 1, 1, totalCols);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = `TRAFFIC WORK — 30-дневный трекер аккаунтов по нишам и контроль команды (старт: ${matrix.startDay})`;
  titleCell.font = { name: 'Segoe UI', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  titleCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  ws.getRow(1).height = 30;

  // Header row 2
  const headers = [
    'Площадка',
    'Ниша',
    'Оффер / Баннер',
    'Ответственный',
    'Ник аккаунта (@)',
    'Привязанный Gmail',
    'Статус',
    'План/день',
    'Выдано видео',
    'Выложено всего',
    'Остаток у чел.',
    ...matrix.days.map((d, i) => `Д${i + 1}\n${d.slice(8, 10)}.${d.slice(5, 7)}`),
  ];

  const headerRow = ws.getRow(2);
  headerRow.values = headers;
  headerRow.height = 32;
  headerRow.eachCell((cell, colNum) => {
    cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: colNum >= 12 ? 'FF1E3A8A' : 'FF1E293B' },
    };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF334155' } },
      bottom: { style: 'medium', color: { argb: 'FF475569' } },
      left: { style: 'thin', color: { argb: 'FF334155' } },
      right: { style: 'thin', color: { argb: 'FF334155' } },
    };
  });

  const startDataRow = 3;
  sortedChannels.forEach((ch, idx) => {
    const r = startDataRow + idx;
    const row = ws.getRow(r);
    row.height = 24;

    const platText = PLATFORM_LABELS[ch.platform] || String(ch.platform || '').toUpperCase();
    const firstDayCol = colLetter(12); // L
    const lastDayCol = colLetter(11 + 30); // AO

    const dayValues = matrix.days.map((d) => {
      const cnt = Number(matrix.counts[String(ch.id)]?.[d] || 0);
      return cnt;
    });

    row.getCell(1).value = platText;
    row.getCell(2).value = ch.niche || 'Приколы';
    row.getCell(3).value = ch.offer || 'Playerok';
    row.getCell(4).value = ch.owner || 'Ярик';
    row.getCell(5).value = ch.handle || '@';
    row.getCell(6).value = ch.email || '';
    row.getCell(7).value = ch.notes?.toLowerCase().includes('тенев') ? 'Теневой бан' : 'Активен';
    row.getCell(8).value = Number(ch.daily_goal || 3);
    row.getCell(9).value = Number(ch.videos_given || 0);
    row.getCell(10).value = { formula: `SUM(${firstDayCol}${r}:${lastDayCol}${r})` };
    row.getCell(11).value = { formula: `I${r}-J${r}` };

    dayValues.forEach((v, dIdx) => {
      const cell = row.getCell(12 + dIdx);
      cell.value = v;
      cell.dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"0,1,2,3,4,5"'],
      };
    });

    row.getCell(7).dataValidation = {
      type: 'list',
      allowBlank: false,
      formulae: ['"Прогрев,Активен,Пауза,Теневой бан"'],
    };

    // Row styling
    for (let c = 1; c <= totalCols; c++) {
      const cell = row.getCell(c);
      cell.font = { name: 'Segoe UI', size: 10, bold: c === 1 || c === 4 || c === 10 };
      cell.alignment = {
        horizontal: c === 2 || c === 3 || c === 5 || c === 6 ? 'left' : 'center',
        vertical: 'middle',
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };

      if (c === 1 && PLATFORM_COLORS[platText]) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: PLATFORM_COLORS[platText].bg } };
        cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: PLATFORM_COLORS[platText].fg } };
      } else if (c === 9) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3E8FF' } };
        cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF6B21A8' } };
      } else if (c === 10) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBEAFE' } };
        cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF1E40AF' } };
      }
    }
  });

  const endDataRow = startDataRow + Math.max(0, sortedChannels.length - 1);

  // Totals row at bottom of Sheet 1
  const sumRowNum = endDataRow + 1;
  const sumRow = ws.getRow(sumRowNum);
  sumRow.height = 26;
  sumRow.getCell(1).value = 'ИТОГО';
  for (let c = 8; c <= totalCols; c++) {
    const col = colLetter(c);
    sumRow.getCell(c).value = { formula: `SUM(${col}${startDataRow}:${col}${endDataRow})` };
  }
  for (let c = 1; c <= totalCols; c++) {
    const cell = sumRow.getCell(c);
    cell.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
  }

  // Conditional formatting for 30-day grid (Green >= daily_goal, Yellow >=1, Light Gray = 0)
  if (sortedChannels.length > 0) {
    const gridRef = `L${startDataRow}:${colLetter(totalCols)}${endDataRow}`;
    ws.addConditionalFormatting({
      ref: gridRef,
      rules: [
        {
          type: 'expression',
          formulae: [`L${startDataRow}>=$H${startDataRow}`],
          style: {
            fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFC6EFCE' } },
            font: { color: { argb: 'FF006100' }, bold: true },
          },
          priority: 1,
        },
        {
          type: 'expression',
          formulae: [`AND(L${startDataRow}>0,L${startDataRow}<$H${startDataRow})`],
          style: {
            fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFFEB9C' } },
            font: { color: { argb: 'FF9C6500' }, bold: true },
          },
          priority: 2,
        },
        {
          type: 'expression',
          formulae: [`L${startDataRow}=0`],
          style: {
            fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFF1F5F9' } },
            font: { color: { argb: 'FF94A3B8' } },
          },
          priority: 3,
        },
      ],
    });
  }

  // Column widths
  const widths = [14, 22, 18, 16, 24, 28, 14, 11, 13, 14, 14];
  widths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });
  for (let c = 12; c <= totalCols; c++) {
    ws.getColumn(c).width = 7.2;
  }

  // ================= SHEET 2: Контроль команды =================
  const wsTeam = wb.addWorksheet('Контроль команды');
  wsTeam.mergeCells('A1:F1');
  const tTitle = wsTeam.getCell('A1');
  tTitle.value = 'Контроль выдачи видео и выполнения нормы по команде';
  tTitle.font = { name: 'Segoe UI', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  tTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  tTitle.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  wsTeam.getRow(1).height = 28;

  const teamHeaders = ['Ответственный', 'Аккаунтов', 'План / день', 'Выдано Яриком', 'Выложено всего', 'Остаток на руках'];
  const thRow = wsTeam.getRow(2);
  thRow.values = teamHeaders;
  thRow.height = 26;
  thRow.eachCell((c) => {
    c.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  const owners = [...new Set(sortedChannels.map((c) => (c.owner || 'Без владельца').trim()))];
  owners.forEach((ow, idx) => {
    const r = 3 + idx;
    const row = wsTeam.getRow(r);
    row.height = 23;
    row.getCell(1).value = ow;
    row.getCell(2).value = { formula: `COUNTIF('Учёт 30 дней'!D${startDataRow}:D${endDataRow}, A${r})` };
    row.getCell(3).value = { formula: `SUMIF('Учёт 30 дней'!D${startDataRow}:D${endDataRow}, A${r}, 'Учёт 30 дней'!H${startDataRow}:H${endDataRow})` };
    row.getCell(4).value = { formula: `SUMIF('Учёт 30 дней'!D${startDataRow}:D${endDataRow}, A${r}, 'Учёт 30 дней'!I${startDataRow}:I${endDataRow})` };
    row.getCell(5).value = { formula: `SUMIF('Учёт 30 дней'!D${startDataRow}:D${endDataRow}, A${r}, 'Учёт 30 дней'!J${startDataRow}:J${endDataRow})` };
    row.getCell(6).value = { formula: `D${r}-E${r}` };
    for (let c = 1; c <= 6; c++) {
      const cell = row.getCell(c);
      cell.font = { name: 'Segoe UI', size: 10, bold: c === 1 };
      cell.alignment = { horizontal: c === 1 ? 'left' : 'center', vertical: 'middle' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    }
  });
  [24, 14, 14, 18, 18, 18].forEach((w, i) => {
    wsTeam.getColumn(i + 1).width = w;
  });

  // ================= SHEET 3: Шпаргалка по нишам =================
  const wsRules = wb.addWorksheet('Шпаргалка по нишам');
  wsRules.mergeCells('A1:D1');
  const rTitle = wsRules.getCell('A1');
  rTitle.value = 'Правила площадок, ниш и офферов';
  rTitle.font = { name: 'Segoe UI', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
  rTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  rTitle.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  wsRules.getRow(1).height = 28;

  const rHead = wsRules.getRow(2);
  rHead.values = ['Ниша', 'Площадки', 'Оффер', 'Ключевые правила'];
  rHead.height = 24;
  rHead.eachCell((c) => {
    c.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    c.alignment = { horizontal: 'left', vertical: 'middle', indent: 1 };
  });

  const rulesData = [
    ['Приколы / Скетчи', 'Instagram + TikTok (YouTube НЕЛЬЗЯ!)', 'Playerok', '1 аккаунт = 1 оффер; <12с козырёк; >=12с мидролл 700 ₽/100к; в ТТ описание строго RU + #реки; в IG белый JP текст; пауза 3ч между постами; 50K+ просм. к сдаче.'],
    ['YouTube Реакции', 'YT SHORTS', 'Пока без баннера (позже VPN)', 'Формат 12–33с с дублем «Нельзя смеяться»; только проверенные YouTube-безопасные ролики без мата/крови/АП.'],
    ['CS2 Нарезки', 'TIKTOK + YT SHORTS', 'CS-дроп / Баннер', 'Хайлайты, про-моменты, кейсы; без треков с авторским правом на YouTube.'],
    ['Кино / Сериалы', 'INSTAGRAM + TIKTOK (НЕ на YouTube!)', 'LiteVPN / Dato VPN', 'YouTube блокирует по Content ID; Reels и TikTok пропускают спокойно.'],
  ];
  rulesData.forEach((arr, i) => {
    const row = wsRules.getRow(3 + i);
    row.values = arr;
    row.height = 38;
    row.eachCell((c) => {
      c.font = { name: 'Segoe UI', size: 10 };
      c.alignment = { vertical: 'middle', wrapText: true };
      c.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
    });
  });
  [22, 34, 24, 78].forEach((w, i) => {
    wsRules.getColumn(i + 1).width = w;
  });

  if (outputPath) {
    await wb.xlsx.writeFile(outputPath);
  }
  return wb;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const out = path.join(ROOT_DIR, 'TRAFFIC_WORK_Таблица_30дней.xlsx');
  await buildExcelWorkbook({ outputPath: out });
  console.log('[excel] ✅ Таблица создана:', out);
}
