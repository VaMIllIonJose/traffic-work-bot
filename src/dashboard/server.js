import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS } from '../config.js';
import { buildExcelWorkbook } from '../scripts/build-excel-tracker.js';
import {
  adjustVideosGiven,
  createChannel,
  deleteChannel,
  getCycleStartDay,
  getLocalDayKey,
  getRecentLogs,
  getRecentPublishHistory,
  getStats,
  getThirtyDayMatrix,
  listChannelsWithTodayProgress,
  logPublish,
  setCycleStartDay,
  undoLastPublishToday,
  updateChannel,
} from '../db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function listApprovedFiles() {
  if (!fs.existsSync(PATHS.approved)) return [];
  return fs
    .readdirSync(PATHS.approved)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, 30)
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(PATHS.approved, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function startDashboardServer(port = Number(process.env.DASHBOARD_PORT || 3333)) {
  const dashPass = String(process.env.DASHBOARD_PASSWORD || '').trim();
  const dashUser = String(process.env.DASHBOARD_USER || 'admin').trim();
  const dashHost = String(process.env.DASHBOARD_HOST || '127.0.0.1').trim();

  const server = http.createServer(async (req, res) => {
    try {
      if (dashPass) {
        const auth = String(req.headers.authorization || '');
        const expected = 'Basic ' + Buffer.from(`${dashUser}:${dashPass}`).toString('base64');
        if (auth !== expected) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="TRAFFIC WORK CRM"' });
          res.end('Authentication required');
          return;
        }
      }
      const url = new URL(req.url || '/', `http://localhost:${port}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(INDEX_HTML, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const day = url.searchParams.get('day') || getLocalDayKey();
        const channels = listChannelsWithTodayProgress(day);
        const history = getRecentPublishHistory(7);
        const logs = getRecentLogs(20);
        const botStats = getStats();
        const approved = listApprovedFiles();
        const matrix = getThirtyDayMatrix(getCycleStartDay(), 30);
        sendJson(res, 200, { day, channels, history, logs, botStats, approved, matrix });
        return;
      }

      if (method === 'GET' && pathname === '/api/export.xlsx') {
        const wb = await buildExcelWorkbook();
        const buf = await wb.xlsx.writeBuffer();
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="TRAFFIC_WORK_30days.xlsx"',
          'Cache-Control': 'no-store',
        });
        res.end(Buffer.from(buf));
        return;
      }

      if (method === 'GET' && pathname === '/api/export.csv') {
        const channels = listChannelsWithTodayProgress(getLocalDayKey());
        const matrix = getThirtyDayMatrix(getCycleStartDay(), 30);
        const escCsv = (val) => {
          const s = String(val ?? '').replace(/"/g, '""');
          return `"${s}"`;
        };
        const headers = [
          'ID',
          'Ответственный',
          'Аккаунт / Название',
          'Площадка',
          'Ник (@)',
          'Привязанный Gmail',
          'Ниша',
          'Оффер',
          'План/день',
          'Выдано видео',
          'Выложено всего',
          ...matrix.days.map((d, idx) => `День ${idx + 1} (${d.slice(5)})`),
        ];
        const lines = [headers.map(escCsv).join(';')];
        for (const c of channels) {
          const dayMap = matrix.counts[String(c.id)] || {};
          const row = [
            c.id,
            c.owner || '',
            c.name || '',
            c.platform || '',
            c.handle || '',
            c.email || '',
            c.niche || '',
            c.offer || '',
            c.daily_goal || 3,
            c.videos_given || 0,
            c.total_count || 0,
            ...matrix.days.map((d) => {
              const cnt = Number(dayMap[d] || 0);
              return cnt >= c.daily_goal ? `✅ ${cnt}/${c.daily_goal}` : cnt > 0 ? `${cnt}/${c.daily_goal}` : '0';
            }),
          ];
          lines.push(row.map(escCsv).join(';'));
        }
        const csv = '\uFEFF' + lines.join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="traffic-work-30days.csv"',
          'Cache-Control': 'no-store',
        });
        res.end(csv);
        return;
      }

      if (method === 'POST' && pathname === '/api/cycle-start') {
        const body = await readJsonBody(req);
        const startDay = setCycleStartDay(body.startDay);
        sendJson(res, 200, { startDay });
        return;
      }

      if (method === 'POST' && pathname === '/api/channels') {
        const body = await readJsonBody(req);
        if (!body.name) {
          sendJson(res, 400, { error: 'Укажите название канала' });
          return;
        }
        const created = createChannel(body);
        sendJson(res, 201, created);
        return;
      }

      const chMatch = pathname.match(/^\/api\/channels\/(\d+)$/);
      if (chMatch && method === 'PUT') {
        const id = Number(chMatch[1]);
        const body = await readJsonBody(req);
        const updated = updateChannel(id, body);
        sendJson(res, 200, updated);
        return;
      }
      if (chMatch && method === 'DELETE') {
        const id = Number(chMatch[1]);
        deleteChannel(id);
        sendJson(res, 200, { ok: true });
        return;
      }

      const pubMatch = pathname.match(/^\/api\/channels\/(\d+)\/publish$/);
      if (pubMatch && method === 'POST') {
        const channelId = Number(pubMatch[1]);
        const body = await readJsonBody(req);
        const entry = logPublish({
          channelId,
          itemId: body.itemId || null,
          postUrl: body.postUrl || '',
          note: body.note || '',
          day: body.day || getLocalDayKey(),
        });
        sendJson(res, 201, entry);
        return;
      }

      const undoMatch = pathname.match(/^\/api\/channels\/(\d+)\/undo$/);
      if (undoMatch && method === 'POST') {
        const channelId = Number(undoMatch[1]);
        const body = await readJsonBody(req);
        const ok = undoLastPublishToday(channelId, body.day || getLocalDayKey());
        sendJson(res, 200, { ok });
        return;
      }

      const giveMatch = pathname.match(/^\/api\/channels\/(\d+)\/give$/);
      if (giveMatch && method === 'POST') {
        const channelId = Number(giveMatch[1]);
        const body = await readJsonBody(req);
        const delta = body.delta !== undefined ? Number(body.delta) : 1;
        const updated = adjustVideosGiven(channelId, delta);
        sendJson(res, 200, updated);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  server.listen(port, dashHost, () => {
    console.log(`[dashboard] Веб-пульт каналов запущен: http://${dashHost === '0.0.0.0' ? 'localhost' : dashHost}:${port}${dashPass ? ' (Basic Auth ON)' : ''}`);
  });

  return server;
}
