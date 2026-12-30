import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {CONFIG, PATHS} from '../config.js';
import {probeVideo} from '../video/probe.js';
import {tmmLayout,tmmOverlay,tmmContact,tmmBasePath,renderTmmPreview} from '../video/tmm.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tmm-qa-'));
Object.assign(PATHS,{dbFile:':memory:',data:dir,approved:dir,rendered:dir,sourcesFile:path.join(dir,'no-sources.json')});
for (const name of ['GEMINI_API_KEY','GEMINI_API_KEYS','OPENROUTER_API_KEY','GROQ_API_KEY']) delete process.env[name];
Object.assign(CONFIG,{adminChatId:'801',telegramBotToken:'801:offline',ffmpegPreset:'ultrafast'});
const {default:db,createItem,getItemById,setSetting,saveProfileName,selectProfile,upsertSource}=await import('../db.js');
const {getTmmEnabled}=await import('../userStyles.js');
const {approvedVersions}=await import('../publisher/interface.js');
const {createTelegramBot}=await import('../bot/telegramBot.js');
const {renderVideo}=await import('../video/renderer.js');
after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});

test('CTA geometry leaves both circle layouts clear',()=>{
  for(const template of ['triple_circle','triple_square']){
    for(const top of [true,false]){
      for(const playerokLayout of [true,false]){
        const actualOffer = playerokLayout ? 'standard':'midroll';
        const options={hookPosition:top?'top':'between',actualOffer,playerokLayout};
        const {y,h=144}=tmmLayout(template,options);
        const circleY=playerokLayout?(top?162:524):(top?260:340);
        assert.ok(y+h<=circleY || y>=circleY+920);
        assert.ok(y+h <= (top && !playerokLayout ? 1510 : 1750));
        if (!top) assert.ok(y >= (playerokLayout ? 1598 : 1445), 'CTA overlaps bottom hook');
        for (const variant of [0,1,2]) {
          const ass=tmmOverlay({duration:12,variant,template,options});
          const lines=ass.split('\n').filter(line=>line.startsWith('Dialogue: 3,'));
          assert.equal(lines.length,2);
          assert.ok(lines.every(line=>line.startsWith('Dialogue: 3,0:00:00.03,0:00:12.25,')));
          assert.ok(lines[0].includes('«TMM»') && lines[1].includes(tmmContact()));
          assert.ok(!ass.includes('ТГ'));
        }
      }
    }
  }
});

function checkOpening(file, banner, cta=false) {
  const raw=execFileSync(CONFIG.ffmpegBin,['-v','error','-i',file,'-an','-frames:v','32',
    '-vf','scale=108:192,format=rgb24','-f','rawvideo','-'],{maxBuffer:4*1024*1024});
  const size=108*192*3;
  assert.equal(raw.length,size*32);
  // With a uniform background, even a small hook or stray ring would change frame zero.
  for(let i=3;i<size;i++) assert.ok(Math.abs(raw[i]-raw[i%3])<10,'overlay leaked onto cover');
  for(let n=1;n<32;n++) {
    const center=n*size+(75*108+54)*3;
    assert.ok(raw[center]>raw[center+2]+50,'missing foreground at frame '+n);
    if (cta) {
      const strip=raw.subarray(n*size+154*108*3,n*size+166*108*3);
      assert.ok(strip.filter((v,i)=>i%3===0 && v>100).length>20,'CTA missing at frame '+n);
      // Compare the blue background inside the clear right edge with the same row outside.
      const blue=x=>raw[n*size+(162*108+x)*3+2];
      assert.ok(blue(85)>blue(99)*0.72,'Dark fill obscures the glass CTA at frame '+n);
    }
  }
  if(banner) {
    const strip=raw.subarray(size+118*108*3,size+158*108*3);
    assert.ok(strip.filter((x,i)=>i%3===0 && x>80).length>300,'Playerok missing on second frame');
  }
}

async function fixture() {
  const source=path.join(dir,'red.mp4'), bg=path.join(dir,'bg.png');
  execFileSync(CONFIG.ffmpegBin,['-v','error','-f','lavfi','-i','color=c=red:s=360x360:r=30:d=3',
    '-f','lavfi','-i','sine=frequency=300:duration=3','-c:v','libx264','-preset','ultrafast','-c:a','aac',source]);
  execFileSync(CONFIG.ffmpegBin,['-v','error','-f','lavfi','-i','color=c=blue:s=360x640','-frames:v','1',bg]);
  for(const [templateId,offerMode] of [['triple_square','none'],['triple_circle','playerok_standard']]) {
    const outputPath=path.join(dir,templateId+'.mp4');
    await renderVideo({inputPath:source,outputPath,templateId,offerMode,backgroundOverride:bg,
      ringsEnabled:true,hookPosition:'top',blurPreset:'none',cropRegion:'trim0',caption:'Тест кадра'});
    checkOpening(outputPath,offerMode!=='none');
  }
  return path.join(dir,'triple_circle.mp4');
}

test('Telegram offline: clean cover, approval, album retry and exact version selection',async t=>{
  const uid='801',chat={id:801,type:'private',first_name:'Test'};
  const searches=[];
  let finishSearch;
  const {bot,waitForTmm,sendItemForModeration}=createTelegramBot({
    claimVideos: options => {
      searches.push(options);
      return new Promise(resolve => { finishSearch=resolve; });
    },
  });
  bot.botInfo={id:100,is_bot:true,first_name:'Test',username:'offline_bot'};
  const events=[],forms=[];
  let failUpload=true,cache=true;
  bot.api.config.use(async(_,method,payload)=>{
    events.push({method,...payload});
    if (method==='sendDocument' && payload.caption?.includes('HEVC'))
      return {ok:true,result:{message_id:4,document:{file_id:'mov-'+payload.caption}}};
    if (method==='sendMediaGroup' && failUpload) {
      failUpload=false;
      throw new Error('test delivery failure');
    }
    if (method==='sendVideo' && cache && payload.caption?.startsWith('TMM '))
      return {ok:true,result:{message_id:4,video:{file_id:'saved-'+payload.caption[4]}}};
    return {ok:true,result:{message_id:4}};
  });
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    assert.equal(url,'https://api.upload-post.com/api/upload');
    forms.push(body);
    return Response.json({success:true});
  });
  let seq=0;
  const tap=(data,who=chat)=>bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),data,chat_instance:'qa',
    from:{...who,is_bot:false},message:{message_id:5,date:1,chat:who,from:bot.botInfo}}});
  await tap('style:tmm:off~main');
  assert.equal(getTmmEnabled(uid),false);
  saveProfileName(uid,'Second',true);
  assert.equal(getTmmEnabled(uid),true);
  selectProfile(uid,'');
  await tap('style:tmm:on~main');
  assert.equal(getTmmEnabled(uid),true);
  const input=await fixture();
  const make=path=>createItem({sourceId:'local',assignedTo:uid,externalId:path,renderedPath:path,templateId:'triple_circle',
      renderOptions:{tmm:true,hookPosition:'top',playerokLayout:true,actualOffer:'standard'}});
  upsertSource({id:'ig_test',type:'instagram',target:'@offline'});
  const previewPath=path.join(dir,'preview.mp4');
  const renderOptions={tmm:true,tmmPreview:true,hookPosition:'top',playerokLayout:true,
    actualOffer:'standard',offerMode:'playerok_standard',pickup:{onlyTypes:['instagram'],categoryFilter:'memes'}};
  fs.copyFileSync(input,tmmBasePath(previewPath));
  await renderTmmPreview(previewPath,'triple_circle',renderOptions);
  checkOpening(previewPath,true,true);
  const item=createItem({sourceId:'ig_test',assignedTo:uid,externalId:'reel',renderedPath:previewPath,
    templateId:'triple_circle',renderOptions});
  await sendItemForModeration(uid,item);
  const keys=events.at(-1).reply_markup.inline_keyboard.flat();
  assert.match(events.at(-1).caption,/MULTIPLY ×3/);
  const multiply=keys.find(k=>k.text.includes('Уникализировать')).callback_data;
  assert.equal(multiply,'mod:multiply:'+item.id);
  assert.equal(keys[0].callback_data,'mod:single:'+item.id);
  setSetting('autopost_cfg_'+uid,JSON.stringify({profile:'offline',apiKey:'offline',platforms:['instagram']}));
  const pub='ap:pub:'+item.id;
  await tap(pub);
  assert.equal(forms.length,0);
  await tap('mod:mov:'+item.id+':1:4:save');
  await tap(multiply);
  await tap('mod:approve:'+item.id);
  await tap('mod:reject:'+item.id);
  await waitForTmm(item.id);
  const approved=getItemById(item.id);
  assert.equal(approved.status,'approved');
  assert.equal(fs.existsSync(tmmBasePath(previewPath)),false);
  assert.ok(fs.existsSync(previewPath));
  const docs=events.filter(e=>e.method==='sendDocument');
  assert.equal(docs.length,3);
  assert.ok(docs.every(e=>e.caption.includes('iPhone 15 Pro · Дубай')));
  assert.equal(events.filter(x=>x.method==='sendMediaGroup').length,0);
  const menu=events.at(-1).reply_markup.inline_keyboard;
  const next=menu.flat().find(k=>k.text.includes('Создать следующее видео'));
  assert.equal(next.callback_data,'mod:next:'+item.id);
  assert.equal(searches.length,0);
  await tap(menu[0][0].callback_data);
  await waitForTmm(item.id);
  assert.deepEqual(events.filter(e=>e.method==='sendDocument').slice(-3).map(x=>x.document),docs.map(e=>'mov-'+e.caption));
  assert.equal(searches.length,0);
  selectProfile(uid,'p1');
  await tap(next.callback_data);
  assert.match(events.at(-1).text,/Сначала выбери профиль/);
  selectProfile(uid,'');
  await tap(next.callback_data);
  await tap(next.callback_data);
  assert.match(events.at(-1).text,/Подбор уже идёт/);
  assert.equal(searches.length,1);
  assert.deepEqual(searches[0].onlySourceIds,['ig_test']);
  assert.equal(searches[0].categoryFilter,'memes');
  assert.equal(searches[0].templateOverride,'triple_circle');
  assert.equal(searches[0].offerMode,'playerok_standard');
  assert.equal(searches[0].count,1);
  finishSearch({created:[],errors:[],stopped:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(searches.length,1);
  await tap('mod:versions:'+item.id);
  assert.equal(events.filter(x=>x.method==='sendMediaGroup').length,1);
  assert.equal(events.filter(x=>x.method==='sendVideo' && x.caption?.startsWith('TMM ')).length,3);
  assert.deepEqual(menu[1].map(k=>k.text),['Открыть 1','Открыть 2','Открыть 3']);
  assert.ok(!menu.flat().some(k=>k.callback_data.startsWith('ap:')));
  await tap(pub+':1');
  assert.equal(events.at(-1).method,'sendVideo');
  assert.equal(forms.length,0);
  await tap('mod:versions:'+item.id);
  const albums=events.filter(x=>x.method==='sendMediaGroup');
  assert.equal(albums.length,2);
  assert.equal(albums[1].media.length,3);
  assert.deepEqual(albums[1].media.map(v=>v.media),['saved-1','saved-2','saved-3']);
  failUpload=true;
  const beforeRetry=events.length;
  await tap('mod:versions:'+item.id);
  assert.deepEqual(events.slice(beforeRetry).filter(e=>e.method==='sendVideo').map(e=>e.video),['saved-1','saved-2','saved-3']);
  await tap('mod:mov:'+item.id);
  assert.match(events.at(-1).text,/Дубай/);
  await tap('mod:mov:'+item.id+':1:1');
  assert.match(events.at(-1).text,/Лос-Анджелес/);
  await tap('mod:mov:'+item.id+':1:1:0');
  await waitForTmm(item.id);
  assert.equal(events.at(-1).method,'sendDocument');
  assert.match(events.at(-1).caption,/HEVC/);
  assert.equal(forms.length,0);
  const versions=approvedVersions(approved);
  const metadata=JSON.parse(fs.readFileSync(path.join(dir,'video_00001_triple_circle.json'),'utf8'));
  assert.equal(metadata.tmm.versions.length,3);
  for(const [i,v] of versions.entries()){
    const data=await probeVideo(v.path);
    if (v.id==='teaser') {
      const count=file=>Number(execFileSync(CONFIG.ffprobeBin,['-v','error','-select_streams','v:0',
        '-show_entries','stream=nb_frames','-of','csv=p=0',file],{encoding:'utf8'}).trim());
      const frames=count(input);
      assert.equal(count(v.path),frames);
    }
    checkOpening(v.path,true,true);
    assert.equal(data.hasAudio,true);
    assert.equal(data.width,1080);
    assert.equal(data.height,1920);
    assert.ok(Math.abs(data.duration-3)<0.22);
    assert.equal(metadata.tmm.versions[i].file,path.relative(dir,v.path).replaceAll('\\','/'));
    await tap(menu[1][i].callback_data);
    const preview=events.at(-1);
    assert.equal(preview.method,'sendVideo');
    assert.ok(preview.caption.includes(v.label));
    assert.equal(forms.length,i);
    const [download,publish]=preview.reply_markup.inline_keyboard[0];
    await tap(download.callback_data);
    assert.equal(events.at(-1).method,'sendDocument');
    await tap(publish.callback_data);
    assert.equal(forms.length,i);
    await tap(events.at(-1).reply_markup.inline_keyboard[0][0].callback_data);
    assert.equal(forms[i].get('video').name,v.id+'.mp4');
    assert.doesNotMatch(forms[i].get('instagram_title'),/[а-яё]/iu);
  }
  await tap(pub+':4');
  assert.equal(forms.length,3);
  cache=false;
  fs.unlinkSync(versions[1].path);
  await tap('mod:versions:'+item.id);
  assert.equal(events.at(-1).media[1].media,'saved-2');
  db.exec("DELETE FROM settings WHERE key LIKE 'tmm_video_%'");
  const partial=events.length;
  await tap('mod:versions:'+item.id);
  assert.equal(events.slice(partial).filter(e=>e.method==='sendVideo').length,2);
  assert.match(events.at(-1).text,/2\/3.*Версия 2/s);
  const other=path.join(dir,'other.mp4');
  fs.copyFileSync(input,other);
  const simple=make(other);
  await tap('mod:single:'+simple.id);
  assert.equal(getItemById(simple.id).status,'approved');
  assert.equal(approvedVersions(getItemById(simple.id)).length,0);
  const guest={...chat,id:802};
  setSetting('allowed_users',JSON.stringify({'802':'Guest'}));
  const free=createItem({sourceId:'local',assignedTo:'802',externalId:'free',renderedPath:input,templateId:'triple_circle'});
  await sendItemForModeration('802',free,{skipAdminNotify:true});
  const guestKeys=events.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(!guestKeys.some(k=>k.callback_data.startsWith('mod:multiply')));
  await tap('mod:multiply:'+free.id,guest);
  assert.equal(getItemById(free.id).status,'pending_mod');
  await tap(guestKeys.find(k=>k.text.includes('PRO')).callback_data,guest);
  assert.match(events.at(-1).text,/30 дней/);
  await tap(guestKeys[0].callback_data,guest);
  assert.equal(getItemById(free.id).status,'approved');
  const bad=make(path.join(dir,'missing.mp4'));
  await tap('mod:approve:'+bad.id);
  await waitForTmm(bad.id);
  assert.equal(getItemById(bad.id).status,'pending_mod');
});
