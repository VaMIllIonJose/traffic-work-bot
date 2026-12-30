import fs from 'node:fs';
import path from 'node:path';
import { Bot, InlineKeyboard, InputFile, Keyboard } from 'grammy';
import { CONFIG, PATHS } from '../config.js';
import {
  getSources,
  presetDonors,
  getSourceById,
  getActiveProfileId, selectProfile, saveProfileName, profileName, styleKey, hasSeenItem,
  upsertSource,
  toggleSource,
  deleteSource,
  createItem,
  getItemById,
  updateItem,
  getPendingItems,
  getStats,
  getSetting,
  setSetting,
  getAllowedUsers,
  addAllowedUser,
  removeAllowedUser,
  getUserVideoQuota,
  consumeUserVideoQuota,
  addUserVideoQuota,
  listChannelsWithTodayProgress,
  createChannel,
  updateChannel,
  deleteChannel,
  logPublish,
  undoLastPublishToday,
  getLocalDayKey,
} from '../db.js';
import {
  BUILTIN_BACKGROUNDS,
  clearUserStyle,
  getUserBackgroundBlur,
  getUserStyleSummary,
  setHookPosition,
  setRingsEnabled,
  setTmmEnabled, isTmmAllowedChat,
  getUserTemplate,
  saveUserAsset,
  setUserBackgroundBlur,
  setUserBackgroundPreset,
  setUserTemplate,
} from '../userStyles.js';
import { listTemplates, loadTemplatesConfig } from '../video/templates.js';
import { PRESET_BLUR_ZONES } from '../video/watermarkDetector.js';
import {
  claimViralVideosForUser,
  formatCompactViews,
  ingestDirectUrl,
  processRawVideo,
  rerenderItem,
  runSerializedRender,
  searchAndIngestTikTok,
  searchAndIngestYoutubeShorts,
} from '../sources/collector.js';
import { approveAndStageForPublish, approvedVersions, restrictedTmmMedia, usesTmm } from '../publisher/interface.js';
import { PINNED_PLAYEROK_STANDARD } from '../offers/bannerLayout.js';
import { discardTmmBase, tmmContact } from '../video/tmm.js';
import { devices, places, exportMovWithReport } from '../video/movExport.js';

import { canUseFirstComment, isTmmOwnerAccount, instagramCaption, instagramPreview, TMM_COMMENT } from '../publisher/instagramCopy.js';
import { pickForDonor, recordDonorDecision, pausedDonors } from './instagramDonor.js';
import { showProfiles, showProfileStart, showReplays, positionLabel } from './profileMenu.js';
import {
  analyzeMovieLayout,
  generateMovieStoryCopy,
  getMovieBrandConfig,
  listAvailableMovieBanners,
  parseSubscribersInput,
  renderMovieWithBanner,
  updateMovieBrandConfig,
} from '../video/movieRenderer.js';
import { downloadWithYtdlp } from '../sources/ytdlpScraper.js';
import { getAiRouterStatusText, setAiQuotaAlertHandler } from '../ai/aiRouter.js';
import {
  getUserAutopostConfig,
  isUserAutopostReady,
  publishVideoViaUploadPost,
  updateUserAutopostConfig,
} from '../publisher/uploadPost.js';

const MENU_BTNS = {
  IG_TT: '📲 Instagram / TikTok',
  YOUTUBE: '▶️ YouTube',
  ADD_MOVIE: '🎬 Добавить фильм',
  STYLE: '🎨 Стиль',
  PROFILES: '👤 Профили',
  AUTOPOST: '🤖 Автопостинг',
  PLAN: '📅 План',
  QUEUE: '📋 Очередь',
  STOP: '⏹ Стоп',
  REQ_ACCESS: '🔐 Запросить доступ',
};

function buildMainMenuKeyboard() {
  return new Keyboard()
    .text(MENU_BTNS.IG_TT)
    .text(MENU_BTNS.YOUTUBE)
    .row()
    .text(MENU_BTNS.PROFILES)
    .text(MENU_BTNS.STYLE)
    .row()
    .text(MENU_BTNS.ADD_MOVIE)
    .text(MENU_BTNS.AUTOPOST)
    .row()
    .text(MENU_BTNS.PLAN)
    .text(MENU_BTNS.QUEUE)
    .text(MENU_BTNS.STOP)
    .resized()
    .persistent();
}

function buildRequestAccessKeyboard() {
  return new Keyboard().text(MENU_BTNS.REQ_ACCESS).resized().persistent();
}

function buildSourcePickerKeyboard(prefix, isAdmin = false) {
  const kb = new InlineKeyboard();
  if (isAdmin) {
    kb.text('📁 Моя папка (30 видео)', `${prefix}:local`).row();
  }
  return kb
    .text('⚡ Шок / Экшен', `${prefix}:shock_all`)
    .text('😂 Мемы', `${prefix}:memes_all`)
    .row()
    .text('🎭 Скетчи', `${prefix}:sketches_all`)
    .text('▶️ YouTube', `${prefix}:yt`)
    .row()
    .text('🎵 TikTok', `${prefix}:tt`)
    .text('📸 Instagram', `${prefix}:ig`)
    .row()
    .text('📱 Telegram', `${prefix}:tg`);
}

function buildIgTtModeKeyboard(isAdmin = false) {
  const kb = new InlineKeyboard()
    .text('📸 Reels с моим пресетом', 'pr:reels').row()
    .text('🎞 Из одобренных в других профилях', 'pr:library').row()
    .text('🎨 Настроить пресет', 'style:home').row()
    .text('⚡ Шок / Экшен', 'wiz:go:shock_all:triple_circle:playerok_auto')
    .row()
    .text('😂 Мемы', 'wiz:igtt:cat:memes')
    .row()
    .text('🎭 Скетчи', 'wiz:igtt:cat:sketches');
  if (isAdmin) {
    kb.row().text('📁 Моя папка (30 видео)', 'wiz:igtt:src:local');
  }
  return kb;
}

function resolveSourceFilter(srcKey) {
  switch (srcKey) {
    case 'local':
      return { onlyTypes: ['local_folder'], categoryFilter: 'personal', label: '📁 Моя папка (local_pool)' };
    case 'shock_all':
      return { onlyTypes: null, categoryFilter: 'shock', label: '⚡ Шок / Экшен (4–24с)' };
    case 'memes_ig':
      return { onlyTypes: ['instagram'], categoryFilter: 'memes', label: '😂 Мемы (Instagram доноры)' };
    case 'memes_tt':
      return { onlyTypes: ['tiktok', 'tiktok_search'], categoryFilter: 'memes', label: '😂 Мемы (TikTok)' };
    case 'memes_tg':
      return { onlyTypes: ['telegram'], categoryFilter: 'memes', label: '😂 Мемы (Telegram паблики)' };
    case 'memes_yt':
      return { onlyTypes: ['youtube', 'youtube_search'], categoryFilter: 'memes', label: '😂 Мемы (YouTube Shorts)' };
    case 'memes_all':
      return { onlyTypes: null, categoryFilter: 'memes', label: '😂 Мемы (Топ везде)' };
    case 'sketches_tt':
      return { onlyTypes: ['tiktok', 'tiktok_search'], categoryFilter: 'sketches', label: '🎭 Скетчи (TikTok жиза)' };
    case 'sketches_all':
      return { onlyTypes: null, categoryFilter: 'sketches', label: '🎭 Скетчи (жиза 13–45с)' };
    case 'tt':
      return { onlyTypes: ['tiktok', 'tiktok_search'], categoryFilter: null, label: 'TikTok' };
    case 'ig':
      return { onlyTypes: ['instagram'], categoryFilter: null, label: 'Instagram Reels' };
    case 'yt':
      return { onlyTypes: ['youtube', 'youtube_search'], categoryFilter: null, label: 'YouTube Shorts' };
    case 'tg':
      return { onlyTypes: ['telegram'], categoryFilter: null, label: 'Telegram' };
    default:
      return { onlyTypes: null, categoryFilter: null, label: 'все RU-источники' };
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

import { probeVideo } from '../video/probe.js';
function outdatedStandard(item) {
  const opts = JSON.parse(item?.render_options || '{}');
  return !!item?.banner_used && (opts.offerMode === 'playerok_standard' ||
    (opts.offerMode === 'playerok_auto' && opts.actualOffer === 'standard')) &&
    item.banner_used !== PINNED_PLAYEROK_STANDARD;
}

function buildModerationKeyboard(itemId) {
  const item = getItemById(itemId);
  if (approvedVersions(item).length) return tmmKeyboard(itemId);
  const kb = new InlineKeyboard();
  const triple = usesTmm(item) && isTmmAllowedChat(item.assigned_to);
  if (outdatedStandard(item)) kb.text('🔄 Обновить Playerok', 'mod:offer:' + itemId + ':playerok_standard').row();
  kb.text('✅ Одобрить ролик', 'mod:single:' + itemId)
    .text('🗑 Пропустить', 'mod:reject:' + itemId).row();
  if (triple) kb.text('💎 Уникализировать ×3 · MOV', 'mod:multiply:' + itemId).row()
    .text('⚙️ Профиль MULTIPLY', 'mod:mov:'+itemId).row();
  if (!isTmmAllowedChat(item.assigned_to) && !item.template_id.startsWith('yt_reaction'))
    kb.text('🔐 Получить 3 уникальные версии · PRO', 'tmm:plan').row();
  kb.text('⬜ Квадрат', `mod:rerender:${itemId}:triple_square`)
    .text('⚪ Круг', `mod:rerender:${itemId}:triple_circle`)
    .text('🤣 Реакция YT', `mod:ytwiz:${itemId}`);
  const options = JSON.parse(item?.render_options || '{}');
  if (!['none', 'youtube_banner'].includes(options.offerMode)) {
    kb.row()
      .text('⏸ Мидролл', `mod:offer:${itemId}:playerok_midroll`)
      .text('🏷 Баннер на всё видео', `mod:offer:${itemId}:playerok_standard`);
  }
  kb.row().text('🛠 Исправить', `mod:fix:${itemId}`);
  if (!triple) kb.row().text('📤 Настроить публикацию', 'ap:pub:' + itemId);
  return kb;
}

function tmmKeyboard(id) {
  const kb = new InlineKeyboard().text('📥 Повторить 3 MOV', 'mod:automov:' + id).row();
  for (const n of [1,2,3]) kb.text('Открыть '+n, 'mod:open:'+id+':'+n);
  return kb.row().text('📥 Альбом MP4','mod:versions:'+id)
    .row().text('⚙️ Профиль MULTIPLY', 'mod:mov:'+id)
    .row().text('🎬 Создать следующее видео', 'mod:next:'+id);
}

function movPreset(item) {
  const key=styleKey(item.assigned_to,item.profile_id||'');
  const d=Number(getSetting('mov_device_'+key,'1'));
  const g=Number(getSetting('mov_geo_'+key,String(item.assigned_to)==='7811283320' && !item.profile_id?'4':'0'));
  return {key,d:devices[d]?d:1,g:places[g]?g:0};
}

function movMenu(id,d,g,approved) {
  const kb=new InlineKeyboard();
  const cb=(i,j)=>['mod','mov',id,i,j].join(':');
  devices.forEach(({name},i)=>kb.text((i===d?'✓ ':'')+name,cb(i,g)).row());
  places.forEach(([city],i)=>{
    kb.text((i===g?'✓ ':'')+city,cb(d,i));
    if(i%2) kb.row();
  });
  kb.text('✅ Сохранить для профиля',cb(d,g)+':save').row();
  if (approved) for (const [n,title] of ['Версия 1','Версия 2','Версия 3','Все три файла'].entries())
    kb.text('📥 '+title,cb(d,g)+':'+n).row();
  return {text:'🎬 MOV · HEVC · #'+id+'\nПрофиль экспорта — '+devices[d].name+
    ' · до '+devices[d].max/1000+' Мбит/с\nГео — '+places[g][0]+
    '\nMULTIPLY ×3 автоматически выдаёт три MOV с профилем устройства и датой.'+
    (g?' Координаты города будут видны получателю.':'')+
    '\n\nСохранение действует на следующие ролики этого профиля. MP4 остаются доступны.',reply_markup:kb};
}

async function deliverMov(ctx,item,files,d,g) {
  const failed=[];
  for (const file of files) {
    const key='mov_file_'+ctx.me.id+'_'+item.id+'_'+path.basename(path.dirname(file.path))+'_'+file.id+'_'+d+'_'+g;
    const caption='#'+item.id+' · '+file.label+' · HEVC · '+devices[d].name+' · '+places[g][0];
    let dir;
    try {
      const cached=getSetting(key,'');
      if (cached) {
        try { await ctx.replyWithDocument(cached,{caption}); continue; }
        catch(err) {
          if(err.error_code!==400) throw err;
          setSetting(key,'');
        }
      }
      dir=await fs.promises.mkdtemp(path.join(path.dirname(file.path),'.mov-'));
      const {outputPath}=await runSerializedRender(()=>exportMovWithReport(file,dir,d,g));
      const msg=await ctx.replyWithDocument(new InputFile(outputPath),{caption});
      if(msg.document?.file_id) setSetting(key,msg.document.file_id);
    } catch(err) {
      console.error('[MOV]',item.id,file.id,err.message.slice(-200));
      failed.push(file.label);
    } finally {
      if(dir) await fs.promises.rm(dir,{recursive:true,force:true}).catch(()=>{});
    }
  }
  if (failed.length) await ctx.reply('Не доставлены MOV — '+failed.join(', ')+'. Нажми «Повторить 3 MOV» или выбери MP4.',{reply_markup:tmmKeyboard(item.id)});
  return !failed.length;
}

function tmmSources(ctx,item) {
  return approvedVersions(item).map((file,i)=>{
    const key='tmm_video_'+ctx.me.id+'_'+item.id+'_'+path.basename(path.dirname(file.path))+'_'+file.id;
    const cached=getSetting(key,'');
    const local=fs.statSync(file.path,{throwIfNoEntry:false})?.size>0;
    return {...file,key,cached,local,caption:'TMM '+(i+1)+'/3 · '+file.label+' · #'+item.id};
  });
}

function rememberTmm(file,msg) {
  if (msg?.video?.file_id) {
    try { setSetting(file.key,msg.video.file_id); }
    catch { console.warn('[TMM] Не удалось сохранить file_id',file.id); }
  }
}

async function sendOneTmm(ctx,file,keyboard) {
  const send=media=>ctx.replyWithVideo(media,{supports_streaming:true,caption:file.caption,reply_markup:keyboard});
  let msg;
  if (file.cached) {
    try { msg=await send(file.cached); }
    catch(err) {
      if (err.error_code!==400 || !file.local) throw err;
      setSetting(file.key,'');
    }
  }
  if (!msg) msg=await send(new InputFile(file.path));
  rememberTmm(file,msg);
}

async function sendTmmVideos(ctx, item) {
  const files=tmmSources(ctx,item);
  const missing=files.filter(f=>!f.local && !f.cached);
  const keyboard={reply_markup:tmmKeyboard(item.id)};
  if (!missing.length) {
    try {
      const messages=await ctx.api.sendMediaGroup(ctx.chat.id, files.map(f=>({
        type:'video',media:f.cached || new InputFile(f.path),supports_streaming:true,
        width:1080,height:1920,caption:f.caption,
      })));
      files.forEach((f,i)=>rememberTmm(f,messages[i]));
      return true;
    } catch(err) {
      console.warn('[TMM] album',item.id,err.error_code,err.description || err.name,files.map(f=>f.id));
      if (err.parameters?.retry_after) {
        await ctx.reply('Telegram ограничил отправку. Повтори через '+err.parameters.retry_after+' с.',keyboard);
        return false;
      }
    }
  }
  const failed=[];
  for (const file of files) {
    if (missing.includes(file)) continue;
    try { await sendOneTmm(ctx,file); }
    catch(err) {
      console.warn('[TMM] individual',item.id,file.id,err.error_code,err.description || err.name);
      failed.push(file);
    }
  }
  if (!missing.length && !failed.length) return true;
  const labels=list=>list.map(f=>f.label).join(', ');
  const report=['Ролик #'+item.id+' · доставлено '+(files.length-missing.length-failed.length)+'/3'];
  if (missing.length) report.push('Нет сохранённой копии — '+labels(missing)+'.');
  if (failed.length) report.push('Ошибка отправки — '+labels(failed)+'. Попробуй скачать MP4 отдельно.');
  await ctx.reply(report.join('\n'),keyboard);
  return false;
}

function buildMovieModerationKeyboard(itemId, chatId = '') {
  const brand = getMovieBrandConfig(chatId);
  const progLabel = brand.progressEnabled
    ? `📊 Прогресс-бар (${brand.subsCurrent}/${brand.subsGoal})`
    : '📊 Прогресс-бар: ВЫКЛ';
  const covLabel = brand.coverEnabled ? '🖼 Обложка: ВКЛ' : '🖼 Обложка: ВЫКЛ';
  return new InlineKeyboard()
    .text('⬆️ Баннер наверх', `movie:pos:${itemId}:top`)
    .text('⬇️ Спустить баннер вниз', `movie:pos:${itemId}:bottom`)
    .row()
    .text(progLabel, `movie:progress:item:${itemId}`)
    .text(covLabel, `movie:cover:item:${itemId}`)
    .row()
    .text('🔄 Другой баннер', `movie:nextbnr:${itemId}`)
    .text('✅ Одобрить', `mod:approve:${itemId}`)
    .text('⚪ В кружок', `mod:rerender:${itemId}:triple_circle`);
}

function buildCropPickerKeyboard(itemId) {
  return new InlineKeyboard()
    .text('🤖 Авто (отрезка реакций)', `mod:crop:${itemId}:auto`)
    .row()
    .text('⬆️ Только верх', `mod:crop:${itemId}:top`)
    .text('🎯 Центр', `mod:crop:${itemId}:center`)
    .text('⬇️ Только низ', `mod:crop:${itemId}:bottom`)
    .row()
    .text('⬅️ Назад', `mod:back:${itemId}`);
}

function buildBlurPickerKeyboard(itemId) {
  return new InlineKeyboard()
    .text('🤖 Авто @ники', `mod:blur:${itemId}:auto`)
    .text('❌ Без блюра', `mod:blur:${itemId}:none`)
    .row()
    .text('↖️ Лев. верх', `mod:blur:${itemId}:top_left`)
    .text('↗️ Прав. верх', `mod:blur:${itemId}:top_right`)
    .row()
    .text('↙️ Лев. низ', `mod:blur:${itemId}:bottom_left`)
    .text('↘️ Прав. низ', `mod:blur:${itemId}:bottom_right`)
    .row()
    .text('⬆️ Верхняя полоса', `mod:blur:${itemId}:top_bar`)
    .text('⬇️ Нижняя полоса', `mod:blur:${itemId}:bottom_bar`)
    .row()
    .text('🎯 Центр кадра', `mod:blur:${itemId}:center_wm`)
    .text('⬅️ Назад', `mod:back:${itemId}`);
}

function buildTemplatePickerKeyboard(itemId, currentTemplateId) {
  const kb = new InlineKeyboard();
  const templates = listTemplates();
  for (const tpl of templates) {
    const mark = tpl.id === currentTemplateId ? '• ' : '';
    kb.text(`${mark}${tpl.id} — ${tpl.name.slice(0, 26)}`, `mod:rerender:${itemId}:${tpl.id}`).row();
  }
  kb.text('⬅️ Назад', `mod:back:${itemId}`);
  return kb;
}

function bindPreset(chatId, keyboard) {
  // Telegram keeps old keyboards clickable even after switching profiles.
  const key = getActiveProfileId(chatId) || 'main';
  for (const button of keyboard.inline_keyboard.flat()) {
    if (button.callback_data) button.callback_data += '~' + key;
  }
  return keyboard;
}

function buildStyleMenuKeyboard(ringsEnabled, tmmEnabled, allowed) {
  return new InlineKeyboard()
    .text(!allowed ? '🔐 Получить 3 уникальных ролика' : tmmEnabled ? '✈️ Отключить 3 версии TMM' : '✈️ Включить 3 версии TMM',
      tmmEnabled ? 'style:tmm:off' : 'style:tmm:on').row()
    .text(ringsEnabled ? '🌀 Выключить кольца' : '🌀 Включить кольца', ringsEnabled ? 'style:rings:off' : 'style:rings:on').row()
    .text('💬 Расположение надписи', 'style:position').row()
    .text('🖼 Выбрать фон (10 готовых + свой)', 'style:bgmenu')
    .row()
    .text('🌫 Блюр фона', 'style:blurmenu')
    .text('🏷 Мой баннер', 'style:upload:banner')
    .row()
    .text('📐 Шаблон по умолчанию', 'style:tplmenu')
    .row()
    .text('✏️ Переименовать', 'pr:rename')
    .text('👤 Профили', 'pr:list:ig').row()
    .text('♻️ Сбросить стиль профиля', 'style:reset').row()
    .text('📸 Собрать Reels', 'pr:reels')
    .text('Все источники', 'pr:start');
}

function buildBackgroundPickerKeyboard(currentPresetId) {
  const kb = new InlineKeyboard();
  BUILTIN_BACKGROUNDS.forEach((bg, idx) => {
    const mark = bg.id === currentPresetId ? '✅ ' : '';
    kb.text(`${mark}${bg.label}`, `style:setbg:${bg.id}`);
    if (idx % 2 === 1 || idx === BUILTIN_BACKGROUNDS.length - 1) kb.row();
  });
  kb.text('📤 Загрузить свой фон (фото / видео)', 'style:upload:bg').row();
  kb.text('⬅️ Назад в стиль', 'style:home');
  return kb;
}

function buildBackgroundBlurKeyboard(currentPct = 0) {
  const opts = [0, 25, 50, 75, 100];
  const kb = new InlineKeyboard();
  opts.forEach((p, idx) => {
    const mark = p === currentPct ? '✅ ' : '';
    const suffix = p === 0 ? ' (чёткий)' : p === 100 ? ' (макс)' : '';
    kb.text(`${mark}${p}%${suffix}`, `style:setblur:${p}`);
    if (idx === 1 || idx === 3 || idx === 4) kb.row();
  });
  kb.text('⬅️ Назад в стиль', 'style:home');
  return kb;
}

function buildUserTemplatePickerKeyboard(currentTpl) {
  const kb = new InlineKeyboard();
  kb.text(`${!currentTpl ? '• ' : ''}Авто (по источнику)`, 'style:settpl:').row();
  for (const tpl of listTemplates()) {
    const mark = tpl.id === currentTpl ? '• ' : '';
    kb.text(`${mark}${tpl.id} — ${tpl.name.slice(0, 26)}`, `style:settpl:${tpl.id}`).row();
  }
  return kb;
}

function buildSourcesKeyboard(sources) {
  const kb = new InlineKeyboard();
  for (const s of sources) {
    const icon = s.enabled ? '🟢' : '⚪️';
    kb.text(`${icon} ${s.id} (${s.type})`, `src:toggle:${s.id}`).row();
  }
  return kb;
}

const RU_POST_HOOKS_MEMES = [
  'Тут каждый день такой угар — подпишись 😂👇',
  'Залетай в профиль, там ещё жёстче 🔥😂',
  'Скинь другу, пусть тоже орнёт 😂👇',
  'Досмотри до конца 😂 Кого напомнило? 👇',
  'Не засмеёшься — с меня подписка 😂 Проверяй!',
  'Было такое? 😂 Отправь тому, кто узнал себя 👇',
  'Подпишись, чтобы не терять годные приколы 🔥',
  'Кто так же делает? 😂 Пиши в комментах 👇',
  'Ору в голос 😂 В профиле ещё куча таких!',
  'Жизненно на 100% 😂 Отправь лучшему другу 👇',
  'С такого угара день сразу лучше 😂 Подписывайся!',
  'Сохрани, чтобы показать корешу 😂👇',
  'У нас тут чисто территория угара 🔥 Залетай!',
  'Скинь тому самому другу без объяснений 😂👇',
  'Сколько раз пересмотрел? 😂 Пиши цифру 👇',
  'Если улыбнулся — жми подписку, завтра будет ещё смешнее 😂',
  'Настроение на максимум 🔥 Подписывайся на канал!',
  'Чистый кайф 😂 Загляни в профиль, там уже новая порция 👇',
];

const RU_POST_HOOKS_SHOCK = [
  'Как он вообще это пережил?! 😱 Подпишись, тут каждый день такое 👇',
  'Я пересмотрел это 5 раз 😱🔥 Залетай в профиль!',
  'Нежданчик уровня бог 💀 Отправь другу 👇',
  'На долю секунды повезло 😳 Подписывайся, дальше ещё жёстче!',
  'Кто вообще ожидал такого финала?! 😱👇',
  'Физика вышла из чата 💀😂 Подпишись на свежие угары!',
  'Скинь другу, у которого так же бывает 😂😱👇',
  'Вот это поворот на ровном месте 🔥 Залетай в профиль!',
  'Даже не моргай — развязка жёсткая 😱👇',
  'Такое нарочно не придумаешь 💀 Подписывайся!',
];

const RU_POST_HOOKS_SKETCHES = [
  'Досмотри до развязки — жиза на все 100% 😂👇',
  'Узнал себя? 😂 Подпишись, тут каждый день такая жиза!',
  'Кидай тому, кто 1 в 1 такой же 😂👇',
  'Классика, которая случалась с каждым 😂 Подписывайся!',
  'Финал просто разорвал 😂 Залетай в профиль за продолжением!',
  'Скинь своей половинке или другу — пусть узнают себя 😂👇',
  'Почему это так точно про нашу жизнь?! 😂 Подпишись!',
  'Концовка — чистый шедевр 🔥 Пиши в комментах, было такое? 👇',
  'Подпишись, если любишь годные скетчи без воды 😂',
  'Переслал другу — он уже 5 минут ржёт 😂👇',
];

const TT_HASHTAG_PACKS = [
  '#приколы #юмор #жиза #смешно #реки',
  '#угар #мемы #прикол #смех #реки',
  '#ржунемогу #жиза #мемыдня #юмор #реки',
  '#смешныевидео #приколы #угар #вайны #реки',
  '#мем #юмор #позитив #смешно #реки',
  '#фейл #приколы #угарно #жизненно #реки',
];

function pickDeterministic(list, seed) {
  const idx = Math.abs(Number(seed) || 0) % list.length;
  return list[idx];
}

function resolveHookPool(sourceId = '') {
  const s = String(sourceId || '').toLowerCase();
  if (s.includes('shock')) return RU_POST_HOOKS_SHOCK;
  if (s.includes('sketch') || s.includes('vine') || s.includes('alezha') || s.includes('dialog')) {
    return RU_POST_HOOKS_SKETCHES;
  }
  return RU_POST_HOOKS_MEMES;
}

function tiktokCaption(item) {
  const hook = pickDeterministic(resolveHookPool(item.source_id), item.id);
  const tags = pickDeterministic(TT_HASHTAG_PACKS, item.id * 7 + 3);
  return `${hook}\n${tags}`;
}

function buildItemCaption(item, badge = '', recipient = item.assigned_to) {
  const lines = [];
  if (badge) lines.push(badge);
  lines.push(`<b>Ролик #${item.id}</b> · 👤 ${escapeHtml(profileName(item.assigned_to, item.profile_id || ''))}`);
  if (item.views > 0) {
    lines.push(`🔥 Просмотров у оригинала: <b>${formatCompactViews(item.views)}</b>`);
  }
  lines.push(
    `Источник: <code>${escapeHtml(item.source_id)}</code> | Шаблон: <code>${escapeHtml(item.template_id)}</code>`
  );
  if (item.banner_used) {
    lines.push(`Баннер: <code>${escapeHtml(item.banner_used)}</code>`);
  }
  if (item._offerReason) {
    lines.push(`🎯 Playerok: <i>${escapeHtml(item._offerReason)}</i>`);
  } else {
    const options = JSON.parse(item.render_options || '{}');
    if (options.offerMode === 'playerok_midroll') lines.push('🎯 Playerok: мидролл');
    if (options.offerMode === 'playerok_standard') lines.push('🎯 Playerok: баннер на всё видео');
  }
  if (typeof item._blurZonesCount === 'number') {
    const modeLabel = PRESET_BLUR_ZONES[item._blurMode]?.label || item._blurMode || 'авто';
    lines.push(
      `Блюр ссылок: <code>${escapeHtml(modeLabel)}</code> (${item._blurZonesCount} зон)`
    );
  }
  if (item.url) {
    lines.push(`Оригинал: ${escapeHtml(item.url)}`);
  }
  if (usesTmm(item) && isTmmAllowedChat(item.assigned_to) && item.status === 'pending_mod') {
    const {d,g}=movPreset(item);
    const contact = isTmmOwnerAccount(recipient) && isTmmOwnerAccount(item.assigned_to) ? ' · '+escapeHtml(tmmContact()) : '';
    lines.push('💎 MULTIPLY ×3 · MOV · '+devices[d].name+' · '+places[g][0]+(g?' (координаты видны)':'')+contact);

  }

  const isMovie = String(item.template_id || '').startsWith('movie_banner');
  if (isMovie) {
    const brand = getMovieBrandConfig(item.assigned_to || '');
    const copy = generateMovieStoryCopy(item.caption || '', path.basename(item.raw_path || ''));
    lines.push(
      `📊 Прогресс-бар: <code>${brand.progressEnabled ? `${brand.subsCurrent} / ${brand.subsGoal}` : 'выкл'}</code> | 🖼 Обложка: <code>${brand.coverEnabled ? 'вкл' : 'выкл'}</code>`
    );
    lines.push('');
    lines.push(`<b>🎬 Название (тапни — скопируется):</b>`);
    lines.push(`<code>${escapeHtml(copy.postTitle)}</code>`);
    lines.push('<b>📝 Описание для TikTok</b>');
    lines.push(`<code>${escapeHtml(copy.postDesc)}</code>`);
  } else {
    lines.push('');
    lines.push('<b>🎵 Описание для TikTok</b>');
    lines.push(`<code>${escapeHtml(tiktokCaption(item))}</code>`);
  }
  lines.push(instagramPreview(item, recipient));

  return lines.join('\n');
}

export function createTelegramBot({ claimVideos = claimViralVideosForUser } = {}) {
  if (!CONFIG.telegramBotToken) {
    throw new Error('Не задан TELEGRAM_BOT_TOKEN в файле .env');
  }

  const bot = new Bot(CONFIG.telegramBotToken);
  setAiQuotaAlertHandler((provider, reason) => {
    if (!CONFIG.adminChatId) return;
    bot.api
      .sendMessage(
        CONFIG.adminChatId,
        `⚡ <b>AI-роутер переключился!</b>\nПровайдер <b>${escapeHtml(provider.label)}</b> упёрся в лимит (<code>${escapeHtml(reason)}</code>) и поставлен на паузу 30 мин.\nЦепочка: <code>${escapeHtml(getAiRouterStatusText())}</code>`,
        { parse_mode: 'HTML' }
      )
      .catch(() => {});
  });
  const activeRuns = new Map(); // chatId -> { stop: boolean }
  const confirmations = new Map();
  const tmmJobs = new Map(); // item id -> promise, while the album is being rendered and delivered
  const lastPickupParams = new Map(); // chatId -> last source/template/offer options for auto-next on reject
  const pendingUploads = new Map(); // chatId -> 'bg' | 'banner'
  const pendingCustomBannerRun = new Map(); // chatId -> { srcKey, tplId, offerMode }
  const pendingMovieUploads = new Map(); // chatId -> { position: 'auto'|'top'|'bottom', bannerIdx: number }
  const pendingMovieRender = new Map(); // chatId -> { rawPath, caption, url, position, bannerIdx, detectBadge }
  const pendingProgressInput = new Map(); // chatId -> { itemId: number | null, runPendingMovie?: boolean }
  const pendingCoverUpload = new Map(); // chatId -> { itemId: number | null }
  const pendingPlanAdd = new Set(); // chatId waiting for «Name | Platform | Goal»
  const pendingAutopostInput = new Map(); // chatId -> 'apikey' | 'profile'
  const profileInput = new Map();

  function clearUserPendingStates(chatId, { keepMovieRender = false } = {}) {
    profileInput.delete(chatId);
    pendingUploads.delete(chatId);
    pendingCustomBannerRun.delete(chatId);
    pendingMovieUploads.delete(chatId);
    if (!keepMovieRender) pendingMovieRender.delete(chatId);
    pendingProgressInput.delete(chatId);
    pendingCoverUpload.delete(chatId);
    pendingPlanAdd.delete(chatId);
    pendingAutopostInput.delete(chatId);
  }

  function buildAutopostMenuPayload(chatId) {
    const cfg = getUserAutopostConfig(chatId);
    const hasKey = Boolean(cfg.apiKey || String(process.env.UPLOAD_POST_API_KEY || '').trim());
    const prof = cfg.profile || 'default';
    const hasYt = cfg.platforms.includes('youtube');
    const hasIg = cfg.platforms.includes('instagram');
    const hasTt = cfg.platforms.includes('tiktok');

    const commentMode = cfg.igTmmComment ? 'включён' : 'выключен';

    const text =
      `🤖 <b>Личный Автопостинг (Upload-Post)</b>\n` +
      `<i>Виден только тебе — другие пользователи не имеют доступа к твоим каналам и ключам.</i>\n\n` +
      `• 🔑 API-ключ: <b>${hasKey ? '✅ Подключён' : '❌ Не задан'}</b>\n` +
      `• 👤 Профиль Upload-Post: <code>${escapeHtml(prof)}</code>\n` +
      `• 📡 Площадки: <b>${cfg.platforms.map((p) => p.toUpperCase()).join(', ') || 'не выбраны'}</b>\n` +
      '• 🇯🇵 Описание Instagram только на японском.\n' +
      (canUseFirstComment(chatId) ? `• 💬 Первый комментарий TMM в Instagram <b>${commentMode}</b>\n` +
      `<code>${escapeHtml(TMM_COMMENT)}</code>\n\n` : '') +
      `После настройки жми <b>«🚀 Выложить (Автопостинг)»</b> под любым готовым роликом — для каждой площадки подставится её правильное описание!`;

    const kb = new InlineKeyboard()
      .text(hasKey ? '🔑 Сменить API-ключ' : '🔑 Ввести API-ключ', 'ap:setkey')
      .text(`👤 Профиль (${prof.slice(0, 12)})`, 'ap:setprofile')
      .row()
      .text(`${hasYt ? '✅' : '⬜'} YouTube`, 'ap:plat:youtube')
      .text(`${hasIg ? '✅' : '⬜'} Instagram`, 'ap:plat:instagram')
      .text(`${hasTt ? '✅' : '⬜'} TikTok`, 'ap:plat:tiktok');
    if (canUseFirstComment(chatId)) kb.row()
      .text(cfg.igTmmComment ? '💬 Отключить комментарий TMM в IG' : '💬 Включить комментарий TMM в IG',
        cfg.igTmmComment ? 'ap:tmm:off' : 'ap:tmm:on');

    return { text, reply_markup: kb };
  }

  function getSavedUserOfferMode(chatId) {
    const saved = getSetting(`user_offer_mode_${styleKey(chatId)}`, '');
    if (['playerok_standard', 'playerok_midroll', 'custom_standard', 'custom_midroll'].includes(saved)) {
      if (saved.startsWith('custom_')) {
        const s = getUserStyleSummary(chatId);
        if (!s.banners?.length) return 'playerok_standard';
      }
      return saved;
    }
    return 'playerok_standard';
  }

  function formatOfferModeShort(offerMode) {
    switch (offerMode) {
      case 'playerok_midroll':
        return '⏸ Мидролл (Playerok)';
      case 'custom_standard':
        return '🏷 Свой баннер (на всё видео)';
      case 'custom_midroll':
        return '⏸ Свой баннер (мидролл)';
      default:
        return '🏷 Баннер на всё видео (Playerok)';
    }
  }

  const isAdminChat = (chatId) => Boolean(CONFIG.adminChatId && String(chatId) === CONFIG.adminChatId);
  const isAuthorized = (chatId) => {
    const id = String(chatId);
    if (isAdminChat(id)) return true;
    const allowed = getAllowedUsers();
    return Boolean(allowed[id]);
  };

  // Global safe wrapper: stale callback queries (>15s) can NEVER crash a button handler!
  bot.use(async (ctx, next) => {
    if (typeof ctx.answerCallbackQuery === 'function') {
      const origAnswer = ctx.answerCallbackQuery.bind(ctx);
      ctx.answerCallbackQuery = (...args) => origAnswer(...args).catch(() => {});
    }
    const chatId = ctx.chat?.id ? String(ctx.chat.id) : '';
    if (!chatId) return;

    if (!CONFIG.adminChatId) {
      if (ctx.message?.text?.startsWith('/start')) {
        await ctx.reply(
          `Привет! Бот работает, но в <code>.env</code> ещё не задан <code>ADMIN_CHAT_ID</code>.\n\n` +
            `Ваш Chat ID: <code>${chatId}</code>\n` +
            `Добавьте строку <code>ADMIN_CHAT_ID=${chatId}</code> в файл <code>.env</code> и перезапустите бота.`,
          { parse_mode: 'HTML' }
        );
        return;
      }
      await ctx.reply(`Сначала укажите ADMIN_CHAT_ID=${chatId} в файле .env и перезапустите бота.`);
      return;
    }

    if (isAuthorized(chatId)) {
      await next();
      return;
    }

    // Unauthorized user: show «🔐 Запросить доступ» button, and send 1-click approval request when clicked
    const msgText = String(ctx.message?.text || '').trim();
    const isReqClick =
      msgText === MENU_BTNS.REQ_ACCESS || ctx.callbackQuery?.data === 'access:request';

    if (isReqClick) {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: '⏳ Запрос отправлен администратору!' }).catch(() => {});
      }
      const from = ctx.from || {};
      const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ') || 'Без имени';
      const uname = from.username ? `@${from.username}` : 'без @username';
      await ctx.reply(
        '⏳ Запрос на доступ отправлен администратору. Как только он подтвердит — бот сразу сообщит вам!'
      );
      await bot.api
        .sendMessage(
          CONFIG.adminChatId,
          `🔔 <b>Запрос доступа к боту</b>\n\nИмя: <b>${escapeHtml(displayName)}</b> (${escapeHtml(uname)})\nChat ID: <code>${chatId}</code>`,
          {
            parse_mode: 'HTML',
            reply_markup: new InlineKeyboard()
              .text('✅ Выдать доступ', `access:allow:${chatId}:${displayName.slice(0, 24)}`)
              .text('❌ Отклонить', `access:deny:${chatId}`),
          }
        )
        .catch(() => {});
      return;
    }

    await ctx.reply(
      '🔒 <b>Доступ к боту закрыт.</b>\n\nНажми кнопку <b>«🔐 Запросить доступ»</b> ниже — администратор подтвердит заявку, и откроется меню.',
      {
        parse_mode: 'HTML',
        reply_markup: buildRequestAccessKeyboard(),
      }
    );
  });

  async function sendItemForModeration(chatId, item, { skipAdminNotify = false } = {}) {
    if (restrictedTmmMedia(item, chatId)) return offerCleanPack(item, chatId);
    if (!item.rendered_path || !fs.existsSync(item.rendered_path)) {
      throw new Error(`Файл ролика #${item.id} не найден: ${item.rendered_path}`);
    }
    const isMovieItem = String(item.template_id || '').startsWith('movie_banner');
    const dimensions = await probeVideo(item.rendered_path).catch(() => null);
    const msg = await bot.api.sendVideo(chatId, new InputFile(item.rendered_path), {
      ...(dimensions?.width && dimensions?.height ? {width: dimensions.width, height: dimensions.height} : {}),
      caption: buildItemCaption(item, '', chatId),
      parse_mode: 'HTML',
      reply_markup: isMovieItem ? buildMovieModerationKeyboard(item.id, chatId) : buildModerationKeyboard(item.id),
      supports_streaming: true,
    });
    updateItem(item.id, { tg_message_id: msg.message_id });

    // Notify admin whenever a non-admin team member generates or re-renders a video
    if (!skipAdminNotify && CONFIG.adminChatId && String(chatId) !== String(CONFIG.adminChatId)) {
      const allowed = getAllowedUsers();
      const who = allowed[String(chatId)] || `ID ${chatId}`;
      const viewKb = new InlineKeyboard().text('🎬 Посмотреть видео', `admin:view:${item.id}`);
      const notice =
        `🔔 <b>Сделан новый ролик #${item.id}</b>\n` +
        `👤 Кто заказал: <b>${escapeHtml(who)}</b> (<code>${escapeHtml(String(chatId))}</code>)\n` +
        `📡 Источник: <code>${escapeHtml(item.source_id || '—')}</code>\n` +
        `🎨 Шаблон: <code>${escapeHtml(item.template_id || '—')}</code>` +
        (item.banner_used ? ` | 🏷 <code>${escapeHtml(item.banner_used)}</code>` : '');
      await bot.api
        .sendMessage(CONFIG.adminChatId, notice, {
          parse_mode: 'HTML',
          reply_markup: viewKb,
        })
        .catch(() => {});
    }

    return msg;
  }

  async function checkAndNotifyQuotaLimit(ctx) {
    const chatId = String(ctx.chat.id);
    const quota = getUserVideoQuota(chatId, CONFIG.adminChatId);
    if (quota.unlimited || quota.remaining > 0) return true;

    const allowed = getAllowedUsers();
    const who = allowed[chatId] || `ID ${chatId}`;
    await ctx.reply(
      `⛔️ <b>Лимит видео исчерпан</b> (<code>${quota.used} / ${quota.limit}</code>).\n\n` +
        `Уведомление уже отправлено администратору — как только он добавит ещё +10 видео, бот сразу сообщит вам!`,
      { parse_mode: 'HTML', reply_markup: buildMainMenuKeyboard() }
    );

    if (CONFIG.adminChatId && String(chatId) !== String(CONFIG.adminChatId)) {
      await bot.api
        .sendMessage(
          CONFIG.adminChatId,
          `⚠️ <b>Закончился лимит видео у пользователя!</b>\n\n` +
            `👤 Кто: <b>${escapeHtml(who)}</b> (<code>${escapeHtml(chatId)}</code>)\n` +
            `📊 Использовано: <b>${quota.used} / ${quota.limit}</b>`,
          {
            parse_mode: 'HTML',
            reply_markup: new InlineKeyboard().text('➕ Увеличить лимит (+10)', `quota:add10:${chatId}`),
          }
        )
        .catch(() => {});
    }
    return false;
  }

  async function notifyAdminIfQuotaReachedNow(chatId) {
    const q = getUserVideoQuota(chatId, CONFIG.adminChatId);
    if (q.unlimited || q.remaining > 0) return;
    const allowed = getAllowedUsers();
    const who = allowed[String(chatId)] || `ID ${chatId}`;
    if (CONFIG.adminChatId && String(chatId) !== String(CONFIG.adminChatId)) {
      await bot.api
        .sendMessage(
          CONFIG.adminChatId,
          `⚠️ <b>Пользователь достиг лимита видео (${q.used}/${q.limit})!</b>\n\n` +
            `👤 Кто: <b>${escapeHtml(who)}</b> (<code>${escapeHtml(String(chatId))}</code>)`,
          {
            parse_mode: 'HTML',
            reply_markup: new InlineKeyboard().text('➕ Увеличить лимит (+10)', `quota:add10:${chatId}`),
          }
        )
        .catch(() => {});
    }
  }

  async function runViralPickup(
    ctx,
    {
      profileId = getActiveProfileId(ctx.chat.id),
      replayId = null,
      count = 1,
      onlyTypes = null,
      onlySourceIds = null,
      categoryFilter = null,
      templateOverride = null,
      offerMode = 'playerok_auto',
      label = 'всех RU-источников',
    } = {}
  ) {
    const chatId = String(ctx.chat.id);
    const admin = isAdminChat(chatId);
    if (!(await checkAndNotifyQuotaLimit(ctx))) return;
    if (profileId !== getActiveProfileId(chatId)) return;
    if (activeRuns.has(chatId)) {
      await ctx.reply('⏳ Для вас уже собирается ролик. Нажмите «⏹ Стоп», если хотите прервать.', {
        reply_markup: buildMainMenuKeyboard(admin),
      });
      return;
    }

    lastPickupParams.set(chatId, { onlyTypes, onlySourceIds, categoryFilter, templateOverride, offerMode, label });
    const state = { stop: false, deliveredId: null, next: null };
    activeRuns.set(chatId, state);

    let sentCount = 0;
    try {
      const statusMsg = await ctx.reply(
        `🔥 Ищу ${count === 1 ? 'самый популярный уникальный ролик' : `топ-${count} уникальных роликов`} (${label})...`,
        { reply_markup: buildMainMenuKeyboard(admin) }
      );
      const res = await pickForDonor({
        chatId,
        profileId,
        replayId,
        count,
        onlyTypes,
        onlySourceIds,
        categoryFilter,
        templateOverride,
        offerMode,
        shouldStop: () => state.stop,
        onProgress: async (msg) => {
          await ctx.api
            .editMessageText(ctx.chat.id, statusMsg.message_id, `${msg}\n📤 Отправлено: ${sentCount}/${count}`)
            .catch(() => {});
        },
        onItemReady: async (item) => {
          state.deliveredId = item.id;
          await sendItemForModeration(ctx.chat.id, item);
          consumeUserVideoQuota(chatId, CONFIG.adminChatId, 1);
          await notifyAdminIfQuotaReachedNow(chatId);
          sentCount += 1;
        },
      }, claimVideos);

      if (res.stopped && !sentCount) {
        await ctx.reply('⏹ Подбор остановлен.');
      } else if (!res.created.length && res.errors.length && onlyTypes?.length === 1 && onlyTypes[0] === 'instagram') {
        await ctx.reply('Не удалось загрузить Reels. Попробуй позже. Пропуски за ошибки не учитываются.');
      } else if (!res.created.length && onlyTypes?.length === 1 && onlyTypes[0] === 'instagram' && pausedDonors(chatId, profileId).size) {
        const paused = pausedDonors(chatId, profileId);
        const mins = Math.ceil((Math.min(...paused.values()) - Date.now()) / 60000);
        await ctx.reply(`Сейчас нет подходящих Reels. Каналов на перерыве — ${paused.size}. Ближайший вернётся в подбор через ${Math.max(1,mins)} мин.`);
      } else if (res.created.length === 0) {
        await ctx.reply(
          '😕 Свежих невыданных роликов в выбранных источниках сейчас нет.\nПопробуйте другой раздел (YouTube / Telegram) или киньте ссылку/видео напрямую.',
          { reply_markup: buildMainMenuKeyboard(admin) }
        );
      } else {
        const lines = [
          res.stopped
            ? `⏹ Остановлено. Выдано роликов: <b>${res.created.length}</b>`
            : `✅ Готово! Выдано роликов: <b>${res.created.length}</b>`,
        ];
        if (res.errors.length) {
          console.warn(`[bot] Пропущено доноров (${res.errors.length}):`, res.errors.slice(0, 3).join(' | '));
        }
        await ctx.reply(lines.join('\n'), {
          parse_mode: 'HTML',
          reply_markup: buildMainMenuKeyboard(admin),
        });
      }
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    } catch (err) {
      await ctx.reply(`❌ Ошибка подбора: ${err.message}`, {
        reply_markup: buildMainMenuKeyboard(admin),
      });
    } finally {
      activeRuns.delete(chatId);
      if (!state.stop && state.next) state.next();
    }
  }

  async function approveTmm(ctx, item, chatId) {
    const {d,g}=movPreset(item);
    let approved;
    try {
      approved = await runSerializedRender(async () => {
        const fresh = getItemById(item.id);
        if (fresh?.status !== 'pending_mod' || fresh.rendered_path !== item.rendered_path) {
          throw new Error('Предпросмотр уже изменился');
        }
        return approveAndStageForPublish({...fresh,render_options:JSON.stringify({
          ...JSON.parse(fresh.render_options||'{}'),movProfile:{d,g}
        })});
      });
    } catch (error) {
      console.error('[TMM] Render failed', item.id, error.message.slice(-450));
      await ctx.reply(`Не удалось собрать три версии #${item.id}. Черновик сохранён. Нажми «Уникализировать ×3» ещё раз.`);
      return;
    }

    const donor = recordDonorDecision(chatId, approved, 'approve');
    const keyboard = tmmKeyboard(item.id);
    const badge = '✅ <b>TMM MULTIPLY ×3</b>\nMOV · HEVC · '+devices[d].name+' · '+places[g][0] +
      (donor ? '\n' + donor.message : '');
    await ctx.editMessageCaption({
      caption: buildItemCaption(approved, badge), parse_mode: 'HTML', reply_markup: keyboard,
    }).catch(() => ctx.reply(badge, {parse_mode: 'HTML', reply_markup: keyboard}).catch(() => {}));
    try {
      if (!await deliverMov(ctx,approved,approvedVersions(approved),d,g)) return;
      await ctx.reply('✅ Отправлены три MOV · HEVC. Просмотр и автопостинг используют MP4.', {reply_markup: keyboard}).catch(()=>{});
    } catch (error) {
      console.error('[TMM] MOV delivery failed', item.id, error.message.slice(0,200));
      await ctx.reply(`Три файла #${item.id} сохранены. Повтори получение без нового монтажа.`, {reply_markup: keyboard});
      return;
    }
  }

  function canRebuildCleanPack(item, chatId) {
    return String(item.assigned_to) === String(chatId) && isTmmAllowedChat(chatId) &&
      !isTmmOwnerAccount(chatId) && item.status === 'approved' && restrictedTmmMedia(item) &&
      !JSON.parse(item.render_options).tmmPreview && !!item.rendered_path &&
      item.rendered_path !== item.approved_path && fs.existsSync(item.rendered_path);
  }

  function offerCleanPack(item, chatId) {
    if (!canRebuildCleanPack(item, chatId)) {
      return bot.api.sendMessage(chatId, 'Этот старый комплект недоступен. Собери новый ролик.');
    }
    return bot.api.sendMessage(chatId, 'Для этого комплекта нужно обновить три версии. Лимит роликов сохранится.', {
      reply_markup: new InlineKeyboard().text('🎬 Обновить три версии', 'mod:cleanpack:'+item.id),
    });
  }

  async function rebuildCleanPack(ctx, item, chatId) {
    if (!canRebuildCleanPack(item, chatId)) return ctx.answerCallbackQuery({text:'Обновление недоступно.'});
    const job = runSerializedRender(async () => {
      const current = getItemById(item.id);
      if (!current || !canRebuildCleanPack(current, chatId)) throw new Error('Комплект изменился');
      return approveAndStageForPublish(current);
    }).then(updated => ctx.reply('✅ Три версии обновлены. Выбери формат.', {reply_markup:tmmKeyboard(updated.id)}))
      .catch(() => ctx.reply('Не удалось обновить комплект. Попробуй ещё раз.'))
      .finally(() => tmmJobs.delete(item.id));
    tmmJobs.set(item.id, job);
    return ctx.answerCallbackQuery({text:'Обновляю три версии…'});
  }

  async function startNextTmmVideo(ctx, item, chatId) {
    if (String(item.assigned_to) !== chatId || !approvedVersions(item).length) {
      return ctx.answerCallbackQuery({text: 'Открой свой готовый комплект MULTIPLY.', show_alert: true});
    }
    if (activeRuns.has(chatId)) {
      return ctx.answerCallbackQuery({text: 'Подбор уже идёт. Дождись текущего ролика.'});
    }
    const { pickup, offerMode } = JSON.parse(item.render_options || '{}');
    const source = getSourceById(item.source_id);
    if (!pickup && !source) {
      await ctx.answerCallbackQuery();
      return showProfileStart(ctx, bindPreset(chatId, buildIgTtModeKeyboard(isAdminChat(chatId))));
    }
    // Reuse the search filters, never a particular replay or a temporary donor restriction.
    const { onlyTypes, categoryFilter } = pickup || { onlyTypes: [source.type], categoryFilter: source.category };
    await ctx.answerCallbackQuery({text: 'Запускаю подбор следующего ролика.'}).catch(() => {});
    runViralPickup(ctx, {
      profileId: item.profile_id || '', count: 1, onlyTypes, categoryFilter,
      templateOverride: item.template_id, offerMode: offerMode || 'playerok_standard',
      label: onlyTypes?.[0] === 'instagram' ? 'Instagram Reels' : profileName(chatId),
    }).catch(err => console.error('[bot] MULTIPLY next failed:', err.message));
  }

  // A tap can arrive while the previous run is still updating its progress message.
  function continuePickup(ctx, options) {
    const start = () => runViralPickup(ctx, options).catch(err => {
      console.error('[bot] Auto-next failed:', err.message);
    });
    const run = activeRuns.get(String(ctx.chat.id));
    if (run) run.next = start;
    else start();
  }

  async function showMainMenu(ctx) {
    const chatId = String(ctx.chat.id);
    const admin = isAdminChat(chatId);
    const s = getStats(admin ? null : chatId);

    const text = [
      '<b>TRAFFIC WORK — Вирусные RU-ролики</b>',
      '',
      `👤 Сейчас выбран профиль <b>${escapeHtml(profileName(chatId))}</b>.`,
      'У каждого профиля своя история Reels. После трёх пропусков подряд донор уходит на перерыв на 6 часов.',
      '',
      `• Выдано ${admin ? 'всего' : 'вам'}: <b>${s.total}</b> (одобрено: <b>${s.approved}</b>)`,
      admin ? `• Участников с доступом: <b>${s.teamMembers + 1}</b> | Активных источников: <b>${s.activeSources}</b>` : '',
      '',
      '• <b>👤 Профили</b> — выбери или создай профиль для работы.',
      '• <b>🎨 Стиль</b> — закрепи фон и положение надписи. Текст подбирается по смыслу видео.',
      '• Или просто <b>перешлите видео / киньте ссылку</b> сюда — бот смонтирует в ваш стиль!',
    ]
      .filter(Boolean)
      .join('\n');

    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: buildMainMenuKeyboard(admin),
    });
  }

  async function showYoutubeStart(ctx) {
      const kb = new InlineKeyboard()
        .text('🤣 Реакция + ⚪ Круг', 'wiz:yt:tpl:yt_reaction')
        .text('🤣 Реакция + ⬜ Квадрат', 'wiz:yt:tpl:yt_reaction_square')
        .row()
        .text('⚪ Круг (без реакции)', 'wiz:yt:tpl:triple_circle')
        .text('⬜ Квадрат (без реакции)', 'wiz:yt:tpl:triple_square');
      await ctx.reply(
        '▶️ <b>YouTube Shorts</b>\n\nВыбери формат видео. Фон и кольца зависят от выбранного профиля.',
        {
          parse_mode: 'HTML',
          reply_markup: kb,
        }
      );
  }

  async function showMyStyle(ctx) {
    const chatId = String(ctx.chat.id);
    const summary = getUserStyleSummary(chatId);
    const donors = presetDonors(chatId);
    const bgName = summary.backgroundPreset
      ? summary.backgroundPreset.label
      : summary.background
        ? `Свой (${path.basename(summary.background)})`
        : 'Общий (Золотой закат)';
    const text = [
      `<b>🎨 Пресет · ${escapeHtml(profileName(chatId))}</b>`,
      ...(donors.length ? ['📸 Личные доноры · ' + escapeHtml(donors.join(', '))] : []),
      `💬 ${positionLabel(summary.hookPosition)}. Текст генерируется под ролик.`,
      `🌀 Кольца <b>${summary.ringsEnabled ? 'включены' : 'выключены'}</b>`,
      summary.tmmEnabled
        ? isTmmOwnerAccount(chatId)
          ? `💎 TMM · прозрачная капсула ${escapeHtml(tmmContact())} в первом ролике и трёх версиях MULTIPLY`
          : '💎 MULTIPLY ×3 · можно выбрать один ролик или три версии.'
        : '✈️ MULTIPLY выключен. Один монтаж.',
      'Изменение применяется к новым сборкам. Фильмы и шаблоны с реакцией YouTube без TMM.',
      '',
      `• Шаблон по умолчанию: <code>${escapeHtml(summary.template || 'Авто (по источнику)')}</code>`,
      `• Фон: <b>${escapeHtml(bgName)}</b>`,
      `• Размытие (блюр) фона: <b>${summary.backgroundBlurPct}%</b>`,
      `• Личных баннеров: <b>${summary.banners.length || '0 (используется Playerok)'}</b>`,
      '',
      'Настройки сохраняются автоматически. Позиция надписи применяется к форматам «Круг» и «Квадрат».',
    ].join('\n');

    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: bindPreset(chatId, buildStyleMenuKeyboard(summary.ringsEnabled, summary.tmmEnabled, isTmmAllowedChat(chatId))),
    });
  }

  async function showStats(ctx) {
    const chatId = String(ctx.chat.id);
    const admin = isAdminChat(chatId);
    const s = getStats(admin ? null : chatId);
    await ctx.reply(
      [
        admin ? '<b>Статистика TRAFFIC WORK (общая)</b>' : '<b>Ваша статистика</b>',
        `• Ждут решения: <b>${s.pending_mod}</b>`,
        `• Одобрено: <b>${s.approved}</b>`,
        `• Пропущено: <b>${s.rejected}</b>`,
        `• Всего выдано: <b>${s.total}</b>`,
        admin ? `• Активных источников: <b>${s.activeSources}</b>` : '',
        admin ? `• Участников команды: <b>${s.teamMembers + 1}</b> (/users)` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      { parse_mode: 'HTML', reply_markup: buildMainMenuKeyboard(admin) }
    );
  }

  async function showSources(ctx) {
    const chatId = String(ctx.chat.id);
    if (!isAdminChat(chatId)) {
      await ctx.reply('Управление источниками доступно только администратору.');
      return;
    }
    const list = getSources(false);
    const lines = ['<b>Источники контента</b> (нажмите кнопку, чтобы вкл/выкл):', ''];
    for (const s of list) {
      const icon = s.enabled ? '🟢' : '⚪️';
      lines.push(
        `${icon} <code>${escapeHtml(s.id)}</code> → <code>${escapeHtml(s.template)}</code>\n   ${escapeHtml(s.target)}`
      );
    }
    lines.push('');
    lines.push('Добавить: <code>/add_source telegram|youtube|youtube_search|instagram|tiktok &lt;цель&gt;</code>');
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      reply_markup: buildSourcesKeyboard(list),
    });
  }

  async function showQueue(ctx) {
    const chatId = String(ctx.chat.id);
    const admin = isAdminChat(chatId);
    const pending = getPendingItems(10, chatId, getActiveProfileId(chatId));
    if (!pending.length) {
      await ctx.reply('📋 Очередь пуста — все ролики разобраны! Нажми <b>📲 Instagram / TikTok</b> или <b>🎬 Добавить фильм</b>.', {
        parse_mode: 'HTML',
        reply_markup: buildMainMenuKeyboard(admin),
      });
      return;
    }
    const allowed = getAllowedUsers();
    const lines = [
      `<b>📋 Очередь (неотмеченные ролики: ${pending.length})</b>`,
      '<i>Сюда попадают ролики, у которых ещё не нажали «✅ Одобрить» или «🗑 Пропустить».</i>',
      '',
    ];
    const kb = new InlineKeyboard();
    pending.forEach((it, idx) => {
      const who = admin
        ? ` • ${allowed[String(it.assigned_to)] || (String(it.assigned_to) === String(CONFIG.adminChatId) ? 'Админ' : it.assigned_to || '—')}`
        : '';
      lines.push(`• <b>#${it.id}</b> — <code>${escapeHtml(it.source_id)}</code> (${escapeHtml(it.template_id)})${escapeHtml(who)}`);
      kb.text(`🎬 #${it.id}`, `queue:open:${it.id}`);
      if (idx % 2 === 1 || idx === pending.length - 1) kb.row();
    });
    kb.text('🧹 Очистить очередь профиля', 'queue:clear:' + (getActiveProfileId(chatId) || 'main'));
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  function buildDailyPlanPayload(isAdmin = false) {
    const day = getLocalDayKey();
    const chs = listChannelsWithTodayProgress(day);
    const doneTotal = chs.reduce((a, c) => a + c.today_count, 0);
    const goalTotal = chs.reduce((a, c) => a + c.daily_goal, 0);
    const pct = goalTotal > 0 ? Math.min(100, Math.round((doneTotal / goalTotal) * 100)) : 0;
    const filled = Math.round(pct / 10);
    const bar = '🟩'.repeat(filled) + '⬜'.repeat(Math.max(0, 10 - filled));

    const lines = [
      `<b>📅 План выкладок • ${day}</b>`,
      `${bar} <b>${doneTotal} / ${goalTotal}</b> (${pct}%)`,
      '',
    ];

    const kb = new InlineKeyboard();
    chs.forEach((c, idx) => {
      const icon = c.today_count >= c.daily_goal ? '✅' : c.today_count > 0 ? '🟡' : '🔴';
      const plat = c.platform === 'instagram' ? 'IG' : c.platform === 'tiktok' ? 'TT' : 'YT';
      lines.push(`${icon} <b>${escapeHtml(c.name)}</b> [${plat}] — <b>${c.today_count}/${c.daily_goal}</b>`);
      kb.text(`+1 ${c.name.slice(0, 14)} (${c.today_count}/${c.daily_goal})`, `plan:pub:${c.id}`);
      if (idx % 2 === 1 || idx === chs.length - 1) kb.row();
    });

    if (!chs.length) {
      lines.push('<i>Каналы ещё не добавлены.</i>');
    }

    if (isAdmin) {
      kb.text('⚙️ Настроить план', 'plan:cfg').text('🔄 Обновить', 'plan:refresh');
    } else {
      kb.text('🔄 Обновить', 'plan:refresh');
    }
    lines.push('', 'Нажми на канал, чтобы сразу отметить <b>+1 выкладку</b>:');
    return { text: lines.join('\n'), reply_markup: kb };
  }

  function buildDailyPlanConfigPayload() {
    const day = getLocalDayKey();
    const chs = listChannelsWithTodayProgress(day);
    const lines = [
      '<b>⚙️ Настройка плана выкладок</b>',
      '',
      '• Жми <b>🎯 Цель</b>, чтобы менять дневной план (1→2→3→4→5)',
      '• Жми <b>↩️ -1</b>, чтобы отменить случайную выкладку за сегодня',
      '• Жми <b>🗑</b>, чтобы убрать канал из плана',
    ];
    const kb = new InlineKeyboard().text('➕ Добавить канал', 'plan:add').row();
    for (const c of chs) {
      kb.text(`🎯 ${c.name.slice(0, 14)} (${c.daily_goal}/д)`, `plan:goal:${c.id}`)
        .text('↩️ -1', `plan:undo:${c.id}`)
        .text('🗑', `plan:del:${c.id}`)
        .row();
    }
    kb.text('⬅️ Назад к плану', 'plan:back');
    return { text: lines.join('\n'), reply_markup: kb };
  }

  async function showDailyPlan(ctx) {
    const payload = buildDailyPlanPayload(isAdminChat(ctx.chat.id));
    await ctx.reply(payload.text, {
      parse_mode: 'HTML',
      reply_markup: payload.reply_markup,
    });
  }

  // Commands
  bot.command(['start', 'help', 'menu'], async ctx => {
    clearUserPendingStates(String(ctx.chat.id));
    await showMainMenu(ctx);
  });
  bot.command('profiles', async ctx => {
    clearUserPendingStates(String(ctx.chat.id));
    await showProfiles(ctx);
  });
  bot.command('plan', showDailyPlan);
  bot.command('style', async ctx => {
    clearUserPendingStates(String(ctx.chat.id));
    await showMyStyle(ctx);
  });
  bot.command('stats', showStats);
  bot.command('sources', showSources);
  bot.command('queue', showQueue);

  bot.command('get', async (ctx) => {
    if (!isAdminChat(ctx.chat.id)) return;
    const arg = String(ctx.match || '').trim().replace(/^#/, '');
    if (!arg) {
      const recent = getPendingItems(10, null);
      if (!recent.length) {
        await ctx.reply('Нет сохранённых роликов. Используй <code>/get 113</code> по номеру.', { parse_mode: 'HTML' });
        return;
      }
      const allowed = getAllowedUsers();
      const kb = new InlineKeyboard();
      const lines = ['<b>🎬 Последние ролики (тапни, чтобы получить):</b>', ''];
      for (const it of recent) {
        const who = allowed[String(it.assigned_to)] || (String(it.assigned_to) === String(CONFIG.adminChatId) ? 'Админ' : it.assigned_to || '—');
        lines.push(`• <b>#${it.id}</b> — <code>${escapeHtml(it.source_id)}</code> (${escapeHtml(who)})`);
        kb.text(`🎬 #${it.id} (${String(it.source_id || '').slice(0, 14)})`, `admin:view:${it.id}`).row();
      }
      lines.push('', 'Или напиши напрямую: <code>/get 113</code>');
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb });
      return;
    }

    const itemId = Number.parseInt(arg, 10);
    if (!itemId) {
      await ctx.reply('Укажи номер ролика, например: <code>/get 113</code>', { parse_mode: 'HTML' });
      return;
    }
    const item = getItemById(itemId);
    if (!item) {
      await ctx.reply(`❌ Ролик #${itemId} не найден в базе.`);
      return;
    }
    const filePath =
      (item.rendered_path && fs.existsSync(item.rendered_path) && item.rendered_path) ||
      (item.approved_path && fs.existsSync(item.approved_path) && item.approved_path) ||
      '';
    if (!filePath) {
      await ctx.reply(
        `❌ Готовый файл ролика #${itemId} не найден на диске (возможно, был удалён при пропуске).` +
          (item.url ? `\nОригинал: ${escapeHtml(item.url)}` : ''),
        { parse_mode: 'HTML' }
      );
      return;
    }
    try {
      const toSend = { ...item, rendered_path: filePath };
      await sendItemForModeration(ctx.chat.id, toSend, { skipAdminNotify: true });
    } catch (err) {
      await ctx.reply(`❌ Не удалось отправить ролик #${itemId}: ${err.message}`);
    }
  });

  bot.command('users', async (ctx) => {
    if (!isAdminChat(ctx.chat.id)) return;
    const users = getAllowedUsers();
    const entries = Object.entries(users);
    if (!entries.length) {
      await ctx.reply('Пока допущены только вы (админ). Когда участник напишет /start боту — вам придёт заявка с кнопкой.');
      return;
    }
    const kb = new InlineKeyboard();
    const lines = ['<b>Участники с доступом к боту:</b>', ''];
    for (const [id, name] of entries) {
      const q = getUserVideoQuota(id, CONFIG.adminChatId);
      const qTag = q.unlimited ? '∞ безлимит' : `${q.used}/${q.limit}`;
      lines.push(`• <b>${escapeHtml(name)}</b> (<code>${id}</code>) — 📊 ${qTag}`);
      if (!q.unlimited) {
        kb.text(`➕ +10 (${name.slice(0, 12)})`, `quota:add10:${id}`);
      }
      kb.text(`❌ Удалить ${name.slice(0, 12)}`, `access:revoke:${id}`).row();
    }
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb });
  });

  bot.command('add_source', async (ctx) => {
    if (!isAdminChat(ctx.chat.id)) return;
    const raw = (ctx.match || '').trim();
    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length < 2) {
      await ctx.reply(
        'Формат:\n' +
          '<code>/add_source telegram fun_vidos clean_source</code>\n' +
          '<code>/add_source youtube_search приколы с котами #shorts</code>\n' +
          '<code>/add_source youtube https://www.youtube.com/@channel/shorts cover_banner</code>\n' +
          '<code>/add_source instagram https://www.instagram.com/thienlao196/reels/ square_cut</code>',
        { parse_mode: 'HTML' }
      );
      return;
    }
    const type = parts[0].toLowerCase();
    const tplCfg = loadTemplatesConfig();
    if (!['telegram', 'instagram', 'tiktok', 'tiktok_search', 'youtube', 'youtube_search'].includes(type)) {
      await ctx.reply('Поддерживаемые типы: telegram, instagram, tiktok, tiktok_search, youtube, youtube_search');
      return;
    }
    let target = parts[1];
    let template = tplCfg.defaultTemplate;
    if (type === 'youtube_search' || type === 'tiktok_search') {
      const last = parts[parts.length - 1];
      if (parts.length >= 3 && tplCfg.templates[last]) {
        template = last;
        target = parts.slice(1, -1).join(' ');
      } else {
        target = parts.slice(1).join(' ');
        template = 'cover_banner';
      }
    } else if (parts[2] && tplCfg.templates[parts[2]]) {
      template = parts[2];
    }
    const cleanSlug = target
      .replace(/^https?:\/\/(www\.)?/i, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 32)
      .toLowerCase();
    const id = `${type.slice(0, 3)}_${cleanSlug || Date.now()}`;
    upsertSource({ id, type, target, label: `${type}: ${target}`, template, enabled: true });
    await ctx.reply(`✅ Источник <code>${escapeHtml(id)}</code> добавлен!`, { parse_mode: 'HTML' });
  });

  bot.command('del_source', async (ctx) => {
    if (!isAdminChat(ctx.chat.id)) return;
    const id = (ctx.match || '').trim();
    const removed = id ? deleteSource(id) : false;
    await ctx.reply(removed ? `🗑 Источник <code>${escapeHtml(id)}</code> удалён.` : 'Источник не найден.', {
      parse_mode: 'HTML',
    });
  });

  // Helper to download Telegram file for personal bg/banner uploads
  async function handleStyleAssetUpload(ctx, fileId, extFallback) {
    const chatId = String(ctx.chat.id);
    const kind = pendingUploads.get(chatId);
    const uploadProfile = getActiveProfileId(chatId);
    if (!kind) return false;
    pendingUploads.delete(chatId);

    try {
      const file = await ctx.api.getFile(fileId);
      const ext = path.extname(file.file_path || '') || extFallback || '.png';
      const url = `https://api.telegram.org/file/bot${CONFIG.telegramBotToken}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (uploadProfile !== getActiveProfileId(chatId)) throw new Error('Профиль изменился. Загрузи файл ещё раз.');
      const saved = saveUserAsset(chatId, kind, buf, ext, uploadProfile);
      const customRun = kind === 'banner' ? pendingCustomBannerRun.get(chatId) : null;
      if (customRun) {
        pendingCustomBannerRun.delete(chatId);
        const { onlyTypes, categoryFilter, label } = resolveSourceFilter(customRun.srcKey);
        const bnrTag = customRun.offerMode === 'custom_midroll' ? 'Свой баннер (мидролл)' : 'Свой баннер на всё видео';
        await ctx.reply(
          `✅ Ваш баннер сохранён (<code>${escapeHtml(path.basename(saved))}</code>)!\n🚀 Сразу запускаю сбор: <b>${escapeHtml(label)}</b> (${bnrTag})`,
          { parse_mode: 'HTML', reply_markup: buildMainMenuKeyboard(isAdminChat(chatId)) }
        );
        runViralPickup(ctx, {
          count: 1,
          onlyTypes,
          categoryFilter,
          templateOverride: customRun.tplId,
          offerMode: customRun.offerMode,
          label: `${label} / ${customRun.tplId} / ${bnrTag}`,
        }).catch((err) => {
          console.error('[bot] runViralPickup (custom banner) error:', err.message);
        });
        return true;
      }
      if (kind === 'bg') {
        const curBlur = getUserBackgroundBlur(chatId);
        await ctx.reply(
          `✅ Ваш личный фон сохранён (<code>${escapeHtml(path.basename(saved))}</code>)!\n\n` +
            `🌫 <b>Насколько сильно замылить (заблюрить) фон?</b>`,
          { parse_mode: 'HTML', reply_markup: bindPreset(chatId, buildBackgroundBlurKeyboard(curBlur)) }
        );
        return true;
      }
      await ctx.reply(
        `✅ Ваш личный баннер добавлен (<code>${escapeHtml(path.basename(saved))}</code>)!`,
        { parse_mode: 'HTML', reply_markup: buildMainMenuKeyboard(isAdminChat(chatId)) }
      );
    } catch (err) {
      await ctx.reply(`❌ Не удалось сохранить файл: ${err.message}`);
    }
    return true;
  }

  // Handle photo / document / animation uploads (personal bg/banner OR admin cookies.txt upload!)
  bot.on(['message:photo', 'message:document', 'message:animation'], async (ctx) => {
    const chatId = String(ctx.chat.id);

    // Admin shortcut: drop youtube.txt / instagram.txt / tiktok.txt directly into chat!
    if (isAdminChat(chatId) && ctx.message.document) {
      const fname = String(ctx.message.document.file_name || '').toLowerCase();
      if (['youtube.txt', 'instagram.txt', 'tiktok.txt'].includes(fname)) {
        try {
          const file = await ctx.api.getFile(ctx.message.document.file_id);
          const url = `https://api.telegram.org/file/bot${CONFIG.telegramBotToken}/${file.file_path}`;
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const dest = path.join(PATHS.cookies, fname);
          fs.mkdirSync(PATHS.cookies, { recursive: true });
          fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
          await ctx.reply(
            `✅ Cookies <code>${escapeHtml(fname)}</code> сохранены! Скачивание с этой площадки теперь работает с авторизацией.`,
            { parse_mode: 'HTML' }
          );
        } catch (err) {
          await ctx.reply(`❌ Ошибка сохранения cookies: ${err.message}`);
        }
        return;
      }
    }

    if (pendingCoverUpload.has(chatId)) {
      const covCtx = pendingCoverUpload.get(chatId);
      let fileId = null;
      let ext = '.jpg';
      if (ctx.message.photo?.length) {
        fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
        ext = '.jpg';
      } else if (ctx.message.document && String(ctx.message.document.mime_type || '').startsWith('image/')) {
        fileId = ctx.message.document.file_id;
        ext = path.extname(ctx.message.document.file_name || '') || '.png';
      }
      if (fileId) {
        pendingCoverUpload.delete(chatId);
        try {
          const file = await ctx.api.getFile(fileId);
          const url = `https://api.telegram.org/file/bot${CONFIG.telegramBotToken}/${file.file_path}`;
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          const brandDir = path.join(PATHS.assets, 'branding');
          fs.mkdirSync(brandDir, { recursive: true });
          const savedCover = path.join(brandDir, `custom_cover_${Date.now()}${ext}`);
          fs.writeFileSync(savedCover, buf);
          updateMovieBrandConfig({ coverEnabled: true, customCoverPath: savedCover }, chatId);
          await ctx.reply('✅ Индивидуальная обложка сохранена и включена для фильмов!');
          if (covCtx?.itemId) {
            await rerenderMovieItemInPlace(ctx, covCtx.itemId);
          }
        } catch (err) {
          await ctx.reply(`❌ Не удалось сохранить обложку: ${err.message}`);
        }
        return;
      }
    }

    if (pendingUploads.has(chatId)) {
      if (ctx.message.photo?.length) {
        const largest = ctx.message.photo[ctx.message.photo.length - 1];
        await handleStyleAssetUpload(ctx, largest.file_id, '.jpg');
        return;
      }
      if (ctx.message.document) {
        const ext = path.extname(ctx.message.document.file_name || '') || '.png';
        await handleStyleAssetUpload(ctx, ctx.message.document.file_id, ext);
        return;
      }
      if (ctx.message.animation) {
        await handleStyleAssetUpload(ctx, ctx.message.animation.file_id, '.mp4');
      }
      return;
    }

    // Also accept video files sent as a Telegram Document (.mp4, .mov, .mkv, .webm)
    // AND admin-only cookies.txt files (youtube / instagram / tiktok) saved straight to /app/data/cookies!
    if (ctx.message.document) {
      const fname = String(ctx.message.document.file_name || '');
      const ext = path.extname(fname).toLowerCase();
      const mime = String(ctx.message.document.mime_type || '').toLowerCase();
      const capLower = String(ctx.message.caption || '').toLowerCase();
      if (ext === '.txt' && isAdminChat(chatId) && (/cookie/i.test(fname) || /cookie|куки/i.test(capLower))) {
        try {
          const tgFile = await ctx.api.getFile(ctx.message.document.file_id);
          const fileUrl = `https://api.telegram.org/file/bot${CONFIG.telegramBotToken}/${tgFile.file_path}`;
          const res = await fetch(fileUrl, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const content = await res.text();
          let targetPath = CONFIG.youtubeCookiesPath;
          let platformLabel = 'YouTube';
          if (/instagram/i.test(fname) || /instagram/i.test(capLower) || content.includes('.instagram.com')) {
            targetPath = CONFIG.instagramCookiesPath;
            platformLabel = 'Instagram';
          } else if (/tiktok/i.test(fname) || /tiktok/i.test(capLower) || content.includes('.tiktok.com')) {
            targetPath = CONFIG.tiktokCookiesPath;
            platformLabel = 'TikTok';
          }
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, content, 'utf8');
          await ctx.reply(
            `✅ <b>Cookies для ${platformLabel} обновлены прямо на сервере!</b>\nФайл: <code>${escapeHtml(path.basename(targetPath))}</code> (${content.split(/\r?\n/).length} строк).\nПерезапускать бота или трогать GitHub не нужно.`,
            { parse_mode: 'HTML' }
          );
        } catch (err) {
          await ctx.reply(`❌ Не удалось сохранить cookies: ${err.message}`);
        }
        return;
      }
      if (mime.startsWith('video/') || ['.mp4', '.mov', '.mkv', '.webm', '.m4v'].includes(ext)) {
        await handleIncomingVideoDrop(ctx, {
          fileId: ctx.message.document.file_id,
          fileName: fname,
          rawCaption: (ctx.message.caption || '').trim(),
          isCircleNote: false,
        });
      }
    }
  });

  async function renderAndSendMovieItem(
    ctx,
    { rawPath, caption = '', url = '', position = 'top', bannerIdx = 0, detectBadge = '' }
  ) {
    const chatId = String(ctx.chat.id);
    const outPath = path.join(PATHS.rendered, `movie_${Date.now()}_${Math.floor(Math.random() * 9999)}.mp4`);
    const res = await runSerializedRender(() =>
      renderMovieWithBanner({
        inputPath: rawPath,
        outputPath: outPath,
        position,
        bannerIdx,
        chatId,
        caption,
        fileName: path.basename(rawPath),
      })
    );

    const item = createItem({
      sourceId: 'movie_upload',
      externalId: `movie_${Date.now()}_${Math.floor(Math.random() * 9999)}`,
      url,
      caption,
      rawPath,
      renderedPath: res.outputPath,
      templateId: `movie_banner_${res.resolvedPos}`,
      bannerUsed: path.basename(res.bannerPath),
      status: 'pending_mod',
      assignedTo: chatId,
      views: 0,
    });
    item._offerReason = `${detectBadge ? `${detectBadge} | ` : ''}${res.placementNote}`;

    await sendItemForModeration(ctx.chat.id, item);
    consumeUserVideoQuota(chatId, CONFIG.adminChatId, 1);
    await notifyAdminIfQuotaReachedNow(chatId);
    return item;
  }

  async function rerenderMovieItemInPlace(ctx, itemId, { targetPos = null, bannerPath = null } = {}) {
    const chatId = String(ctx.chat.id);
    const item = getItemById(itemId);
    if (!item || !item.raw_path || !fs.existsSync(item.raw_path)) {
      await ctx.reply('❌ Исходник фильма не найден на диске.');
      return;
    }
    const curPos = item.template_id === 'movie_banner_bottom' ? 'bottom' : 'top';
    const pos = targetPos || curPos;
    const banners = listAvailableMovieBanners(chatId);
    const chosenBnr =
      bannerPath ||
      (item.banner_used ? banners.find((p) => path.basename(p) === item.banner_used) : null) ||
      null;

    const statusMsg = await ctx.reply(`🎬 Пересобираю фильм #${item.id} в стиле KINO RISK...`);
    try {
      const outPath = path.join(PATHS.rendered, `movie_${Date.now()}_item${item.id}_${pos}.mp4`);
      const res = await runSerializedRender(() =>
        renderMovieWithBanner({
          inputPath: item.raw_path,
          outputPath: outPath,
          position: pos,
          bannerPath: chosenBnr,
          chatId,
          caption: item.caption || '',
          fileName: path.basename(item.raw_path),
        })
      );
      if (item.rendered_path && item.rendered_path !== outPath && fs.existsSync(item.rendered_path)) {
        try {
          fs.unlinkSync(item.rendered_path);
        } catch {
          // ignore
        }
      }
      const updated = updateItem(item.id, {
        rendered_path: res.outputPath,
        template_id: `movie_banner_${res.resolvedPos}`,
        banner_used: path.basename(res.bannerPath),
      });
      updated._offerReason = res.placementNote;
      await sendItemForModeration(ctx.chat.id, updated);
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    } catch (err) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Ошибка пересборки фильма #${item.id}: ${err.message}`)
        .catch(() => {});
    }
  }

  async function promptSubscribersBeforeMovieRender(ctx, payload, statusMsgId = null) {
    const chatId = String(ctx.chat.id);
    clearUserPendingStates(chatId);
    pendingMovieRender.set(chatId, payload);
    const kb = new InlineKeyboard()
      .text('🚀 Без прогресс-бара (сразу монтаж)', 'movie:go:noprog')
      .row()
      .text('📊 Добавить прогресс-бар', 'movie:go:askprog');
    const text =
      `${payload.detectBadge || '🎬 Фильм получен!'}\n\n` +
      `Нужен ли <b>прогресс-бар подписчиков</b> внизу видео?`;
    if (statusMsgId) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsgId, text, { parse_mode: 'HTML', reply_markup: kb })
        .catch(async () => {
          await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
        });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', reply_markup: kb });
    }
  }

  async function executePendingMovieRender(ctx, note = '') {
    const chatId = String(ctx.chat.id);
    const payload = pendingMovieRender.get(chatId);
    if (!payload) return false;
    pendingMovieRender.delete(chatId);
    pendingProgressInput.delete(chatId);

    const statusMsg = await ctx.reply(
      `${note ? `${note}\n` : ''}🎬 Запускаю монтаж фильма в стиле <b>KINO RISK</b> (Вариант А)...`,
      { parse_mode: 'HTML' }
    );
    try {
      await renderAndSendMovieItem(ctx, payload);
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    } catch (err) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Ошибка монтажа фильма: ${err.message}`)
        .catch(() => {});
    }
    return true;
  }

  async function handleIncomingVideoDrop(ctx, { fileId, fileName = '', rawCaption = '', isCircleNote = false }) {
    const chatId = String(ctx.chat.id);
    if (!(await checkAndNotifyQuotaLimit(ctx))) return;
    const armedMovie = pendingMovieUploads.get(chatId) || null;
    if (armedMovie) pendingMovieUploads.delete(chatId);

    const statusMsg = await ctx.reply(
      armedMovie
        ? '🎬 Анализирую фильм, ищу свободную зону и накладываю баннер (без кружка)...'
        : '🔍 Скачиваю и анализирую загруженное видео...',
      { parse_mode: 'HTML' }
    );

    try {
      let file;
      try {
        file = await ctx.api.getFile(fileId);
      } catch (tgErr) {
        if (/file is too big/i.test(String(tgErr?.message || tgErr))) {
          throw new Error(
            'Файл больше 20 МБ (лимит Telegram для ботов). Слегка сожми ролик до 20 МБ или скинь ссылку на него!'
          );
        }
        throw tgErr;
      }

      const fileUrl = `https://api.telegram.org/file/bot${CONFIG.telegramBotToken}/${file.file_path}`;
      const res = await fetch(fileUrl);
      if (!res.ok) throw new Error(`Telegram file download HTTP ${res.status}`);

      const ext = path.extname(fileName || file.file_path || '') || '.mp4';
      const rawPath = path.join(PATHS.raw, `tg_drop_${Date.now()}${ext}`);
      fs.writeFileSync(rawPath, Buffer.from(await res.arrayBuffer()));

      const tplCfg = loadTemplatesConfig();
      const firstWord = rawCaption.split(/\s+/)[0];
      const explicitTpl = tplCfg.templates[firstWord] ? firstWord : null;

      // Check if explicitly armed via «🎬 Добавить фильм» OR automatically detected as a movie / finished edit!
      if (!isCircleNote && !explicitTpl) {
        const layout = armedMovie ? null : await analyzeMovieLayout(rawPath, null, rawCaption, fileName);
        if (armedMovie || layout?.isMovie) {
          const detectBadge = armedMovie
            ? '🎬 Режим фильма'
            : `🎬 Авто-определён фильм (${layout.detectReason})`;
          await promptSubscribersBeforeMovieRender(
            ctx,
            {
              rawPath,
              caption: rawCaption,
              position: armedMovie?.position || 'top',
              bannerIdx: armedMovie?.bannerIdx || 0,
              detectBadge,
            },
            statusMsg.message_id
          );
          return;
        }
      }

      // Otherwise render as regular meme/clip template
      const templateId = explicitTpl || (isCircleNote ? 'circle_cut' : getUserTemplate(chatId) || tplCfg.defaultTemplate);
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, `🎬 Монтирую видео по шаблону <code>${templateId}</code>...`, {
          parse_mode: 'HTML',
        })
        .catch(() => {});

      const item = await processRawVideo({
        sourceId: 'manual_telegram',
        externalId: `msg_${ctx.message.message_id}_${Date.now()}`,
        url: '',
        caption: explicitTpl ? rawCaption.slice(explicitTpl.length).trim() : rawCaption,
        rawPath,
        templateId,
        assignedTo: chatId,
      });

      await sendItemForModeration(ctx.chat.id, item);
      consumeUserVideoQuota(chatId, CONFIG.adminChatId, 1);
      await notifyAdminIfQuotaReachedNow(chatId);
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    } catch (err) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Не удалось обработать видео: ${err.message}`)
        .catch(() => {});
    }
  }

  // Handle direct video upload (either as animated bg/banner if waiting, OR auto-detect movie vs raw clip!)
  bot.on(['message:video', 'message:video_note'], async (ctx) => {
    const chatId = String(ctx.chat.id);
    if (pendingUploads.has(chatId) && ctx.message.video) {
      await handleStyleAssetUpload(ctx, ctx.message.video.file_id, '.mp4');
      return;
    }

    const media = ctx.message.video || ctx.message.video_note;
    if (!media) return;

    await handleIncomingVideoDrop(ctx, {
      fileId: media.file_id,
      fileName: ctx.message.video?.file_name || '',
      rawCaption: (ctx.message.caption || '').trim(),
      isCircleNote: Boolean(ctx.message.video_note),
    });
  });

  // Menu buttons & direct URL drops
  bot.on('message:text', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    if (profileInput.has(chatId) && !Object.values(MENU_BTNS).includes(text)) {
      if (activeRuns.has(chatId)) return ctx.reply('Дождись завершения подбора или нажми «Стоп».');
      const create = profileInput.get(chatId) === 'new';
      try {
        saveProfileName(chatId, text, create);
      } catch (err) {
        return ctx.reply(err.message);
      }
      clearUserPendingStates(chatId);
      lastPickupParams.delete(chatId);
      return showMyStyle(ctx);
    }
    if (text === MENU_BTNS.ADD_MOVIE) {
      clearUserPendingStates(chatId);
      const brand = getMovieBrandConfig(chatId);
      const progBtn = brand.progressEnabled
        ? `📊 Прогресс-бар: ${brand.subsCurrent} / ${brand.subsGoal}`
        : '📊 Прогресс-бар: ВЫКЛ';
      const covBtn = brand.coverEnabled
        ? `🖼 Обложка: ВКЛ${brand.customCoverPath ? ' (своя)' : ' (авто)'}`
        : '🖼 Обложка: ВЫКЛ';
      const kb = new InlineKeyboard()
        .text('🏷 Загрузить фильм (Баннер сверху)', 'movie:arm:top')
        .row()
        .text('⬇️ Баннер снизу', 'movie:arm:bottom')
        .text('➕ Свой баннер', 'movie:upload_bnr')
        .row()
        .text(progBtn, 'movie:progress:menu')
        .row()
        .text(covBtn, 'movie:cover:menu');
      await ctx.reply(
        '🎬 <b>Добавить фильм — стиль KINO RISK (Вариант А)</b>\n\n' +
          '• Живой кино-амбилайт фон + уникализация А (цветокор, микро-зум, зерно, чистый оригинальный звук)\n' +
          '• Крупный баннер Playerok сверху (козырьком, без мидролла по центру)\n' +
          `• Прогресс-бар внизу: <b>${brand.progressEnabled ? `${brand.subsCurrent} / ${brand.subsGoal}` : 'выкл'}</b>\n` +
          `• Индивидуальная обложка в начале: <b>${brand.coverEnabled ? 'вкл' : 'выкл'}</b>\n\n` +
          'Настрой кнопки ниже или сразу жми <b>«🏷 Загрузить фильм»</b>:',
        {
          parse_mode: 'HTML',
          reply_markup: kb,
        }
      );
      return;
    }

    // Intercept subscriber count input after user clicked «📊 Прогресс-бар»
    if (pendingProgressInput.has(chatId) && !Object.values(MENU_BTNS).includes(text)) {
      const parsed = parseSubscribersInput(text);
      if (!parsed) {
        await ctx.reply('⚠️ Введи просто число подписчиков (например <code>0</code>, <code>18</code> или <code>100</code>):', {
          parse_mode: 'HTML',
        });
        return;
      }
      const progCtx = pendingProgressInput.get(chatId);
      pendingProgressInput.delete(chatId);
      const updatedBrand = updateMovieBrandConfig(
        {
          progressEnabled: true,
          subsCurrent: parsed.current,
          subsGoal: parsed.goal,
        },
        chatId
      );
      const progNote =
        `✅ <b>Прогресс-бар обновлён:</b> <code>${updatedBrand.subsCurrent} / ${updatedBrand.subsGoal}</code>` +
        (parsed.current >= 100 ? ` (цель автоматически поднята до <b>${updatedBrand.subsGoal}</b>!)` : '');
      if (progCtx?.runPendingMovie && pendingMovieRender.has(chatId)) {
        await executePendingMovieRender(ctx, progNote);
        return;
      }
      await ctx.reply(progNote, { parse_mode: 'HTML' });
      if (progCtx?.itemId) {
        await rerenderMovieItemInPlace(ctx, progCtx.itemId);
      }
      return;
    }

    if ([MENU_BTNS.IG_TT, MENU_BTNS.PROFILES, MENU_BTNS.YOUTUBE].includes(text)) {
      clearUserPendingStates(chatId);
      return showProfiles(ctx, text === MENU_BTNS.YOUTUBE ? 'yt' : 'ig');
    }
    if (text === MENU_BTNS.STYLE) {
      clearUserPendingStates(chatId);
      await showMyStyle(ctx);
      return;
    }
    if (text === MENU_BTNS.AUTOPOST) {
      clearUserPendingStates(chatId);
      const payload = buildAutopostMenuPayload(chatId);
      await ctx.reply(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
      return;
    }
    if (text === MENU_BTNS.PLAN) {
      clearUserPendingStates(chatId);
      await showDailyPlan(ctx);
      return;
    }
    if (text === MENU_BTNS.QUEUE) {
      clearUserPendingStates(chatId);
      await showQueue(ctx);
      return;
    }

    if (pendingAutopostInput.has(chatId) && !Object.values(MENU_BTNS).includes(text)) {
      const mode = pendingAutopostInput.get(chatId);
      pendingAutopostInput.delete(chatId);
      if (mode === 'apikey') {
        updateUserAutopostConfig(chatId, {
          apiKey: text.trim(),
          profile: getUserAutopostConfig(chatId).profile || 'default',
        });
        await ctx.deleteMessage().catch(() => {});
        await ctx.reply('✅ <b>API-ключ Upload-Post сохранён приватно!</b> (Сообщение с ключом удалено для безопасности.)', {
          parse_mode: 'HTML',
        });
      } else {
        updateUserAutopostConfig(chatId, { profile: text.trim() || 'default' });
        await ctx.reply(`✅ Профиль Upload-Post установлен: <code>${escapeHtml(text.trim() || 'default')}</code>`, {
          parse_mode: 'HTML',
        });
      }
      const payload = buildAutopostMenuPayload(chatId);
      await ctx.reply(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
      return;
    }

    if (pendingPlanAdd.has(chatId) && !Object.values(MENU_BTNS).includes(text)) {
      pendingPlanAdd.delete(chatId);
      const chunks = text.split('|').map((s) => s.trim()).filter(Boolean);
      const name = chunks[0] || text.slice(0, 32);
      const rawPlat = (chunks[1] || 'TT').toLowerCase();
      const platform = rawPlat.startsWith('ig') || rawPlat.includes('инст')
        ? 'instagram'
        : rawPlat.startsWith('yt') || rawPlat.includes('ют')
          ? 'youtube'
          : 'tiktok';
      const dailyGoal = Math.max(1, Math.min(20, Number.parseInt(chunks[2] || '3', 10) || 3));
      createChannel({ name, platform, niche: 'Приколы', offer: 'Playerok', dailyGoal });
      const payload = buildDailyPlanPayload();
      await ctx.reply(`✅ Канал <b>${escapeHtml(name)}</b> добавлен в план (${dailyGoal}/день)!`, {
        parse_mode: 'HTML',
      });
      await ctx.reply(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
      return;
    }
    if (text === MENU_BTNS.STOP) {
      clearUserPendingStates(chatId);
      const run = activeRuns.get(chatId);
      if (run) {
        run.stop = true;
        await ctx.reply('⏹ Останавливаю текущий сбор после завершения текущего ролика...', {
          reply_markup: buildMainMenuKeyboard(),
        });
      } else {
        await ctx.reply('Ожидание сброшено. Выбери нужный режим в меню ниже.', {
          reply_markup: buildMainMenuKeyboard(),
        });
      }
      return;
    }

    const urlMatch = text.match(/https?:\/\/\S+/i);
    if (!urlMatch) {
      if (/(?:инст|inst|рилс|reels|тикток|tiktok|мем)/i.test(text)) {
        return showProfiles(ctx);
      }
      await ctx.reply('Выбери действие кнопкой внизу меню 👇', {
        reply_markup: buildMainMenuKeyboard(),
      });
      return;
    }

    const url = urlMatch[0];

    // If user armed «🎬 Добавить фильм -> 🏷 Добавить баннер» and sent a URL, render it in Movie Banner mode!
    if (pendingMovieUploads.has(chatId)) {
      const armed = pendingMovieUploads.get(chatId);
      pendingMovieUploads.delete(chatId);
      const statusMsg = await ctx.reply('⬇️ Скачиваю фильм по ссылке и накладываю баннер (без кружка)...', {
        parse_mode: 'HTML',
      });
      try {
        const rawPath = await downloadWithYtdlp(url, `movie_url_${Date.now()}`);
        await promptSubscribersBeforeMovieRender(
          ctx,
          {
            rawPath,
            caption: text.replace(url, '').trim(),
            url,
            position: armed.position || 'top',
            bannerIdx: armed.bannerIdx || 0,
            detectBadge: '🎬 Фильм по ссылке',
          },
          statusMsg.message_id
        );
      } catch (err) {
        await ctx.api
          .editMessageText(ctx.chat.id, statusMsg.message_id, `❌ Ошибка загрузки фильма: ${err.message}`)
          .catch(() => {});
      }
      return;
    }

    const tplCfg = loadTemplatesConfig();
    const words = text.replace(url, '').trim().split(/\s+/).filter(Boolean);
    const requestedTpl = words.find((w) => tplCfg.templates[w]);
    const templateId =
      requestedTpl ||
      getUserTemplate(chatId) ||
      (url.toLowerCase().includes('instagram.com') ? 'square_cut' : tplCfg.defaultTemplate);

    const statusMsg = await ctx.reply(
      `⬇️ Скачиваю и монтирую ролик по шаблону <code>${templateId}</code>...`,
      { parse_mode: 'HTML' }
    );

    try {
      const item = await ingestDirectUrl(url, templateId, chatId);
      await sendItemForModeration(ctx.chat.id, item);
      consumeUserVideoQuota(chatId, CONFIG.adminChatId, 1);
      await notifyAdminIfQuotaReachedNow(chatId);
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    } catch (err) {
      await ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        `❌ Ошибка обработки ссылки: ${err.message}`
      );
    }
  });

  // Inline callbacks
  bot.on('callback_query:data', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const [data, boundProfile] = (ctx.callbackQuery.data || '').split('~');
    if (boundProfile && boundProfile !== (getActiveProfileId(chatId) || 'main')) {
      return ctx.answerCallbackQuery({text:'Это меню другого профиля. Открой «Профили» или «Стиль».', show_alert:true});
    }
    // Old album buttons must also open a preview before publication.
    const parts = data.replace(/^ap:pub:(\d+):([123])$/, 'mod:open:$1:$2').split(':');

    if (data === 'tmm:plan' || (data === 'style:tmm:on' && !isTmmAllowedChat(chatId))) {
      await ctx.answerCallbackQuery();
      const q = getUserVideoQuota(chatId, CONFIG.adminChatId);
      return ctx.reply('🔐 TMM MULTIPLY ×3 · PRO на 30 дней\n\nОдин монтаж — три MOV · HEVC и копии MP4. Можно скачать вместе или по одному. Публикация только после подтверждения.\n\nОбычных роликов осталось — ' +
        (q.unlimited ? '∞' : q.remaining) + '.\n\nИдёт предварительная запись. Цена и лимит пока не утверждены. Кнопка откроет чат с автором. Оплата не списывается.',
        {reply_markup:new InlineKeyboard().url('Узнать о тарифе', 'https://t.me/'+tmmContact().slice(1)+'?text='+encodeURIComponent('Хочу узнать о тарифе PRO'))});
    }
    if (parts[0] === 'pr') {
      const action = parts[1];
      const id = getActiveProfileId(chatId);
      if (activeRuns.has(chatId) && !['list','library'].includes(action)) {
        return ctx.answerCallbackQuery({ text: 'Дождись окончания монтажа или нажми «Стоп».' });
      }
      clearUserPendingStates(chatId);
      if (action === 'new' || action === 'rename') {
        profileInput.set(chatId, action);
        await ctx.answerCallbackQuery();
        return ctx.reply('Пришли название профиля до 28 символов, например «Мемы · Закат». Для отмены нажми «Стоп».');
      }
      if (action === 'pick' || action === 'start') {
        if (action === 'pick') {
          try { selectProfile(chatId, parts[3] === 'main' ? '' : parts[3]); }
          catch { return ctx.answerCallbackQuery({ text: 'Профиль не найден.' }); }
          lastPickupParams.delete(chatId);
        }
        await ctx.answerCallbackQuery({ text: '👤 ' + profileName(chatId) });
        if (parts[2] === 'yt') return showYoutubeStart(ctx);
        return showProfileStart(ctx, bindPreset(chatId, buildIgTtModeKeyboard(isAdminChat(chatId))));
      }
      if (action === 'list' || action === 'library') {
        await ctx.answerCallbackQuery();
        if (action === 'list') return showProfiles(ctx, parts[2], Number(parts[3]) || 0);
        return showReplays(ctx, Number(parts[2]) || undefined);
      }
      if (action === 'reels' || action === 'reuse') {
        const replay = action === 'reuse';
        const old = replay ? getItemById(Number(parts[3])) : null;
        if (replay && (parts[2] !== (id || 'main') || old?.assigned_to !== chatId ||
          !['approved', 'published'].includes(old.status) || (old.profile_id || '') === id ||
          getSourceById(old.source_id)?.type !== 'instagram' || pausedDonors(chatId).has(old.source_id) ||
          hasSeenItem(old.source_id, old.external_id, old.url, chatId, id))) {
          return ctx.answerCallbackQuery({ text: 'Ролик недоступен. Открой список текущего профиля.', show_alert: true });
        }
        await ctx.answerCallbackQuery({ text: 'Собираю для «' + profileName(chatId) + '»' });
        const preferred = getUserTemplate(chatId, id);
        const templateOverride = ['triple_circle','triple_square'].includes(preferred) ? preferred : 'triple_circle';
        continuePickup(ctx, {
          profileId: id, count: 1, onlyTypes: ['instagram'], categoryFilter: replay ? null : 'memes',
          replayId: old?.id, onlySourceIds: replay ? [old.source_id] : null,
          templateOverride, offerMode: getSavedUserOfferMode(chatId),
          label: profileName(chatId, id) + (replay ? ' · из одобренных' : ' · Reels'),
        });
        return;
      }
      return ctx.answerCallbackQuery();
    }

    // Movie upload & top/bottom banner repositioning callbacks
    if (parts[0] === 'movie') {
      const sub = parts[1];

      if (sub === 'arm') {
        const pos = parts[2] || 'top';
        clearUserPendingStates(chatId);
        pendingMovieUploads.set(chatId, { position: pos, bannerIdx: 0 });
        const posLabel =
          pos === 'top' ? 'сверху' : pos === 'bottom' ? 'снизу' : 'автоматически (поиск пустого фона)';
        await ctx.answerCallbackQuery({ text: '📤 Жду видеофайл фильма!' });
        await ctx
          .editMessageText(
            `📤 <b>Загрузка видео готова</b>\n` +
              `Позиция баннера: <b>${posLabel}</b>\n\n` +
              `Отправь сейчас <b>видеофайл (или ссылку)</b> сюда в чат — я сразу наложу баннер без кружка, а под готовым роликом сможешь в 1 клик двигать баннер <b>наверх / вниз</b>!`,
            { parse_mode: 'HTML' }
          )
          .catch(() => {});
        return;
      }

      if (sub === 'upload_bnr') {
        clearUserPendingStates(chatId);
        pendingUploads.set(chatId, 'banner');
        await ctx.answerCallbackQuery({ text: '🏷 Жду файл баннера' });
        await ctx.reply(
          '🏷 Отправь файл твоего баннера (PNG с прозрачностью или MP4/MOV анимацию на хромакее) — он сохранится и будет ставиться на фильмы!'
        );
        return;
      }

      if (sub === 'go') {
        const mode = parts[2] || 'noprog';
        if (!pendingMovieRender.has(chatId)) {
          await ctx.answerCallbackQuery({ text: '⚠️ Фильм уже обработан или сброшен' });
          return;
        }
        if (mode === 'askprog') {
          const brand = getMovieBrandConfig(chatId);
          pendingProgressInput.set(chatId, { itemId: null, runPendingMovie: true });
          const kb = new InlineKeyboard()
            .text(`▶️ Оставить ${brand.subsCurrent} / ${brand.subsGoal} и запустить`, 'movie:go:keep')
            .row()
            .text('🚫 Передумал — без прогресс-бара', 'movie:go:noprog');
          await ctx.answerCallbackQuery({ text: '📊 Введи количество подписчиков' });
          await ctx
            .editMessageText(
              `📊 <b>Сколько сейчас подписчиков на канале?</b>\n` +
                `Сейчас: <code>${brand.subsCurrent} / ${brand.subsGoal}</code>\n\n` +
                `✏️ Напиши просто число (например <code>0</code>, <code>18</code> или <code>100</code> — при <code>100</code> цель сама станет <b>200</b>), и я сразу запущу монтаж:`,
              { parse_mode: 'HTML', reply_markup: kb }
            )
            .catch(() => {});
          return;
        }
        if (mode === 'noprog') {
          updateMovieBrandConfig({ progressEnabled: false }, chatId);
          await ctx.answerCallbackQuery({ text: '🚀 Запускаю без прогресс-бара' });
          await executePendingMovieRender(ctx, '🎬 Монтаж без прогресс-бара.');
        } else {
          const curBrand = updateMovieBrandConfig({ progressEnabled: true }, chatId);
          await ctx.answerCallbackQuery({ text: `🚀 Запускаю (${curBrand.subsCurrent}/${curBrand.subsGoal})` });
          await executePendingMovieRender(
            ctx,
            `📊 Прогресс-бар: <code>${curBrand.subsCurrent} / ${curBrand.subsGoal}</code>`
          );
        }
        return;
      }

      if (sub === 'progress') {
        const scope = parts[2] || 'menu';
        const itemId = scope === 'item' ? Number.parseInt(parts[3], 10) : null;
        if (scope === 'off') {
          const offItemId = parts[3] ? Number.parseInt(parts[3], 10) : null;
          updateMovieBrandConfig({ progressEnabled: false }, chatId);
          pendingProgressInput.delete(chatId);
          await ctx.answerCallbackQuery({ text: '📊 Прогресс-бар выключен' });
          await ctx.reply('📊 Прогресс-бар внизу фильмов <b>выключен</b>.', { parse_mode: 'HTML' });
          if (offItemId) await rerenderMovieItemInPlace(ctx, offItemId);
          return;
        }
        const brand = getMovieBrandConfig(chatId);
        clearUserPendingStates(chatId, { keepMovieRender: true });
        pendingProgressInput.set(chatId, { itemId });
        const kb = new InlineKeyboard().text(
          '❌ Выключить прогресс-бар',
          itemId ? `movie:progress:off:${itemId}` : 'movie:progress:off'
        );
        await ctx.answerCallbackQuery({ text: '📊 Введи количество подписчиков' });
        await ctx.reply(
          `📊 <b>Прогресс-бар KINO RISK</b>\n` +
            `Сейчас: <code>${brand.subsCurrent} / ${brand.subsGoal}</code> (${brand.progressEnabled ? 'вкл' : 'выкл'})\n\n` +
            `Напиши числом, <b>сколько сейчас подписчиков на канале</b> (например: <code>0</code>, <code>18</code> или <code>100</code>).\n` +
            `💡 Если напишешь <code>100</code> — цель автоматически поднимется до <b>200</b>!`,
          { parse_mode: 'HTML', reply_markup: kb }
        );
        return;
      }

      if (sub === 'cover') {
        const scope = parts[2] || 'menu';
        const itemId = scope === 'item' ? Number.parseInt(parts[3], 10) : null;
        if (scope === 'auto') {
          const targetId = parts[3] ? Number.parseInt(parts[3], 10) : null;
          updateMovieBrandConfig({ coverEnabled: true, customCoverPath: '' }, chatId);
          pendingCoverUpload.delete(chatId);
          await ctx.answerCallbackQuery({ text: '🖼 Авто-обложка KINO RISK включена' });
          await ctx.reply('🖼 <b>Авто-обложка KINO RISK включена</b> (ставится в начало видео на 0.25с для сетки профиля).', {
            parse_mode: 'HTML',
          });
          if (targetId) await rerenderMovieItemInPlace(ctx, targetId);
          return;
        }
        if (scope === 'upload') {
          const targetId = parts[3] ? Number.parseInt(parts[3], 10) : null;
          clearUserPendingStates(chatId);
          pendingCoverUpload.set(chatId, { itemId: targetId });
          await ctx.answerCallbackQuery({ text: '📤 Отправь картинку обложки' });
          await ctx.reply('📤 Отправь сюда <b>картинку индивидуальной обложки</b> (фото или PNG/JPG) — я поставлю её на начало фильма!');
          return;
        }
        if (scope === 'off') {
          const targetId = parts[3] ? Number.parseInt(parts[3], 10) : null;
          updateMovieBrandConfig({ coverEnabled: false }, chatId);
          pendingCoverUpload.delete(chatId);
          await ctx.answerCallbackQuery({ text: '🖼 Обложка выключена' });
          await ctx.reply('🖼 Индивидуальная обложка в начале фильма <b>выключена</b>.', { parse_mode: 'HTML' });
          if (targetId) await rerenderMovieItemInPlace(ctx, targetId);
          return;
        }
        const suffix = itemId ? `:${itemId}` : '';
        const kb = new InlineKeyboard()
          .text('✅ Авто-обложка KINO RISK', `movie:cover:auto${suffix}`)
          .row()
          .text('📤 Загрузить свою обложку', `movie:cover:upload${suffix}`)
          .row()
          .text('❌ Выключить обложку', `movie:cover:off${suffix}`);
        await ctx.answerCallbackQuery();
        await ctx.reply(
          '🖼 <b>Обложка в начале фильма (для сетки профиля)</b>\n\n' +
            'Выбери вариант:\n' +
            '• <b>Авто-обложка KINO RISK</b> — бот сам собирает фирменную обложку из яркого кадра фильма + логотип и заголовок\n' +
            '• <b>Загрузить свою</b> — скидываешь свою картинку по теме фильма',
          { parse_mode: 'HTML', reply_markup: kb }
        );
        return;
      }

      if (sub === 'pos' || sub === 'nextbnr') {
        const itemId = Number.parseInt(parts[2], 10);
        const item = getItemById(itemId);
        if (!item || !item.raw_path || !fs.existsSync(item.raw_path)) {
          await ctx.answerCallbackQuery({ text: '❌ Исходник фильма не найден на диске', show_alert: true });
          return;
        }

        const banners = listAvailableMovieBanners(chatId);
        let nextBannerPath = null;
        if (sub === 'nextbnr') {
          const curIdx = banners.findIndex((p) => path.basename(p) === item.banner_used);
          const nextIdx = banners.length > 0 ? (curIdx + 1) % banners.length : 0;
          nextBannerPath = banners[nextIdx] || null;
        } else if (item.banner_used) {
          nextBannerPath = banners.find((p) => path.basename(p) === item.banner_used) || null;
        }

        const targetPos = sub === 'pos' ? (parts[3] || 'top') : null;
        await ctx.answerCallbackQuery({
          text: sub === 'nextbnr' ? '🔄 Меняю баннер...' : targetPos === 'bottom' ? '⬇️ Спускаю баннер вниз...' : '⬆️ Переношу баннер наверх...',
        });
        await rerenderMovieItemInPlace(ctx, item.id, { targetPos, bannerPath: nextBannerPath });
        return;
      }
    }

    // Step-by-step wizard callbacks (Instagram/TikTok & YouTube)
    if (parts[0] === 'wiz') {
      // Instagram / TikTok: Step 1 (category picked: memes vs sketches) -> Step 2
      if (parts[1] === 'igtt' && parts[2] === 'cat') {
        const cat = parts[3] || 'memes';
        await ctx.answerCallbackQuery();
        if (cat === 'memes') {
          const kb = new InlineKeyboard()
            .text('📸 Instagram доноры', 'wiz:go:memes_ig:triple_circle:playerok_auto')
            .text('🎵 TikTok мемы', 'wiz:go:memes_tt:triple_circle:playerok_auto')
            .row()
            .text('▶️ YouTube мемы', 'wiz:go:memes_yt:triple_circle:playerok_auto')
            .text('📱 Telegram паблики', 'wiz:go:memes_tg:triple_circle:playerok_auto')
            .row()
            .text('🔥 Топ мемы везде', 'wiz:go:memes_all:triple_circle:playerok_auto');
          await ctx
            .editMessageText(
              '😂 <b>Мемы под кружок (⚪ Круг + Playerok)</b>\n\n<b>Шаг 2 из 3:</b> Откуда берём мем?',
              { parse_mode: 'HTML', reply_markup: kb }
            )
            .catch(() => {});
          return;
        }

        // cat === 'sketches' -> pick template (all sketches enforce >=12.5s for midroll Playerok!)
        const kb = new InlineKeyboard()
          .text('⚪ Круг с фоном профиля', 'wiz:go:sketches_all:triple_circle:playerok_auto')
          .row()
          .text('⬜ Квадрат (2 человека / субтитры)', 'wiz:go:sketches_all:triple_square:playerok_auto')
          .row()
          .text('🎭 Чистый 9:16', 'wiz:go:sketches_all:sketch_clean:playerok_auto');
        await ctx
          .editMessageText(
            '🎭 <b>Скетчи / Жиза</b>\n\n<b>Шаг 2 из 3:</b> Выбери шаблон:',
            { parse_mode: 'HTML', reply_markup: kb }
          )
          .catch(() => {});
        return;
      }

      // Instagram / TikTok: direct source picked (e.g. admin's private local folder) -> Step 2 (pick template)
      if (parts[1] === 'igtt' && parts[2] === 'src') {
        const srcKey = parts[3] || 'all';
        if (srcKey === 'local' && !isAdminChat(ctx.chat.id)) {
          await ctx.answerCallbackQuery({ text: '🔒 Личная папка доступна только администратору' });
          return;
        }
        const kb = new InlineKeyboard()
          .text('⚪ Круг с фоном профиля', `wiz:go:${srcKey}:triple_circle:playerok_auto`)
          .row()
          .text('⬜ Квадрат (субтитры)', `wiz:go:${srcKey}:triple_square:playerok_auto`)
          .row()
          .text('🎭 Чистый 9:16', `wiz:go:${srcKey}:sketch_clean:playerok_auto`);
        await ctx.answerCallbackQuery();
        await ctx
          .editMessageText(
            `📲 <b>Instagram / TikTok</b>\nИсточник: <code>${escapeHtml(resolveSourceFilter(srcKey).label)}</code>\n\n<b>Шаг 2 из 3:</b> Выбери шаблон:`,
            { parse_mode: 'HTML', reply_markup: kb }
          )
          .catch(() => {});
        return;
      }

      // YouTube: Step 1 (format picked) -> Step 2 (full interview: banner + bg/blur)
      if (parts[1] === 'yt' && parts[2] === 'tpl') {
        const tplId = parts[3] || 'yt_reaction';
        const styleSummary = getUserStyleSummary(chatId);
        const bgName = styleSummary.backgroundPreset?.label || (styleSummary.background ? 'Свой файл' : '🌅 Майнкрафт: Закат');
        const blurPct = Number(styleSummary.backgroundBlurPct || 0);
        const hasCustomBnr = Boolean(styleSummary.banners?.length);
        const kb = new InlineKeyboard()
          .text('🏷 Баннер на всё видео (Playerok)', `wiz:yt:bnr:${tplId}:playerok_standard`)
          .row()
          .text('⏸ Мидролл (Playerok)', `wiz:yt:bnr:${tplId}:playerok_midroll`)
          .row();
        if (hasCustomBnr) {
          kb.text('✅ Мой баннер на всё видео', `wiz:yt:bnr:${tplId}:custom_standard`).row();
        }
        kb.text('🚫 Без баннера', `wiz:yt:bnr:${tplId}:none`)
          .text('🎨 Фон / Блюр', 'style:bgmenu');
        await ctx.answerCallbackQuery();
        await ctx
          .editMessageText(
            `▶️ <b>YouTube Shorts — настройка перед запуском</b>\n` +
              `Формат: <code>${escapeHtml(tplId)}</code>\n` +
              `🖼 Фон: <b>${escapeHtml(bgName)}</b> | 🌫 Блюр: <b>${blurPct}%</b>\n\n` +
              `<b>Шаг 2 из 3:</b> Выбери баннер (или сначала настрой фон/блюр):`,
            { parse_mode: 'HTML', reply_markup: kb }
          )
          .catch(() => {});
        return;
      }

      // YouTube: Step 2 (banner picked) -> Step 3 (pick source)
      if (parts[1] === 'yt' && parts[2] === 'bnr') {
        const tplId = parts[3] || 'yt_reaction';
        const offerMode = parts[4] || 'playerok_standard';
        const bnrLabel = formatOfferModeShort(offerMode);
        await ctx.answerCallbackQuery();
        await ctx
          .editMessageText(
            `▶️ <b>YouTube Shorts</b>\nФормат: <code>${escapeHtml(tplId)}</code> | <b>${escapeHtml(bnrLabel)}</b>\n\n<b>Шаг 3 из 3:</b> Откуда берём исходник?`,
            {
              parse_mode: 'HTML',
              reply_markup: buildSourcePickerKeyboard(`wiz:ytgo:${tplId}:${offerMode}`, isAdminChat(ctx.chat.id)),
            }
          )
          .catch(() => {});
        return;
      }

      // Step: choose Default Playerok banner vs Custom user banner (JPEG/PNG/MP4)
      if (parts[1] === 'bnrpick') {
        const srcKey = parts[2] || 'all';
        const tplId = parts[3] || 'triple_circle';
        const modeKind = parts[4] === 'midroll' ? 'midroll' : 'standard';
        const defaultOffer = modeKind === 'midroll' ? 'playerok_midroll' : 'playerok_standard';
        const customOffer = modeKind === 'midroll' ? 'custom_midroll' : 'custom_standard';
        const summary = getUserStyleSummary(chatId);
        const existingBnr = summary.banners?.length ? path.basename(summary.banners[summary.banners.length - 1]) : null;

        const kb = new InlineKeyboard()
          .text('🎮 Баннер по умолчанию (Playerok)', `wiz:run:${srcKey}:${tplId}:${defaultOffer}`)
          .row();
        if (existingBnr) {
          kb.text(`✅ Мой баннер (${existingBnr.slice(0, 18)})`, `wiz:run:${srcKey}:${tplId}:${customOffer}`).row();
        }
        kb.text('📤 Свой баннер (загрузить JPG / MP4)', `wiz:custombnr:${srcKey}:${tplId}:${customOffer}`);

        await ctx.answerCallbackQuery().catch(() => {});
        await ctx
          .editMessageText(
            `🏷 <b>Выбери баннер (${modeKind === 'midroll' ? '⏸ Мидролл' : '🏷 На всё видео'}):</b>\n\n` +
              `• <b>По умолчанию (Playerok)</b> — стандартный баннер Playerok\n` +
              `• <b>Свой баннер</b> — загрузи свой <code>JPG / PNG / MP4</code>, и он поставится вместо Playerok`,
            { parse_mode: 'HTML', reply_markup: kb }
          )
          .catch(() => {});
        return;
      }

      if (parts[1] === 'custombnr') {
        const srcKey = parts[2] || 'all';
        const tplId = parts[3] || 'triple_circle';
        const offerMode = parts[4] || 'custom_standard';
        clearUserPendingStates(chatId);
        pendingUploads.set(chatId, 'banner');
        pendingCustomBannerRun.set(chatId, { srcKey, tplId, offerMode });
        setSetting(`user_offer_mode_${styleKey(chatId)}`, offerMode);
        await ctx.answerCallbackQuery({ text: '📤 Жду файл баннера (JPG / PNG / MP4)' }).catch(() => {});
        await ctx
          .editMessageText(
            '📤 <b>Загрузи свой баннер (JPEG, PNG или MP4)</b> сюда в чат.\n\n' +
              'Я сохраню его для твоего аккаунта и <b>сразу запущу монтаж</b> с ним вместо Playerok!',
            { parse_mode: 'HTML' }
          )
          .catch(() => {});
        return;
      }

      if (parts[1] === 'offerpick') {
        const prefix = `wiz:bnrpick:${parts[2]}:${parts[3]}`;
        await ctx.answerCallbackQuery().catch(() => {});
        await ctx
          .editMessageText(
            '🏷 <b>Как разместить баннер?</b>\n\n⏸ Мидролл — пауза со стоп-кадром и рекламой по центру.\n🏷 Баннер на всё видео — реклама сверху на протяжении ролика.\n\nВыбери вариант:',
            {
              parse_mode: 'HTML',
              reply_markup: new InlineKeyboard()
                .text('🏷 Баннер на всё видео', `${prefix}:standard`)
                .row()
                .text('⏸ Мидролл', `${prefix}:midroll`),
            }
          )
          .catch(() => {});
        return;
      }

      // Execute final render (IG/TT or YouTube)
      if (parts[1] === 'go' || parts[1] === 'run' || parts[1] === 'ytgo') {
        if (parts[1] === 'go' && parts[4] === 'playerok_auto') {
          const savedOffer = getSavedUserOfferMode(chatId);
          const savedLabel = formatOfferModeShort(savedOffer);
          await ctx.answerCallbackQuery().catch(() => {});
          await ctx
            .editMessageText(
              `🚀 <b>Быстрый запуск</b>\nТекущий режим баннера: <b>${escapeHtml(savedLabel)}</b>\n\nЖми «Запустить» или смени формат/баннер:`,
              {
                parse_mode: 'HTML',
                reply_markup: new InlineKeyboard()
                  .text(`🚀 Запустить (${savedLabel.slice(0, 26)})`, `wiz:run:${parts[2]}:${parts[3]}:${savedOffer}`)
                  .row()
                  .text('⚙️ Сменить баннер / мидролл', `wiz:offerpick:${parts[2]}:${parts[3]}`),
              }
            )
            .catch(() => {});
          return;
        }
        const isYt = parts[1] === 'ytgo';
        const tplId = isYt ? parts[2] : parts[3];
        const offerMode = isYt ? parts[3] : parts[4];
        const srcKey = isYt ? parts[4] : parts[2];
        if (!isYt && ['playerok_standard', 'playerok_midroll', 'custom_standard', 'custom_midroll'].includes(offerMode)) {
          setSetting(`user_offer_mode_${styleKey(chatId)}`, offerMode);
        }
        if (srcKey === 'local' && !isAdminChat(ctx.chat.id)) {
          await ctx.answerCallbackQuery({ text: '🔒 Личная папка доступна только администратору' }).catch(() => {});
          return;
        }
        const { onlyTypes, categoryFilter, label } = resolveSourceFilter(srcKey);
        const bnrTag =
          offerMode === 'none'
            ? 'без баннера'
            : offerMode === 'youtube_banner'
              ? 'YT-баннер'
              : offerMode === 'playerok_midroll'
                ? 'Playerok мидролл'
                : offerMode === 'custom_midroll'
                  ? 'Свой баннер (мидролл)'
                  : offerMode === 'custom_standard'
                    ? 'Свой баннер на всё видео'
                    : 'Playerok на всё видео';

        await ctx.answerCallbackQuery({ text: '🚀 Запускаю сбор и монтаж!' }).catch(() => {});
        await ctx
          .editMessageText(
            `🚀 Собираю ролик: <b>${escapeHtml(label)}</b> → <code>${escapeHtml(tplId)}</code> (${bnrTag})`,
            { parse_mode: 'HTML' }
          )
          .catch(() => {});

        runViralPickup(ctx, {
          count: 1,
          onlyTypes,
          categoryFilter,
          templateOverride: tplId,
          offerMode,
          label: `${label} / ${tplId} / ${bnrTag}`,
        }).catch((err) => {
          console.error('[bot] runViralPickup error:', err.message);
        });
        return;
      }
    }

    if (parts[0] === 'queue') {
      const sub = parts[1];
      if (sub === 'open') {
        const itemId = Number.parseInt(parts[2], 10);
        const item = getItemById(itemId);
        if (!item || (!isAdminChat(chatId) && String(item.assigned_to) !== chatId)) {
          await ctx.answerCallbackQuery({ text: '❌ Ролик не найден', show_alert: true }).catch(() => {});
          return;
        }
        const filePath =
          (item.rendered_path && fs.existsSync(item.rendered_path) && item.rendered_path) ||
          (item.approved_path && fs.existsSync(item.approved_path) && item.approved_path) ||
          '';
        if (!filePath) {
          await ctx.answerCallbackQuery({ text: '❌ Файл ролика удалён с диска', show_alert: true }).catch(() => {});
          return;
        }
        await ctx.answerCallbackQuery({ text: `📤 Отправляю #${itemId}...` }).catch(() => {});
        await sendItemForModeration(ctx.chat.id, { ...item, rendered_path: filePath }, { skipAdminNotify: true });
        return;
      }
      if (sub === 'clear') {
        if (parts[2] !== (getActiveProfileId(chatId) || 'main')) {
          await ctx.answerCallbackQuery({text:'Открой очередь текущего профиля заново.'});
          return;
        }
        const pending = getPendingItems(50, chatId, getActiveProfileId(chatId));
        for (const it of pending) {
          updateItem(it.id, { status: 'archived' });
        }
        await ctx.answerCallbackQuery({ text: `🧹 Очищено: ${pending.length}` }).catch(() => {});
        await ctx.editMessageText(`🧹 Очередь очищена (${pending.length} роликов убрано в архив).`).catch(() => {});
        return;
      }
    }

    // Daily channel publish tracker & inline Plan settings
    if (parts[0] === 'plan') {
      const sub = parts[1];
      const admin = isAdminChat(chatId);
      if (sub === 'pub') {
        const chId = Number.parseInt(parts[2], 10);
        if (chId) {
          logPublish({ channelId: chId });
          const payload = buildDailyPlanPayload(admin);
          await ctx.answerCallbackQuery({ text: '✅ +1 выкладка отмечена!' }).catch(() => {});
          await ctx
            .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
            .catch(() => {});
        }
        return;
      }
      if (sub === 'refresh' || sub === 'back') {
        const payload = buildDailyPlanPayload(admin);
        await ctx.answerCallbackQuery({ text: '🔄 Обновлено' }).catch(() => {});
        await ctx
          .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
          .catch(() => {});
        return;
      }
      // Strictly admin-only plan editing (prevent team members from deleting/modifying CRM channels!)
      if (!admin) {
        await ctx.answerCallbackQuery({ text: '🔒 Настройка плана доступна только администратору', show_alert: true });
        return;
      }
      if (sub === 'cfg') {
        const payload = buildDailyPlanConfigPayload();
        await ctx.answerCallbackQuery().catch(() => {});
        await ctx
          .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
          .catch(() => {});
        return;
      }
      if (sub === 'add') {
        clearUserPendingStates(chatId);
        pendingPlanAdd.add(chatId);
        await ctx.answerCallbackQuery({ text: '➕ Введи название канала' }).catch(() => {});
        await ctx.reply(
          '➕ <b>Добавление канала в план</b>\n\n' +
            'Напиши в формате: <code>Название | Площадка | Цель</code>\n' +
            'Пример: <code>KINO RISK | TT | 3</code> или <code>AllanDeMont | IG | 5</code>\n' +
            '(Можно просто написать название — по умолчанию станет TT, 3/день.)',
          { parse_mode: 'HTML' }
        );
        return;
      }
      if (sub === 'goal') {
        const chId = Number.parseInt(parts[2], 10);
        const chs = listChannelsWithTodayProgress();
        const ch = chs.find((c) => c.id === chId);
        if (ch) {
          const nextGoal = ch.daily_goal >= 5 ? 1 : ch.daily_goal + 1;
          updateChannel(chId, { daily_goal: nextGoal });
          await ctx.answerCallbackQuery({ text: `🎯 Новая цель: ${nextGoal}/день` }).catch(() => {});
          const payload = buildDailyPlanConfigPayload();
          await ctx
            .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
            .catch(() => {});
        }
        return;
      }
      if (sub === 'undo') {
        const chId = Number.parseInt(parts[2], 10);
        if (chId) {
          undoLastPublishToday(chId);
          await ctx.answerCallbackQuery({ text: '↩️ -1 выкладка отменена' }).catch(() => {});
          const payload = buildDailyPlanConfigPayload();
          await ctx
            .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
            .catch(() => {});
        }
        return;
      }
      if (sub === 'del') {
        const chId = Number.parseInt(parts[2], 10);
        if (chId) {
          deleteChannel(chId);
          await ctx.answerCallbackQuery({ text: '🗑 Канал удалён из плана' }).catch(() => {});
          const payload = buildDailyPlanConfigPayload();
          await ctx
            .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
            .catch(() => {});
        }
        return;
      }
    }

    // Admin 1-tap preview of any user's generated video (from notifications & /get)
    if (parts[0] === 'admin' && parts[1] === 'view') {
      if (!isAdminChat(chatId)) {
        await ctx.answerCallbackQuery({ text: 'Только для администратора' });
        return;
      }
      const itemId = Number.parseInt(parts[2], 10);
      const item = itemId ? getItemById(itemId) : null;
      const filePath =
        (item?.rendered_path && fs.existsSync(item.rendered_path) && item.rendered_path) ||
        (item?.approved_path && fs.existsSync(item.approved_path) && item.approved_path) ||
        '';
      if (!item || !filePath) {
        await ctx.answerCallbackQuery({ text: `❌ Ролик #${itemId} не найден на диске`, show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: `📤 Отправляю ролик #${itemId}...` });
      try {
        await sendItemForModeration(ctx.chat.id, { ...item, rendered_path: filePath }, { skipAdminNotify: true });
      } catch (err) {
        await ctx.reply(`❌ Не удалось отправить ролик #${itemId}: ${err.message}`);
      }
      return;
    }

    // Admin quota refill (+10 videos)
    if (parts[0] === 'quota' && parts[1] === 'add10') {
      if (!isAdminChat(chatId)) {
        await ctx.answerCallbackQuery({ text: 'Только для администратора', show_alert: true });
        return;
      }
      const targetId = parts[2];
      if (!targetId) return;
      const updatedQ = addUserVideoQuota(targetId, 10);
      const allowed = getAllowedUsers();
      const who = allowed[targetId] || `ID ${targetId}`;
      await ctx.answerCallbackQuery({ text: `✅ +10 видео добавлено (${updatedQ.used}/${updatedQ.limit})` });
      await ctx
        .editMessageText(
          `✅ <b>Лимит увеличен на +10!</b>\n\n` +
            `👤 Пользователь: <b>${escapeHtml(who)}</b> (<code>${escapeHtml(targetId)}</code>)\n` +
            `📊 Новый лимит: <b>${updatedQ.used} / ${updatedQ.limit}</b> (осталось: ${updatedQ.remaining})`,
          { parse_mode: 'HTML' }
        )
        .catch(() => {});
      await bot.api
        .sendMessage(
          targetId,
          `✅ <b>Администратор увеличил ваш лимит на +10 видео!</b>\n📊 Доступно ещё: <b>${updatedQ.remaining}</b> (лимит ${updatedQ.used}/${updatedQ.limit}).`,
          { parse_mode: 'HTML' }
        )
        .catch(() => {});
      return;
    }

    // Admin access approval / revoke
    if (parts[0] === 'access') {
      if (!isAdminChat(chatId)) {
        await ctx.answerCallbackQuery({ text: 'Только для администратора', show_alert: true });
        return;
      }
      const action = parts[1];
      const targetId = parts[2];
      const targetName = parts.slice(3).join(':') || targetId;

      if (action === 'allow') {
        addAllowedUser(targetId, targetName);
        await ctx.answerCallbackQuery({ text: `✅ Доступ выдан: ${targetName}` });
        await ctx.editMessageText(`✅ Доступ выдан пользователю <b>${escapeHtml(targetName)}</b> (<code>${targetId}</code>).`, {
          parse_mode: 'HTML',
        });
        await bot.api
          .sendMessage(
            targetId,
            '✅ <b>Вам открыт доступ к боту TRAFFIC WORK!</b>\n\n' +
              'Перед началом советую сразу выбрать <b>свой динамический фон</b> (10 видео на выбор) и силу размытия — чтобы ваши ролики уникально выделялись в ленте:',
            {
              parse_mode: 'HTML',
              reply_markup: new InlineKeyboard().text('🖼 Выбрать свой фон (10 видео)', 'style:bgmenu'),
            }
          )
          .catch(() => {});
        return;
      }
      if (action === 'deny') {
        await ctx.answerCallbackQuery({ text: '❌ Отклонено' });
        await ctx.editMessageText(`❌ Запрос доступа от <code>${targetId}</code> отклонён.`, { parse_mode: 'HTML' });
        return;
      }
      if (action === 'revoke') {
        removeAllowedUser(targetId);
        await ctx.answerCallbackQuery({ text: 'Доступ отозван' });
        await ctx.editMessageText(`🚫 Доступ для <code>${targetId}</code> отозван.`, { parse_mode: 'HTML' });
        return;
      }
    }

    // Personal style actions
    if (parts[0] === 'style') {
      profileInput.delete(chatId);
      if (activeRuns.has(chatId) && !['home','position','bgmenu','blurmenu','tplmenu'].includes(parts[1])) {
        await ctx.answerCallbackQuery({ text: 'Дождись окончания монтажа или нажми «Стоп».' });
        return;
      }
      if (parts[1] === 'tmm' && ['on','off'].includes(parts[2])) {
        const enabled = parts[2] === 'on';
        setTmmEnabled(chatId, enabled);
        await ctx.answerCallbackQuery({ text: enabled ? 'Три версии TMM включены' : 'Три версии TMM выключены' });
        return showMyStyle(ctx);
      }
      if (parts[1] === 'rings' && ['on', 'off'].includes(parts[2])) {
        const enabled = parts[2] === 'on';
        setRingsEnabled(chatId, enabled);
        await ctx.answerCallbackQuery({ text: enabled ? 'Кольца включены' : 'Кольца выключены' });
        return showMyStyle(ctx);
      }
      if (parts[1] === 'position') {
        const id = getActiveProfileId(chatId) || 'main';
        await ctx.answerCallbackQuery();
        await ctx.reply(`💬 Где поставить надпись в профиле «${profileName(chatId)}»?\n\nТекст бот придумает для каждого ролика. Постоянный баннер займёт свободное место. Мидролл останется отдельной вставкой.`, {
          reply_markup: new InlineKeyboard()
            .text('1 · Под кружком, баннер над ним', 'style:hook:between:' + id).row()
            .text('2 · Над кружком, баннер под ним', 'style:hook:top:' + id).row()
            .text('← К пресету', 'style:home'),
        });
        return;
      }
      if (parts[1] === 'hook') {
        if (parts[3] !== (getActiveProfileId(chatId) || 'main')) {
          await ctx.answerCallbackQuery({text:'Сначала выбери нужный профиль.'});
          return;
        }
        setHookPosition(chatId, parts[2]);
        await ctx.answerCallbackQuery({text:'Положение сохранено'});
        return showMyStyle(ctx);
      }
      if (parts[1] === 'home') {
        await ctx.answerCallbackQuery().catch(() => {});
        await showMyStyle(ctx);
        return;
      }
      if (parts[1] === 'bgmenu') {
        const summary = getUserStyleSummary(chatId);
        const galleryPath = path.join(PATHS.assets, 'backgrounds', 'gallery_10.png');
        await ctx.answerCallbackQuery().catch(() => {});
        const captionText =
          `🖼 <b>Выбери фон для «${escapeHtml(profileName(chatId))}»</b>\n\n` +
          'После выбора сразу задашь силу блюра от <b>0%</b> до <b>100%</b>. Все видео-фоны автоматически зацикливаются под длину ролика!';
        if (fs.existsSync(galleryPath)) {
          await ctx.replyWithPhoto(new InputFile(galleryPath), {
            caption: captionText,
            parse_mode: 'HTML',
            reply_markup: bindPreset(chatId, buildBackgroundPickerKeyboard(summary.backgroundPreset?.id || '')),
          });
        } else {
          await ctx
            .editMessageText(captionText, {
              parse_mode: 'HTML',
              reply_markup: bindPreset(chatId, buildBackgroundPickerKeyboard(summary.backgroundPreset?.id || '')),
            })
            .catch(() => {});
        }
        return;
      }
      if (parts[1] === 'setbg') {
        const presetId = parts[2] || '';
        const found = BUILTIN_BACKGROUNDS.find((b) => b.id === presetId);
        if (!found) {
          await ctx.answerCallbackQuery({ text: 'Фон не найден' }).catch(() => {});
          return;
        }
        setUserBackgroundPreset(chatId, presetId);
        const curBlur = getUserBackgroundBlur(chatId);
        await ctx.answerCallbackQuery({ text: `✅ Фон: ${found.label}` }).catch(() => {});
        await ctx
          .reply(
            `✅ Выбран фон: <b>${escapeHtml(found.label)}</b>\n\n` +
              `🌫 <b>Насколько сильно замылить (заблюрить) этот фон?</b>`,
            {
              parse_mode: 'HTML',
              reply_markup: bindPreset(chatId, buildBackgroundBlurKeyboard(curBlur)),
            }
          )
          .catch(() => {});
        return;
      }
      if (parts[1] === 'blurmenu') {
        const curBlur = getUserBackgroundBlur(chatId);
        await ctx.answerCallbackQuery().catch(() => {});
        await ctx
          .editMessageText(
            `🌫 <b>Сила размытия (блюра) фона</b>\nСейчас: <b>${curBlur}%</b>\n\nВыбери нужную степень замыливания:`,
            {
              parse_mode: 'HTML',
              reply_markup: bindPreset(chatId, buildBackgroundBlurKeyboard(curBlur)),
            }
          )
          .catch(() => {});
        return;
      }
      if (parts[1] === 'setblur') {
        const pct = setUserBackgroundBlur(chatId, parts[2] || '0');
        await ctx.answerCallbackQuery({ text: `🌫 Блюр фона: ${pct}%` }).catch(() => {});
        await showMyStyle(ctx);
        return;
      }
      if (parts[1] === 'upload') {
        const kind = parts[2];
        pendingUploads.set(chatId, kind);
        await ctx.answerCallbackQuery();
        await ctx.reply(
          kind === 'bg'
            ? '🖼 Отправьте картинку (PNG/JPG) или видео (MP4) для вашего фона 9:16:'
            : '🏷 Отправьте ваш баннер (PNG с прозрачностью лучше как «Файл/Документ», либо JPG/GIF/MP4):'
        );
        return;
      }
      if (parts[1] === 'tplmenu') {
        await ctx.answerCallbackQuery();
        await ctx.editMessageReplyMarkup({
          reply_markup: bindPreset(chatId, buildUserTemplatePickerKeyboard(getUserTemplate(chatId))),
        });
        return;
      }
      if (parts[1] === 'settpl') {
        const tplId = parts[2] || '';
        setUserTemplate(chatId, tplId);
        await ctx.answerCallbackQuery({ text: tplId ? `Шаблон: ${tplId}` : 'Шаблон: Авто' });
        await showMyStyle(ctx);
        return;
      }
      if (parts[1] === 'reset') {
        clearUserStyle(chatId);
        await ctx.answerCallbackQuery({ text: '♻️ Стиль сброшен к общему' });
        await showMyStyle(ctx);
        return;
      }
    }

    // Private per-user Autopost (Upload-Post) callbacks
    if (parts[0] === 'ap') {
      const sub = parts[1];
      if (sub === 'setkey') {
        clearUserPendingStates(chatId);
        pendingAutopostInput.set(chatId, 'apikey');
        await ctx.answerCallbackQuery({ text: '🔑 Отправь API-ключ в чат' }).catch(() => {});
        await ctx.reply(
          '🔑 <b>Отправь свой API-ключ из Upload-Post</b> прямо сюда в чат.\n\n' +
            'Я сохраню его приватно только для твоего аккаунта и сразу удалю твоё сообщение.',
          { parse_mode: 'HTML' }
        );
        return;
      }
      if (sub === 'setprofile') {
        clearUserPendingStates(chatId);
        pendingAutopostInput.set(chatId, 'profile');
        await ctx.answerCallbackQuery({ text: '👤 Напиши имя профиля' }).catch(() => {});
        await ctx.reply(
          '👤 Напиши <b>имя профиля (User)</b> из Upload-Post (по умолчанию там <code>default</code>):',
          { parse_mode: 'HTML' }
        );
        return;
      }
      // Older messages still contain the former RU/JP switch.
      if (sub === 'igcap' || sub === 'tmm') {
        let text = 'Для Reels используется только японское описание';
        if (sub === 'tmm' && canUseFirstComment(chatId) && ['on', 'off'].includes(parts[2])) {
          const enabled = parts[2] === 'on';
          updateUserAutopostConfig(chatId, { igTmmComment: enabled });
          text = enabled ? 'Комментарий TMM включён для Instagram' : 'Комментарий TMM выключен';
        }
        const payload = buildAutopostMenuPayload(chatId);
        await ctx.answerCallbackQuery({ text }).catch(() => {});
        await ctx.editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup }).catch(() => {});
        return;
      }
      if (sub === 'plat') {
        const plat = parts[2];
        if (['youtube', 'instagram', 'tiktok'].includes(plat)) {
          const cfg = getUserAutopostConfig(chatId);
          const set = new Set(cfg.platforms);
          if (set.has(plat) && set.size > 1) set.delete(plat);
          else set.add(plat);
          updateUserAutopostConfig(chatId, { platforms: [...set] });
          const payload = buildAutopostMenuPayload(chatId);
          await ctx.answerCallbackQuery({ text: `Обновлено: ${[...set].join(', ')}` }).catch(() => {});
          await ctx
            .editMessageText(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })
            .catch(() => {});
        }
        return;
      }
      if (sub === 'cancel') {
        if (confirmations.get(chatId)?.token === parts[2]) confirmations.delete(chatId);
        await ctx.answerCallbackQuery();
        return ctx.editMessageText('Подтверждение закрыто.').catch(()=>{});
      }
      if (sub === 'pub' || sub === 'confirm') {
        const targetId = Number.parseInt(parts[2], 10);
        const targetItem = getItemById(targetId);
        if (!targetItem) {
          await ctx.answerCallbackQuery({ text: 'Ролик не найден в базе', show_alert: true }).catch(() => {});
          return;
        }
        if (targetItem.assigned_to && String(targetItem.assigned_to) !== chatId && !isAdminChat(chatId)) {
          await ctx.answerCallbackQuery({ text: 'Это ролик другого участника', show_alert: true }).catch(() => {});
          return;
        }
        if (targetItem.assigned_to === chatId && (targetItem.profile_id || '') !== getActiveProfileId(chatId)) {
          return ctx.answerCallbackQuery({text:'Открой профиль этого ролика перед публикацией.',show_alert:true});
        }
        if (restrictedTmmMedia(targetItem, chatId)) {
          await ctx.answerCallbackQuery();
          return offerCleanPack(targetItem, chatId);
        }
        if (!isUserAutopostReady(chatId)) {
          await ctx.answerCallbackQuery({ text: 'Сначала настрой Автопостинг', show_alert: true }).catch(() => {});
          const payload = buildAutopostMenuPayload(chatId);
          await ctx.reply(payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
          return;
        }
        const choice = Number(parts[3]);
        const version = approvedVersions(targetItem)[choice - 1];
        if ((usesTmm(targetItem) || parts[3]) && !version) {
          return ctx.answerCallbackQuery({text:'Сначала одобри монтаж и выбери одну из трёх версий.',show_alert:true});
        }
        const videoFile = version ? (fs.existsSync(version.path) && version.path) :
          (targetItem.approved_path && fs.existsSync(targetItem.approved_path) && targetItem.approved_path) ||
          (targetItem.rendered_path && fs.existsSync(targetItem.rendered_path) && targetItem.rendered_path);
        if (!videoFile) {
          await ctx.answerCallbackQuery({ text: 'Файл ролика уже удалён с диска', show_alert: true }).catch(() => {});
          return;
        }
        if (outdatedStandard(targetItem)) {
          await ctx.answerCallbackQuery({text:'Старый баннер. Обнови Playerok перед публикацией.'});
          return ctx.reply('Пересобрать ролик #'+targetId+' с новым баннером?',{reply_markup:new InlineKeyboard().text('🔄 Обновить Playerok','mod:offer:'+targetId+':playerok_standard')});
        }
        const cfg = getUserAutopostConfig(chatId);
        const fingerprint=JSON.stringify([targetId,choice||0,videoFile,fs.statSync(videoFile).mtimeMs,cfg,ctx.from.id,getActiveProfileId(chatId)]);
        if (sub === 'pub') {
          const token=crypto.randomUUID().slice(0,12);
          confirmations.set(chatId,{token,fingerprint,until:Date.now()+300000});
          await ctx.answerCallbackQuery();
          return ctx.reply('Проверка перед публикацией через Upload-Post\n\nРолик #'+targetId+' · '+(version?.label || 'Один монтаж')+
            '\nПлощадки — '+cfg.platforms.join(', ')+'\nПрофиль — '+cfg.profile+
            (cfg.platforms.includes('instagram')?'\nОписание — '+instagramCaption(targetItem)+(cfg.igTmmComment?'\nКомментарий — '+TMM_COMMENT:''):'')+
            '\n\nПока ничего не отправлено. Подтверждение действует 5 минут.',
            {reply_markup:new InlineKeyboard().text('🚀 Подтверждаю публикацию','ap:confirm:'+targetId+':'+(parts[3]||'')+':'+token).row().text('Отмена','ap:cancel:'+token)});
        }
        const pending = confirmations.get(chatId);
        if (!pending || pending.token!==parts[4] || pending.fingerprint!==fingerprint || Date.now()>=pending.until)
          return ctx.answerCallbackQuery({text:'Подтверждение устарело. Выбери ролик заново.',show_alert:true});
        confirmations.delete(chatId);
        await ctx.editMessageReplyMarkup({reply_markup:{inline_keyboard:[]}}).catch(()=>{});
        await ctx.answerCallbackQuery({ text: `🚀 Загружаю в ${cfg.platforms.join(', ')}...` }).catch(() => {});
        const statusMsg = await ctx.reply(
          `🚀 <b>Отправляю ролик #${targetItem.id}</b> на <b>${escapeHtml(cfg.platforms.map((p) => p.toUpperCase()).join(' + '))}</b> (профиль <code>${escapeHtml(cfg.profile)}</code>)...`,
          { parse_mode: 'HTML' }
        );
        try {
          const instagramTitle = instagramCaption(targetItem);
          const tiktokTitle = tiktokCaption(targetItem);
          const youtubeTitle = (targetItem.caption && /[а-яё]{4,}/i.test(targetItem.caption))
            ? `${targetItem.caption.slice(0, 75)} #shorts`
            : 'Досмотри до конца 😂 #shorts #приколы';
          const pubRes = await publishVideoViaUploadPost({
            chatId,
            videoPath: videoFile,
            instagramTitle,
            youtubeTitle,
            tiktokTitle,
          });
          await ctx.api
            .editMessageText(
              ctx.chat.id,
              statusMsg.message_id,
              `📨 <b>Upload-Post принял запрос #${targetItem.id}. Выход поста пока не проверен.</b>\n` +
                `📡 Площадки: <b>${escapeHtml(pubRes.platforms.map((p) => p.toUpperCase()).join(', '))}</b>\n` +
                `👤 Профиль: <code>${escapeHtml(pubRes.profile)}</code>\n` +
                (pubRes.platforms.includes('instagram')
                  ? `🇯🇵 Описание IG\n<code>${escapeHtml(instagramTitle)}</code>` +
                    (cfg.igTmmComment ? '\n💬 Запрошен первый комментарий TMM' : '')
                  : ''),
              { parse_mode: 'HTML' }
            )
            .catch(() => {});
        } catch (err) {
          await ctx.api
            .editMessageText(
              ctx.chat.id,
              statusMsg.message_id,
              `❌ <b>Ошибка автопостинга #${targetItem.id}:</b>\n<code>${escapeHtml(err.message)}</code>`,
              { parse_mode: 'HTML' }
            )
            .catch(() => {});
        }
        return;
      }
    }

    // Admin source toggle
    if (parts[0] === 'src' && parts[1] === 'toggle') {
      if (!isAdminChat(chatId)) {
        await ctx.answerCallbackQuery({ text: 'Только для администратора', show_alert: true });
        return;
      }
      const srcId = parts.slice(2).join(':');
      const updated = toggleSource(srcId);
      if (!updated) {
        await ctx.answerCallbackQuery({ text: 'Источник не найден', show_alert: true });
        return;
      }
      const list = getSources(false);
      await ctx.answerCallbackQuery({
        text: `${updated.enabled ? '🟢 Включён' : '⚪️ Выключен'}: ${updated.id}`,
      });
      await ctx.editMessageReplyMarkup({ reply_markup: buildSourcesKeyboard(list) });
      return;
    }

    if (parts[0] !== 'mod') return;

    const action = parts[1] === 'multiply' ? 'approve' : parts[1];
    const itemId = Number.parseInt(parts[2], 10);
    const item = getItemById(itemId);

    if (!item) {
      await ctx.answerCallbackQuery({ text: 'Ролик не найден в базе', show_alert: true });
      return;
    }

    if (item.assigned_to && String(item.assigned_to) !== chatId &&
        (!isAdminChat(chatId) || getSourceById(item.source_id)?.type === 'instagram')) {
      await ctx.answerCallbackQuery({ text: 'Это ролик другого участника', show_alert: true });
      return;
    }
    if (String(item.assigned_to) === chatId && (item.profile_id || '') !== getActiveProfileId(chatId)) {
      await ctx.answerCallbackQuery({ text: 'Сначала выбери профиль «' + profileName(chatId, item.profile_id || '') + '».', show_alert: true });
      return;
    }
    if (parts[1] === 'multiply' && (!isTmmAllowedChat(chatId) || !usesTmm(item) || !isTmmAllowedChat(item.assigned_to || chatId))) {
      return ctx.answerCallbackQuery({text:'Для этого ролика MULTIPLY ×3 недоступен.',show_alert:true});
    }
    if (tmmJobs.has(itemId)) {
      return ctx.answerCallbackQuery({text:'Три версии уже готовятся.'});
    }
    if (action === 'cleanpack' || restrictedTmmMedia(item, chatId)) {
      if (action === 'cleanpack') return rebuildCleanPack(ctx, item, chatId);
      await ctx.answerCallbackQuery();
      return offerCleanPack(item, chatId);
    }
    if (action === 'next') return startNextTmmVideo(ctx, item, chatId);
    if (['approve','single','download','versions','open'].includes(action) && outdatedStandard(item)) {
      await ctx.answerCallbackQuery({text:'Это старый Playerok. Сначала обнови монтаж.'});
      return ctx.reply('Ролик #' + itemId + ' собран со старым баннером. Нужен новый предпросмотр.',{reply_markup:new InlineKeyboard().text('🔄 Обновить Playerok','mod:offer:'+itemId+':playerok_standard')});
    }
    if (action === 'mov' || action === 'automov') {
      const files=approvedVersions(item);
      if (!isTmmAllowedChat(chatId) || !usesTmm(item) || String(item.assigned_to||chatId)!==chatId)
        return ctx.answerCallbackQuery({text:'Нет доступа TMM.',show_alert:true});
      const preset=movPreset(item);
      const saved=action==='automov' ? JSON.parse(item.render_options||'{}').movProfile : null;
      const d=Number(parts[3]??saved?.d??preset.d),g=Number(parts[4]??saved?.g??preset.g);
      if (!devices[d] || !places[g]) return ctx.answerCallbackQuery({text:'Открой меню заново.'});
      if (action==='mov' && parts.length<6) {
        const menu=movMenu(itemId,d,g,files.length===3);
        await ctx.answerCallbackQuery();
        if(parts.length===3) return ctx.reply(menu.text,{reply_markup:menu.reply_markup});
        return ctx.editMessageText(menu.text,{reply_markup:menu.reply_markup}).catch(()=>{});
      }
      if (parts[5]==='save') {
        setSetting('mov_device_'+preset.key,String(d));
        setSetting('mov_geo_'+preset.key,String(g));
        await ctx.answerCallbackQuery({text:'Профиль сохранён'});
        return ctx.editMessageText('✅ MULTIPLY ×3 · '+devices[d].name+' · '+places[g][0]+(g?' · координаты будут видны получателям':'')+'\nВернись к ролику и нажми ×3.');
      }
      const n=action==='automov'?3:Number(parts[5]);
      if(files.length!==3 || !Number.isInteger(n) || n<0 || n>3)
        return ctx.answerCallbackQuery({text:'Сначала одобри три версии.',show_alert:true});
      const job=deliverMov(ctx,item,n===3?files:[files[n]],d,g)
        .catch(err=>console.error('[MOV]',itemId,err.message)).finally(()=>tmmJobs.delete(itemId));
      tmmJobs.set(itemId,job);
      return ctx.answerCallbackQuery({text:'Отправлю MOV в этот чат.'});
    }
    if (action === 'open') {
      const n=Number(parts[3]);
      const file=tmmSources(ctx,item)[n-1];
      if (!file || (!file.local && !file.cached)) return ctx.answerCallbackQuery({text:'Файл недоступен',show_alert:true});
      await ctx.answerCallbackQuery({text:'Открываю версию '+n});
      const keyboard=new InlineKeyboard()
        .text('📥 Скачать MP4','mod:download:'+itemId+':'+n)
        .text('🚀 Выложить MP4','ap:pub:'+itemId+':'+n+':opened');
      return sendOneTmm(ctx,file,keyboard).catch(()=>ctx.reply('Не удалось открыть видео. Можно скачать MP4 отдельно.',{
        reply_markup:new InlineKeyboard().text('📥 Скачать MP4','mod:download:'+itemId+':'+n)
      }));
    }
    if (action === 'download') {
      const file=approvedVersions(item)[Number(parts[3])-1];
      if (!file || !fs.existsSync(file.path)) return ctx.answerCallbackQuery({text:'Файл недоступен',show_alert:true});
      await ctx.answerCallbackQuery({text:'Отправляю MP4 в этот чат'});
      return ctx.replyWithDocument(new InputFile(file.path),{caption:file.label+' · #'+itemId})
        .catch(()=>ctx.reply('Не удалось отправить файл. Попробуй ещё раз.'));
    }
    if (action === 'versions') {
      if (!approvedVersions(item).length) return ctx.answerCallbackQuery({text:'Сначала одобри монтаж.'});
      await ctx.answerCallbackQuery({text:'Отправляю сохранённые версии…'});
      const delivery=sendTmmVideos(ctx,item)
        .catch(()=>ctx.reply('Ошибка доставки. Открой нужную версию отдельно.',{reply_markup:tmmKeyboard(itemId)}))
        .finally(()=>tmmJobs.delete(itemId));
      tmmJobs.set(itemId,delivery);
      await delivery;
      return;
    }
    if (item.status === 'rejected' || (['approve', 'single', 'reject'].includes(action) && item.status !== 'pending_mod')) {
      await ctx.answerCallbackQuery({ text: 'Решение по этому ролику уже принято.' });
      return;
    }
    if (['approve', 'reject'].includes(action)) {
      const run = activeRuns.get(chatId);
      if (run && run.deliveredId !== item.id) {
        await ctx.answerCallbackQuery({ text: 'Подожди завершения текущего подбора или нажми «Стоп».' });
        return;
      }
    }

    if (action === 'offer') {
      const offerMode = parts[3];
      const savedOptions = JSON.parse(item.render_options || '{}');
      if (!['playerok_midroll', 'playerok_standard'].includes(offerMode) || ['none', 'youtube_banner'].includes(savedOptions.offerMode)) {
        await ctx.answerCallbackQuery({ text: 'Выберите режим рекламы через интервью', show_alert: true });
        return;
      }
      const label = offerMode === 'playerok_midroll' ? 'мидролл' : 'баннер на всё видео';
      await ctx.answerCallbackQuery({ text: `🎬 Готовлю ${label}...` });
      try {
        const updated = await rerenderItem(item.id, null, null, null, offerMode);
        await sendItemForModeration(ctx.chat.id, updated);
        const pickup = lastPickupParams.get(chatId);
        if (pickup) lastPickupParams.set(chatId, { ...pickup, offerMode });
      } catch (err) {
        await ctx.reply(`❌ Не удалось сменить рекламу #${item.id}: ${err.message}`);
      }
      return;
    }

    if (action === 'approve' || action === 'single') {
      if (action === 'approve' && usesTmm(item) && isTmmAllowedChat(item.assigned_to || chatId)) {
        // Keep Telegram polling responsive. Only one FFmpeg job runs at a time.
        const job = approveTmm(ctx, item, chatId)
          .catch(error => console.error('[TMM] Approval failed', item.id, error.message))
          .finally(() => tmmJobs.delete(itemId));
        tmmJobs.set(itemId, job);
        await ctx.answerCallbackQuery({text:'Готовлю три MOV · HEVC. Пришлю по одному файлу.'});
        return;
      }
      try {
        const approved = await approveAndStageForPublish({...item,render_options:JSON.stringify({...JSON.parse(item.render_options || '{}'),tmm:false})});
        const donor = recordDonorDecision(chatId, approved, 'approve');
        await ctx.answerCallbackQuery({ text: '✅ Одобрено одно видео. Публикации не было.' }).catch(() => {});
        await ctx.editMessageCaption({
          caption: buildItemCaption(
            approved,
            '✅ Одобрено одно видео. Оно в этом сообщении.' +
              (donor ? `\n${donor.message}` : '')
          ),
          parse_mode: 'HTML', reply_markup:new InlineKeyboard().text('📤 Настроить публикацию','ap:pub:'+itemId),
        }).catch(() => {});
        if (donor) continuePickup(ctx, donor.options);
      } catch (err) {
        await ctx.answerCallbackQuery({ text: `Ошибка: ${err.message}`, show_alert: true });
      }
      return;
    }

    if (action === 'reject') {
      await discardTmmBase(item);
      if (item.rendered_path && fs.existsSync(item.rendered_path)) {
        try {
          fs.unlinkSync(item.rendered_path);
        } catch {
          // ignore
        }
      }
      const rejected = updateItem(item.id, { status: 'rejected' });
      const donor = recordDonorDecision(chatId, rejected, action);
      await ctx
        .answerCallbackQuery({ text: '🗑 Пропущено — сразу готовлю новый ролик!' })
        .catch(() => {});
      await ctx
        .editMessageCaption({
          caption: buildItemCaption(rejected, '🗑 <b>ПРОПУЩЕНО</b>\n' + (donor?.message || 'Готовлю замену…')),
          parse_mode: 'HTML',
        })
        .catch(() => {});

      const saved = lastPickupParams.get(chatId);
      const fallbackOffer =
        JSON.parse(item.render_options || '{}').offerMode ||
        (item.template_id === 'yt_reaction' ? 'none' : 'playerok_standard');
      const nextOpts = saved
        ? { ...saved, count: 1 }
        : {
            count: 1,
            onlyTypes: null,
            onlySourceIds: null,
            templateOverride: item.template_id || 'triple_circle',
            offerMode: fallbackOffer,
            label: 'все RU-источники',
          };
      continuePickup(ctx, donor?.options || nextOpts);
      return;
    }

    if (action === 'tplmenu') {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({
        reply_markup: buildTemplatePickerKeyboard(item.id, item.template_id),
      });
      return;
    }

    if (['fix','donor','blurmenu','cropmenu','crop','blur'].includes(action) && item.status !== 'pending_mod') {
      await ctx.answerCallbackQuery({text:'Ролик уже не на проверке.'});
      return;
    }
    if (action === 'fix' || action === 'donor') {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard();
      if (action === 'fix') {
        kb.text('✂️ Баннер донора', 'mod:donor:'+item.id)
          .text('🌫 Блюр','mod:blurmenu:'+item.id).row()
          .text('🎯 Кадрирование','mod:cropmenu:'+item.id);
      } else {
        for (const n of [12,24,32,40]) {
          kb.text('Срезать верх '+n+'%', 'mod:crop:'+item.id+':trim'+n);
          if (n===24 || n===40) kb.row();
        }
        kb.text('Без среза','mod:crop:'+item.id+':trim0')
          .text('Авто','mod:crop:'+item.id+':auto');
      }
      await ctx.editMessageReplyMarkup({reply_markup:kb.row().text('↩️ К ролику','mod:back:'+item.id)});
      return;
    }
    if (action === 'blurmenu') {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({
        reply_markup: buildBlurPickerKeyboard(item.id),
      });
      return;
    }

    if (action === 'cropmenu') {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({
        reply_markup: buildCropPickerKeyboard(item.id),
      });
      return;
    }

    if (action === 'crop') {
      const region = parts[3] || 'auto';
      const names = { auto: 'Авто', top: 'Верх', center: 'Центр', bottom: 'Низ' };
      for (const n of [0,12,24,32,40]) names['trim'+n] = 'срез сверху '+n+'%';
      await ctx.answerCallbackQuery({ text: `✂️ Перерезаю кадр: ${names[region] || region}...` });
      try {
        const updated = await rerenderItem(item.id, item.template_id, null, region);
        await sendItemForModeration(ctx.chat.id, updated);
        await ctx.editMessageCaption({
          caption: buildItemCaption(item, `✂️ Перерезано (${names[region] || region}, см. ниже)`),
          parse_mode: 'HTML',
        });
      } catch (err) {
        await ctx.reply(`❌ Ошибка кропа #${item.id}: ${err.message}`);
      }
      return;
    }

    if (action === 'back') {
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({
        reply_markup: buildModerationKeyboard(item.id),
      });
      return;
    }

    if (action === 'blur') {
      const blurPreset = parts[3] || 'auto';
      const label = PRESET_BLUR_ZONES[blurPreset]?.label || blurPreset;
      await ctx.answerCallbackQuery({ text: `🌫 Применяю блюр: ${label}...` });
      try {
        const updated = await rerenderItem(item.id, item.template_id, blurPreset);
        await sendItemForModeration(ctx.chat.id, updated);
        await ctx.editMessageCaption({
          caption: buildItemCaption(
            item,
            `🌫 Перерендерено с блюром <code>${escapeHtml(label)}</code> (см. ниже)`
          ),
          parse_mode: 'HTML',
        });
      } catch (err) {
        await ctx.reply(`❌ Ошибка блюра #${item.id}: ${err.message}`);
      }
      return;
    }

    if (action === 'ytwiz') {
      const styleSummary = getUserStyleSummary(chatId);
      const bgName = styleSummary.backgroundPreset?.label || (styleSummary.background ? 'Свой файл' : '🌅 Майнкрафт: Закат');
      const blurPct = Number(styleSummary.backgroundBlurPct || 0);
      const hasCustomBnr = Boolean(styleSummary.banners?.length);
      const kb = new InlineKeyboard()
        .text('⚪ Круг + 🏷 Баннер', `mod:ytrun:${item.id}:yt_reaction:playerok_standard`)
        .text('⚪ Круг + ⏸ Мидролл', `mod:ytrun:${item.id}:yt_reaction:playerok_midroll`)
        .row()
        .text('⬜ Квадрат + 🏷 Баннер', `mod:ytrun:${item.id}:yt_reaction_square:playerok_standard`)
        .text('⬜ Квадрат + ⏸ Мидролл', `mod:ytrun:${item.id}:yt_reaction_square:playerok_midroll`)
        .row();
      if (hasCustomBnr) {
        kb.text('✅ Свой баннер (⚪ Круг)', `mod:ytrun:${item.id}:yt_reaction:custom_standard`).row();
      }
      kb.text('🚫 Без баннера (⚪)', `mod:ytrun:${item.id}:yt_reaction:none`)
        .text('🎨 Фон / Блюр', 'style:bgmenu')
        .row()
        .text('⬅️ Назад', `mod:back:${item.id}`);
      await ctx.answerCallbackQuery();
      await ctx.reply(
        `🤣 <b>Реакция YouTube для ролика #${item.id}</b>\n` +
          `🖼 Фон: <b>${escapeHtml(bgName)}</b> | 🌫 Блюр: <b>${blurPct}%</b>\n` +
          `Кольца ${styleSummary.ringsEnabled ? 'включены' : 'выключены'}. Подпись добавится автоматически.\n\n` +
          `Выбери форму (круг/квадрат) и режим баннера:`,
        { parse_mode: 'HTML', reply_markup: kb }
      );
      return;
    }

    if (action === 'ytrun') {
      const newTplId = parts[3] || 'yt_reaction';
      const newOffer = parts[4] || 'playerok_standard';
      await ctx.answerCallbackQuery({ text: `🤣 Собираю реакцию (${newTplId})...` });
      try {
        const updated = await rerenderItem(item.id, newTplId, null, null, newOffer);
        await sendItemForModeration(ctx.chat.id, updated);
        await ctx
          .editMessageText(
            `✅ Готово! Ролик #${item.id} пересобран в <code>${escapeHtml(newTplId)}</code> (${escapeHtml(formatOfferModeShort(newOffer))}) — смотри ниже.`,
            { parse_mode: 'HTML' }
          )
          .catch(() => {});
      } catch (err) {
        await ctx.reply(`❌ Ошибка реакции #${item.id}: ${err.message}`);
      }
      return;
    }

    if (action === 'rerender') {
      const newTplId = parts[3];
      await ctx.answerCallbackQuery({ text: `🔄 Перерендериваю в ${newTplId}...` });
      try {
        const updated = await rerenderItem(item.id, newTplId);
        await sendItemForModeration(ctx.chat.id, updated);
        await ctx.editMessageCaption({
          caption: buildItemCaption(item, `🔁 Перерендерено в <code>${escapeHtml(newTplId)}</code> (см. ниже)`),
          parse_mode: 'HTML',
        });
      } catch (err) {
        await ctx.reply(`❌ Ошибка перерендера #${item.id}: ${err.message}`);
      }
    }
  });

  bot.catch((err) => {
    const msg = String(err?.error?.message || err?.message || err);
    console.error('[bot] Unhandled error:', msg);
    if (CONFIG.adminChatId && !msg.includes('query is too old') && !msg.includes('message is not modified')) {
      bot.api
        .sendMessage(
          CONFIG.adminChatId,
          `⚠️ <b>Сбой в боте:</b>\n<code>${escapeHtml(msg.slice(0, 400))}</code>`,
          { parse_mode: 'HTML' }
        )
        .catch(() => {});
    }
  });

  return { bot, sendItemForModeration, waitForTmm: id => tmmJobs.get(id) ?? Promise.resolve() };
}
