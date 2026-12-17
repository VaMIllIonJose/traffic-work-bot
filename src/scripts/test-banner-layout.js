import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { CONFIG, PATHS } from '../config.js';
import { getStandardLayout } from '../offers/bannerLayout.js';

const offer = {offer:'playerok', mode:'standard', bannerPath:path.join(PATHS.assets,'offers/playerok/standard/newyear_standard.mp4')};

test('circle and square layouts keep the full seasonal animation visible in both positions', () => {
  const layouts = ['triple_circle','triple_square'].flatMap(mode =>
    [true,false].map(above => getStandardLayout(mode,offer,above)));
  const width = layouts[0].overlay.bannerWidth;
  // FFmpeg reports the bounds of the nontransparent pixels after applying the same chroma key as the renderer.
  const filters = 'fps=30,scale=' + width + ':-2,format=rgba,colorkey=0x00FE00:0.25:0.08,alphaextract,bbox=min_val=127,metadata=mode=print:file=-';
  const data = execFileSync(CONFIG.ffmpegBin, ['-loglevel','error','-i',offer.bannerPath,'-vf',filters,'-f','null','-'],{encoding:'utf8'});
  const frames = data.split('frame:').slice(1).map(frame => Object.fromEntries(
    [...frame.matchAll(/lavfi\.bbox\.(\w+)=(\d+)/g)].map(([,key,n])=>[key,Number(n)])));
  assert.ok(frames.length >= 370);
  const displayed = frames.filter(f=>f.w*f.h >= 1080*1920/6);
  assert.ok(displayed.length>=370, 'Only the supplied entry/exit transitions may be smaller than 1/6');
  for (const {overlay,rings} of layouts) {
    assert.equal(overlay.bannerWidth,width);
    assert.equal(overlay.slotHeight,null);
    assert.equal(overlay.fadeIn,false);
    assert.ok(rings.y+rings.diameter<=1920);
    for (const f of frames) {
      const x = (1080-width)/2;
      assert.ok(x+f.x1>=0 && x+f.x2<1080);
      assert.ok(overlay.bannerY+f.y1>=0 && overlay.bannerY+f.y2<1920);
    }
  }
});

test('custom banners, midrolls and reaction templates are independent', () => {
  assert.equal(getStandardLayout('triple_circle',{...offer,offer:'custom'},false),null);
  assert.equal(getStandardLayout('triple_circle',{...offer,mode:'midroll'},true),null);
  assert.equal(getStandardLayout('yt_reaction',offer,false),null);
  assert.equal(getStandardLayout('triple_circle',null,false),null);
});
