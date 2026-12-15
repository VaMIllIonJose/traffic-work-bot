import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONFIG } from '../config.js';

const execFileAsync = promisify(execFile);

const REEL_URLS = [
  'https://www.instagram.com/reel/DgwbBkFjVBa/',
  'https://www.instagram.com/reel/DgYJ3_BSZwf/',
  'https://www.instagram.com/reel/DguPMwJzPyj/',
  'https://www.instagram.com/reel/Dgw8KvUkTGL/',
  'https://www.instagram.com/reel/DfZ1R7sGfKI/',
  'https://www.instagram.com/reel/DfeSnCivK_b/',
  'https://www.instagram.com/reel/Dgvjw_aySok/',
];

async function runMonid(endpoint, input) {
  const res = await fetch('https://api.monid.ai/v1/run', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CONFIG.monidApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ provider: 'sft', endpoint, input }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${txt.slice(0, 160)}`);
  }
  const j = await res.json();
  return j.output || j;
}

async function inspectReel(url) {
  try {
    const { stdout } = await execFileAsync(
      CONFIG.ytdlpBin,
      ['--dump-json', '--no-warnings', '--socket-timeout', '12', url],
      { maxBuffer: 10 * 1024 * 1024, timeout: 25_000 }
    );
    const info = JSON.parse(stdout.trim().split(/\r?\n/)[0]);
    return {
      url,
      ok: true,
      username: info.channel || info.uploader_id || info.uploader || '',
      uploader: info.uploader || '',
      views: info.view_count || 0,
      likes: info.like_count || 0,
      comments: info.comment_count || 0,
      duration: info.duration || 0,
      caption: String(info.description || info.title || '').replace(/\s+/g, ' ').slice(0, 260),
    };
  } catch (err) {
    return { url, ok: false, error: String(err.stderr || err.message || '').slice(0, 200) };
  }
}

async function main() {
  console.log('=== 1. Инспекция 7 рилсов ===');
  const results = await Promise.all(REEL_URLS.map(inspectReel));
  const handles = new Set();

  for (const r of results) {
    if (r.ok) {
      console.log(`\nURL: ${r.url}`);
      console.log(`  @${r.username} (${r.uploader}) | dur=${r.duration}s | views=${r.views} | likes=${r.likes} | comments=${r.comments}`);
      console.log(`  Caption: ${r.caption}`);
      if (r.username) handles.add(r.username.replace(/^@/, ''));
    } else {
      console.log(`\nURL: ${r.url} -> ERROR: ${r.error}`);
    }
  }

  console.log('\n=== 2. Профили и описания уникальных каналов ===');
  console.log('Найдено уникальных каналов:', [...handles]);

  for (const handle of handles) {
    try {
      const prof = await runMonid('/free/instagram/profile', { handle });
      console.log(`\n--- @${handle} ---`);
      console.log('Profile:', JSON.stringify({
        username: prof.username || prof.handle || handle,
        fullName: prof.fullName || prof.name || '',
        followers: prof.followers || prof.followerCount || 0,
        posts: prof.postsCount || prof.posts || 0,
        bio: prof.bio || prof.biography || '',
      }));
    } catch (err) {
      console.log(`\n--- @${handle} profile error: ${err.message} ---`);
    }

    try {
      const reels = await runMonid('/free/instagram/reels', { handle, limit: 5 });
      const list = reels.reels || reels.videos || reels.items || (Array.isArray(reels) ? reels : []);
      console.log(`  Top reels count: ${list.length}`);
      for (const v of list.slice(0, 3)) {
        console.log(`    - ${v.url || v.permalink} | views=${v.views || v.playCount || 0} | dur=${v.durationSeconds || v.duration || 0}s | ${String(v.caption || v.text || '').replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    } catch (err) {
      console.log(`  reels error: ${err.message}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
