import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, PATHS } from '../config.js';
import { tmmBasePath, tmmLayout } from '../video/tmm.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmm-preview-'));
Object.assign(PATHS, { data: dir, rendered: dir, approved: dir, dbFile: ':memory:', sourcesFile: path.join(dir, 'none.json') });
Object.assign(CONFIG, { adminChatId: '801', telegramBotToken: '801:offline', minVideoDurationSec: 1, ffmpegPreset: 'ultrafast' });
for (const key of ['GEMINI_API_KEY','GEMINI_API_KEYS','OPENROUTER_API_KEY','GROQ_API_KEY']) delete process.env[key];
const manager = '8349464872';
process.env.TMM_ALLOWED_CHAT_IDS = manager + ',802';
const { default: db, saveProfileName, getItemById, updateItem, setSetting } = await import('../db.js');
const { setTmmEnabled, userAssetsDir } = await import('../userStyles.js');
const { processRawVideo, rerenderItem } = await import('../sources/collector.js');
const { approveAndStageForPublish, approvedVersions } = await import('../publisher/interface.js');
const { createTelegramBot } = await import('../bot/telegramBot.js');
after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const ff = args => execFileSync(CONFIG.ffmpegBin, ['-v','error', ...args], { maxBuffer: 4 * 1024 * 1024 });
const rawPath = path.join(dir, 'source.mp4');
ff(['-f','lavfi','-i','color=red:s=360x360:r=30:d=1.5','-c:v','libx264',rawPath]);
function createPreview(assignedTo) {
  const profile = saveProfileName(assignedTo, 'QA', true);
  const assets = userAssetsDir(assignedTo, profile);
  fs.mkdirSync(assets, { recursive: true });
  ff(['-f','lavfi','-i','color=blue:s=360x640','-frames:v','1',path.join(assets, 'bg.png')]);
  return processRawVideo({ assignedTo, sourceId: 'local', externalId: assignedTo, rawPath, caption: 'Проверка капсулы',
    templateId: 'triple_circle', offerMode: 'none', blurPreset: 'none' });
}

function checkPreview(item, enabled) {
  const opts = JSON.parse(item.render_options);
  assert.equal(opts.tmmPreview, enabled);
  assert.equal(fs.existsSync(tmmBasePath(item.rendered_path)), enabled);
  const { x, y, w, h } = tmmLayout(item.template_id, opts);
  const pixels = ff(['-i',item.rendered_path,'-an','-vf',`crop=${w}:${h}:${x}:${y},format=gray`,
    '-frames:v','2','-f','rawvideo','-']);
  assert.equal(pixels.length, 2*w*h);
  assert.equal(pixels.subarray(0,w*h).some(v => v > 180), false);
  assert.equal(pixels.subarray(w*h).filter(v => v > 180).length > 2000, enabled);
}

test('Only admin and ALD Manager have a CTA before approval, including rerenders', async () => {
  const admin = await createPreview('801');
  checkPreview(admin, true);
  const updated = await rerenderItem(admin.id, 'triple_square', 'none', 'trim0');
  checkPreview(updated, true);
  assert.ok(!fs.existsSync(tmmBasePath(admin.rendered_path)));
  setTmmEnabled('801', false);
  const disabled = await rerenderItem(admin.id, null, 'none', 'trim0');
  checkPreview(disabled, false);
  assert.ok(!fs.existsSync(tmmBasePath(updated.rendered_path)));

  const owner = await createPreview(manager);
  checkPreview(owner, true);
  const opts = JSON.parse(owner.render_options);
  const approved = await approveAndStageForPublish({ ...owner, render_options: JSON.stringify({ ...opts, tmm: false }) });
  assert.ok(fs.readFileSync(approved.approved_path).equals(fs.readFileSync(owner.rendered_path)));
  assert.ok(!fs.existsSync(tmmBasePath(owner.rendered_path)));

  const other = await createPreview('802');
  assert.equal(JSON.parse(other.render_options).tmm, true);
  checkPreview(other, false);
  const { bot, sendItemForModeration, waitForTmm } = createTelegramBot();
  bot.botInfo = { id: 100, is_bot: true, first_name: 'Test', username: 'offline_bot' };
  const events = [];
  bot.api.config.use(async (_, method, payload) => {
    events.push({method,...payload});
    return {ok:true, result:{message_id:5}};
  });
  setSetting('allowed_users', JSON.stringify({'802':'Guest'}));
  await sendItemForModeration('802', other, {skipAdminNotify:true});
  assert.equal(events.at(-1).method,'sendVideo');
  assert.doesNotMatch(events.at(-1).caption,/ferarristradale|Первый комментарий/i);

  // A pre-update package with no recorded funnel flag must never reach the cached delivery paths.
  const legacy = updateItem(other.id, {status:'approved', approved_path:path.join(dir,'old','classic.mp4')});
  assert.deepEqual(approvedVersions(legacy), []);
  const chat = {id:802,type:'private',first_name:'Guest'};
  let seq=0;
  const tap=data=>bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),data,chat_instance:'qa',
    from:{...chat,is_bot:false},message:{message_id:5,date:1,chat,from:bot.botInfo}}});
  events.length=0;
  for (const action of ['mod:automov:', 'mod:versions:', 'mod:open:', 'mod:download:', 'ap:pub:']) {
    await tap(action + other.id + ':1');
    assert.equal(events.at(-1).reply_markup.inline_keyboard[0][0].callback_data,'mod:cleanpack:'+other.id);
  }
  assert.ok(events.every(e=>['answerCallbackQuery','sendMessage'].includes(e.method)));
  await tap('mod:cleanpack:'+other.id);
  await waitForTmm(other.id);
  const clean = getItemById(other.id);
  const versions = approvedVersions(clean);
  assert.equal(versions.length,3);
  assert.equal(JSON.parse(clean.render_options).tmmFunnel,false);
  const manifest = fs.readFileSync(path.join(dir,'video_'+String(other.id).padStart(5,'0')+'_triple_circle.json'),'utf8');
  assert.doesNotMatch(manifest,/ferarristradale|suggestedFirstComment|"contact"/i);
  for (const file of versions) {
    const frames = ff(['-i',file.path,'-an','-vf','crop=1080:660:0:1260,scale=270:165,format=gray','-f','rawvideo','-']);
    assert.ok(frames.length>270*165);
    assert.ok(!frames.some(v=>v>100),'Guest video contains overlay on plain blue background');
  }
});
