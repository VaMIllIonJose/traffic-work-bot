import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG } from '../config.js';
import { exportMov } from '../video/movExport.js';

test('MOV preserves video, writes BT.709 and five readable data streams, isolates location', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mov-qa-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const geo of [0,4]){
    const input=path.join(dir,'sample.mp4');
    execFileSync(CONFIG.ffmpegBin,['-v','error','-y','-f','lavfi','-i','testsrc2=s=180x320:r=30:d=1',
      ...(geo?['-f','lavfi','-i','sine=duration=1','-c:a','aac']:[]),'-c:v','libx264',input]);
    const output=await exportMov({id:'sample',path:input},dir,1,geo);
    const {streams,format}=JSON.parse(execFileSync(CONFIG.ffprobeBin,['-v','error','-count_packets',
      '-show_format','-show_streams','-of','json',output]));
    assert.equal(streams[0].codec_tag_string,'hvc1');
    assert.equal(streams[0].color_space,'bt709');
    assert.equal(streams[0].nb_read_packets,'30');
    assert.equal(streams.filter(s=>s.codec_tag_string==='mebx' && s.nb_read_packets==='1').length,5);
    assert.equal(streams.length,geo?7:6);
    assert.equal(format.tags['com.apple.quicktime.model'],'iPhone 15 Pro');
    assert.equal(format.tags['com.apple.quicktime.location.ISO6709'],geo?'+25.2048+055.2708/':undefined);
    execFileSync(CONFIG.ffmpegBin,['-v','error','-xerror','-i',output,'-f','null','-']);
  }
});
