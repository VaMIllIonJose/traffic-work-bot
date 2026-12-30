import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { probeVideo } from './probe.js';

const run = promisify(execFile);
export const devices = [
  { name:'iPhone 13 mini', crf:23, max:6000 },
  { name:'iPhone 15 Pro', crf:20, max:9000 },
  { name:'Универсальный', crf:25, max:4500 }
];
export const places = [
  ['Без гео',''], ['Лос-Анджелес','+34.0522-118.2437/'],
  ['Москва','+55.7558+037.6173/'], ['Казань','+55.7961+049.1064/'],
  ['Дубай','+25.2048+055.2708/'], ['Бали · Денпасар','-08.6500+115.2167/']
];

export async function exportMov(file, dir, deviceIndex, placeIndex) {
  const device = devices[deviceIndex];
  const [city,geo] = places[placeIndex];
  const src = await probeVideo(file.path);
  const rate = Math.min(device.max, Math.floor(42*8192/src.duration)-200);
  if (rate < 550) throw Error('Слишком длинное видео для Telegram');
  const output = path.join(dir,file.id+'.mov');
  const chapters = output+'.ffmeta';
  const end = Math.round(src.duration*1000);
  const split = end - Math.round(Math.min(3.4,src.duration*.83)*1000);
  const chapter = (a,b,label) => '[CHAPTER]\nTIMEBASE=1/1000\nSTART='+a+'\nEND='+b+'\ntitle='+label+'\n';
  await fs.writeFile(chapters,';FFMETADATA1\n'+chapter(0,split,file.label)+chapter(split,end,'TMM'));
  const tags = {
    'com.apple.quicktime.software':'TMM',
    'com.apple.quicktime.creationdate':new Date().toISOString(),
    'tmm.target_device':device.name, 'tmm.variant':file.id,
    ...(geo ? {'com.apple.quicktime.location.ISO6709':geo,'com.apple.quicktime.location.name':city} : {})
  };
  try {
    await run(CONFIG.ffmpegBin,['-nostdin','-v','error','-y','-i',file.path,'-f','ffmetadata','-i',chapters,
      '-map','0:v:0','-map','0:a:0?','-map_metadata','-1','-map_metadata:s','-1','-map_chapters','1',
      '-metadata:c:0','title='+file.label,'-metadata:c:1','title=TMM',
      '-c:v','libx265','-preset','veryfast','-x265-params','pools=2:frame-threads=2:log-level=error',
      '-crf',String(device.crf),'-maxrate',rate+'k','-bufsize',rate*2+'k','-tag:v','hvc1',
      '-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-b:a','128k',
      '-timecode','00:00:00:00','-movflags','+faststart+use_metadata_tags',
      ...Object.entries(tags).flatMap(([k,v])=>['-metadata',k+'='+v]),output],{timeout:600000});
    const out = await probeVideo(output);
    if (out.codec!=='hevc'||out.width!==src.width||out.height!==src.height||out.hasAudio!==src.hasAudio||
        Math.abs(out.duration-src.duration)>.15||out.sizeBytes>49000000) throw Error('Ошибка проверки MOV');
    return output;
  } finally {
    await fs.rm(chapters,{force:true});
  }
}
