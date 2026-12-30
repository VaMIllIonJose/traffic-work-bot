import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CONFIG, PATHS } from '../config.js';
import { instagramCaption, instagramPreview, safeInstagramCaption, TMM_COMMENT } from '../publisher/instagramCopy.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmm-copy-'));
Object.assign(PATHS, { dbFile: ':memory:', approved: dir, sourcesFile: path.join(dir,'unused.json') });
Object.assign(CONFIG, { adminChatId: '801', telegramBotToken: '801:offline' });
const { default: db, setSetting, createItem } = await import('../db.js');
const { getUserAutopostConfig, publishVideoViaUploadPost } = await import('../publisher/uploadPost.js');
const { approveAndStageForPublish } = await import('../publisher/interface.js');
const { createTelegramBot } = await import('../bot/telegramBot.js');
const videoPath = path.join(dir,'offline.mp4');
fs.writeFileSync(videoPath,'offline only');
const item = createItem({sourceId:'ig_shock',externalId:'test',templateId:'triple_circle',assignedTo:'801',
  renderedPath:videoPath,caption:'Русская подпись исходника #видео'});
after(()=> {db.close(); fs.rmSync(dir,{recursive:true,force:true});});

test('All Instagram previews are Japanese with TMM in a separate copy block',()=>{
  for (const [source_id,template_id] of [['ig_shock','triple_square'],['tt_sketch','triple_circle'],
    ['ig_meme','triple_circle'],['local','movie_banner_full']]) {
    for(let id=1; id<=24; id++){
      const row={...item,id,source_id,template_id};
      const jp=instagramCaption(row);
      assert.match(jp,/[ぁ-んァ-ヶ]/u);
      assert.doesNotMatch(jp,/[a-zа-яё#]/iu);
      assert.equal(safeInstagramCaption(jp),jp);
      assert.deepEqual([...instagramPreview(row).matchAll(/<code>(.*?)<\/code>/g)].map(m=>m[1]),[jp,TMM_COMMENT]);
    }
  }
  assert.match(TMM_COMMENT,/директ.*TMM/u);
  for(const unsafe of ['','видео','今日だけ #юмор','今日だけ TMM']) assert.equal(safeInstagramCaption(unsafe),instagramCaption());
});

test('Approval keeps Russian source metadata separate and copies MP4 unchanged',async()=>{
  const ready=await approveAndStageForPublish(item);
  assert.deepEqual(fs.readFileSync(ready.approved_path),fs.readFileSync(videoPath));
  const manifest=JSON.parse(fs.readFileSync(ready.approved_path.replace(/\.mp4$/,'.json'),'utf8'));
  assert.equal(manifest.platforms.instagram.caption,instagramCaption(item));
  assert.equal(manifest.platforms.instagram.suggestedFirstComment,TMM_COMMENT);
  assert.equal(manifest.platforms.tiktok.caption,item.caption);
  assert.equal(manifest.caption,item.caption);
});

test('Telegram handles old RU choice, posting, Instagram-only comment opt-in and mixed targets offline',async t=>{
  const uid='801';
  setSetting('autopost_cfg_'+uid,JSON.stringify({profile:'offline',apiKey:'test',igCaptionMode:'ru',
    platforms:['instagram','youtube','tiktok']}));
  const {bot}=createTelegramBot();
  bot.botInfo={id:900,is_bot:true,first_name:'Test',username:'example_bot'};
  const messages=[],forms=[];
  bot.api.config.use(async(_,method,payload)=>{
    messages.push({method,...payload});return {ok:true,result:{message_id:77}};
  });
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    assert.equal(url,'https://api.upload-post.com/api/upload');
    forms.push(body);
    return new Response('{"success":true}',{status:200});
  });
  let seq=0;
  const chat={id:801,type:'private',first_name:'Tester'};
  const tap=data=>bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),data,chat_instance:'test',
    from:{...chat,is_bot:false},message:{message_id:seq,date:1,chat,from:bot.botInfo}}});
  await tap('ap:igcap');
  assert.match(messages.at(-1).text,/только на японском/);
  assert.equal(getUserAutopostConfig(uid).igTmmComment,false);
  async function confirmPublish() {
    const before=forms.length;
    await tap('ap:pub:'+item.id);
    assert.equal(forms.length,before);
    const cb=messages.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
    await tap(cb);
    await tap(cb);
    assert.equal(forms.length,before+1);
  }
  await tap('ap:pub:'+item.id);
  const buttons=messages.at(-1).reply_markup.inline_keyboard;
  await tap(buttons[1][0].callback_data);
  await tap(buttons[0][0].callback_data);
  assert.equal(forms.length,0);
  await confirmPublish();
  assert.equal(forms.length,1);
  assert.equal(forms[0].get('instagram_title'),instagramCaption(item));
  assert.equal(forms[0].get('title'),instagramCaption(item));
  assert.match(forms[0].get('tiktok_title'),/реки/);
  assert.match(forms[0].get('youtube_title'),/#shorts/);
  assert.equal(forms[0].has('instagram_first_comment'),false);
  assert.equal(await forms[0].get('video').text(),'offline only');
  await tap('ap:tmm:on');
  await tap('ap:tmm:on');
  assert.equal(getUserAutopostConfig(uid).igTmmComment,true);
  assert.equal(getUserAutopostConfig('802').igTmmComment,false);
  assert.ok(instagramPreview(item,'8349464872').includes(TMM_COMMENT));
  assert.ok(!instagramPreview(item,'802').includes(TMM_COMMENT));
  assert.ok(!instagramPreview({}).includes(TMM_COMMENT));
  await confirmPublish();
  assert.equal(forms[1].get('instagram_first_comment'),TMM_COMMENT);
  assert.equal(forms[1].has('first_comment'),false);
  assert.equal(forms[1].has('tiktok_first_comment'),false);
  await publishVideoViaUploadPost({chatId:uid,videoPath,platforms:['tiktok'],title:'Тикток'});
  assert.equal(forms[2].get('title'),'Тикток');
  assert.equal(forms[2].has('instagram_first_comment'),false);
  assert.equal(forms[2].has('instagram_title'),false);
  await tap('ap:tmm:off');
  await publishVideoViaUploadPost({chatId:uid,videoPath,platforms:['Instagram'],instagramTitle:'Русский',title:'Тест'});
  assert.equal(forms[3].get('instagram_title'),instagramCaption());
  assert.equal(forms[3].get('title'),instagramCaption());
  assert.equal(forms[3].has('instagram_first_comment'),false);
  setSetting('allowed_users',JSON.stringify({'802':'Guest'}));
  setSetting('autopost_cfg_802',JSON.stringify({profile:'guest',apiKey:'offline',platforms:['instagram'],igTmmComment:true}));
  chat.id=802;
  await tap('ap:tmm:on');
  const menu=messages.at(-1);
  assert.equal(menu.method,'editMessageText');
  assert.doesNotMatch(JSON.stringify(menu),/комментари|ap:tmm|Пришли этот рилс/i);
  assert.equal(getUserAutopostConfig('802').igTmmComment,false);
  await publishVideoViaUploadPost({chatId:'802',videoPath,platforms:['instagram']});
  assert.equal(forms[4].has('instagram_first_comment'),false);
  const guest=createItem({sourceId:'local',externalId:'guest',assignedTo:'802',templateId:'triple_circle',renderedPath:videoPath});
  const approved=await approveAndStageForPublish(guest);
  const json=JSON.parse(fs.readFileSync(approved.approved_path.replace(/\.mp4$/,'.json'),'utf8'));
  assert.ok(!('suggestedFirstComment' in json.platforms.instagram));
});
