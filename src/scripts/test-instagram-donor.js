import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PATHS, CONFIG } from '../config.js';

// No real bot, credentials, data or network are used.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-donor-test-'));
Object.assign(PATHS, { dbFile: ':memory:', sourcesFile: path.join(dir, 'empty.json'), approved: dir });
Object.assign(CONFIG, { adminChatId: '501', telegramBotToken: '501:offline', monidApiKey: 'offline' });
const { default: db, upsertSource, createItem, hasSeenItem, getItemById, getSourceById } = await import('../db.js');
const { recordDonorDecision: decide, getDonor, pickForDonor: pick } = await import('../bot/instagramDonor.js');
const { claimViralVideosForUser: claim } = await import('../sources/collector.js');
after(() => {
  db.close();
  for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
  fs.rmdirSync(dir);
});
for (const id of ['one', 'two', 'three']) upsertSource({ id, type: 'instagram', target: '@' + id });
upsertSource({ id: 'yt', type: 'youtube', target: '@yt' });
const options = chatId => ({ chatId, onlyTypes: ['instagram'], count: 1, categoryFilter: 'memes' });
const card = (assigned_to, source_id = 'one') => ({ assigned_to, source_id, template_id: 'triple_circle', render_options: '{"offerMode":"custom_midroll"}' });
const success = { created: [{}], errors: [], stopped: false };
const empty = { created: [], errors: [], stopped: false };

test('approve locks the actual source, preserves template and offer, and resets skips', async () => {
  const a = card('101');
  const first = decide('101', a, 'approve');
  assert.equal(first.options.templateOverride, 'triple_circle');
  assert.equal(first.options.offerMode, 'custom_midroll');
  for (let i = 1; i <= 2; i++) {
    decide('101', a, 'reject');
    assert.equal(getDonor('101').skips, i);
    const calls = [];
    await pick(options('101'), async opt => { calls.push(opt.onlySourceIds); return success; });
    assert.deepEqual(calls, [['one']]);
  }
  decide('101', a, 'approve');
  assert.equal(getDonor('101').skips, 0);
  assert.equal(getDonor('102'), null);
  assert.equal(decide('102', a, 'approve'), null);
  assert.equal(decide('101', card('101','yt'), 'approve'), null);
  assert.equal(getDonor('101').sourceId, 'one');
});

test('third consecutive skip moves to a different channel, and keeps that channel', async () => {
  const uid = '201';
  decide(uid, card(uid), 'approve');
  for (let i = 0; i < 3; i++) decide(uid, card(uid), 'reject');
  assert.equal(getDonor(uid).excluded, 'one');
  await pick(options(uid), async opt => {
    assert.equal(opt.excludedSourceId, 'one');
    assert.equal(opt.onlySourceIds, undefined);
    await opt.onItemReady({ source_id: 'two' });
    return success;
  });
  assert.deepEqual(getDonor(uid), { sourceId: 'two', skips: 0, excluded: null });
  decide(uid, card(uid), 'reject');
  assert.equal(getDonor(uid).skips, 0);
  const reloaded = await import('../bot/instagramDonor.js?restart');
  assert.equal(reloaded.getDonor(uid).sourceId, 'two');
});

test('skip deduplication is per chat and donor, including tracking links and alternative URLs', () => {
  const url = 'https://www.instagram.com/reel/AA_1-x/?igsh=example';
  const item = { sourceId:'one', externalId:'998', url, templateId:'triple_circle', status:'rejected' };
  createItem({ ...item, assignedTo: '301' });
  assert.equal(hasSeenItem('one','998',url,'301'), true);
  assert.equal(hasSeenItem('one','other','https://instagram.com/p/AA_1-x/','301'), true);
  assert.equal(hasSeenItem('two','998',url,'301'), false);
  assert.equal(hasSeenItem('two','998',url,''), false);
  assert.equal(hasSeenItem('two','998','','301'), false);
  assert.equal(hasSeenItem('one','998','','301'), true);
  assert.equal(hasSeenItem('one','998',url,'302'), false);
  createItem({ ...item, assignedTo:'302' });
  assert.equal(hasSeenItem('one','998',url,'302'), true);
  assert.equal(hasSeenItem('one','998',url,'303'), false);
  assert.equal(hasSeenItem('one','other','https://instagram.com/p/AA_1-x2/','301'), false);
});

test('skip exhausted or disabled source, never count errors or cancellation as manual skips', async () => {
  const uid = '401';
  decide(uid, card(uid), 'approve');
  decide(uid, card(uid), 'reject');
  for (const res of [{...empty, stopped:true}, {...empty, errors:['HTTP 429']}]) {
    let calls = 0;
    await pick(options(uid), async () => { calls++; return res; });
    assert.equal(calls, 1);
    assert.equal(getDonor(uid).skips, 1);
  }
  const attempted = [];
  await pick(options(uid), async o => {
    attempted.push([o.onlySourceIds, o.excludedSourceId]);
    return empty;
  });
  assert.deepEqual(attempted, [[['one'],undefined],[undefined,'one']]);
  decide(uid, card(uid,'two'), 'approve');
  upsertSource({...getSourceById('two'),enabled:false});
  await pick(options(uid), async o => {assert.equal(o.excludedSourceId,'two');return empty;});
  upsertSource({...getSourceById('two'),enabled:true});
  const other = { ...options(uid), onlyTypes:['youtube'] };
  await pick(other, async o => { assert.equal(o,other);return success; });
});

test('automatic QA rejections look deeper on the same donor without resetting page budget', async t => {
  const uid = '406';
  decide(uid,card(uid),'approve');
  decide(uid,card(uid),'reject');
  const { fetchMonidInstagramReels } = await import('../sources/monidScraper.js');
  let pages = 0, batches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const id = String(++pages);
    return Response.json({output:{reels:[{id,url:'https://instagram.com/reel/qa'+id+'/'}],nextCursor:id}});
  });
  const res = await pick(options(uid), async ({ onlySourceIds, donorScan }) => {
    assert.deepEqual(onlySourceIds,['one']);
    const prev = batches++;
    const batch = await fetchMonidInstagramReels('qa_test',1,{
      accept: item => Number(item.externalId) > prev,
      scan:donorScan, maxNewPages:donorScan.remaining ?? 2,
    });
    assert.equal(batch[0].externalId,String(batches));
    assert.equal(donorScan.remaining,2-batches);
    return prev ? success : {...empty,candidatesFound:1};
  });
  assert.equal(res,success);
  assert.equal(pages,2);
  assert.equal(getDonor(uid).skips,1);
});

test('real collector: one donor only, all first 12 skipped, fetch page two, do not download seen links', async t => {
  const uid='410', calls=[];
  decide(uid,card(uid),'approve');
  const reels=Array.from({length:12},(_,i)=>({id:'r'+i,url:'https://instagram.com/reel/test'+i+'/'}));
  for(const reel of reels) createItem({ sourceId:'one',externalId:reel.id,assignedTo:uid,url:reel.url,templateId:'triple_circle',status:'rejected' });
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const {input}=JSON.parse(init.body);
    calls.push([input.handle,input.cursor]);
    return Response.json({ output: input.cursor ? {reels:[],nextCursor:null} : {reels,nextCursor:'go'} });
  });
  const result=await claim({...options(uid),onlySourceIds:['one']});
  assert.equal(result.candidatesFound,0);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(calls,[['one',undefined],['one','go']]);
  calls.length=0;
  await claim({...options(uid),excludedSourceId:'one',shouldStop:()=>false, onProgress:async()=>{} , onlySourceIds:['one']});
  assert.deepEqual(calls,[]);
});

test('real Telegram handlers accept a decision only once, no external messages', async t => {
  // Use a fresh handle so cached clips from the pagination test never reach the downloader.
  upsertSource({ ...getSourceById('one'), target:'@onefresh' });
  const { createTelegramBot } = await import('../bot/telegramBot.js');
  const { bot } = createTelegramBot();
  bot.botInfo={id:900,is_bot:true,first_name:'Test',username:'example_bot'};
  const apiCalls=[];
  bot.api.config.use(async (_,method,payload)=>{
    apiCalls.push(method);
    return {ok:true,result:{message_id:73}};
  });
  t.mock.method(globalThis,'fetch',async()=>Response.json({output:{reels:[],nextCursor:null}}));
  const renderedPath=path.join(dir,'fixture.mp4');
  fs.writeFileSync(renderedPath,'offline');
  const makeItem=externalId=>createItem({ sourceId:'three',assignedTo:'501',externalId,renderedPath,templateId:'triple_circle' });
  let seq=0;
  const tap=async(action,id)=>{
    const chat={id:501,type:'private',first_name:'Test'};
    await bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),chat_instance:'test',from:{...chat,is_bot:false},
      message:{message_id:5,date:1,chat,from:bot.botInfo},data:'mod:'+action+':'+id}});
    await new Promise(resolve=>setImmediate(resolve));
  };
  // Simulate a temporary failure, so rotation must stay on the selected donor.
  globalThis.fetch.mock.mockImplementation(async()=>new Response('limited',{status:429}));
  const first=makeItem('first');
  await tap('approve',first.id);
  assert.equal(getItemById(first.id).status,'approved');
  assert.equal(getDonor('501').sourceId,'three');
  assert.ok(apiCalls.includes('sendMessage'));
  const second=makeItem('next');
  await tap('reject',second.id);
  await tap('reject',second.id);
  assert.equal(getDonor('501').skips,1);
  assert.equal(getItemById(second.id).status,'rejected');
  assert.equal(apiCalls.filter(m=>m==='editMessageCaption').length,2);
  const other = createItem({sourceId:'three', assignedTo:'502', externalId:'other', templateId:'triple_circle'});
  await tap('reject',other.id);
  assert.equal(getItemById(other.id).status,'pending_mod');
  await tap('reject',makeItem('second-skip').id);
  assert.equal(getDonor('501').skips,2);
  const handles=[];
  globalThis.fetch.mock.mockImplementation(async(_,init)=>{
    handles.push(JSON.parse(init.body).input.handle);
    return new Response('limited',{status:429});
  });
  await tap('reject',makeItem('third-skip').id);
  assert.equal(getDonor('501').excluded,'three');
  assert.ok(handles.includes('two'));
  assert.ok(handles.includes('onefresh'));
  assert.ok(!handles.includes('three'));
});
