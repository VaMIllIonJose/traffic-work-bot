import test from 'node:test';
import assert from 'node:assert/strict';
import {safeBlur,promoDepth,trimTop,visibleBox} from '../video/donorRepair.js';
import {mergeOverlappingBoxes} from '../video/watermarkDetector.js';
const box={cropX:0,cropY:0,cropW:100,cropH:100,circleDetected:true};
test('reject oversized OCR and limit combined area',()=>{
  const small={x:10,y:15,w:20,h:8};
  assert.deepEqual(safeBlur([{...small,w:70,h:36},small,small],box),[small]);
});
test('top promo requires multiple frames and lettering',()=>{
  const f=Buffer.alloc(30000), black=Buffer.alloc(30000);
  const depth=frames=>promoDepth(frames,100,100,box,{width:100,height:100});
  for(let y=0;y<20;y++) f.fill(Buffer.from([222,38,110]),y*300+60,y*300+225);
  assert.equal(depth([f,f,f]),0);
  f.fill(255,90,150);
  assert.equal(depth([f,black,black]),0);
  assert.ok(depth([f,f,f])>.2);
});
test('trim keeps circle square and anchored at bottom',()=>{
  const b=trimTop(box,.24);
  assert.deepEqual([b.cropX,b.cropY,b.cropW,b.cropH],[12,24,76,76]);
  assert.equal(trimTop(box,0),box);
});

test('blur follows the visible crop and excludes corners of a round mask',()=>{
  const meta = {width:1080,height:1920};
  const crop = {cropX:40,cropY:420,cropW:1000,cropH:1200};
  const viewport = visibleBox(meta,crop,'triple_circle');
  assert.deepEqual(viewport,{cropX:40,cropY:520,cropW:1000,cropH:1000,round:true});
  const middle = {x:400,y:750,w:140,h:36};
  const corner = {...middle,x:50,y:530};
  const zones = [corner,{...middle,y:480},middle];
  assert.deepEqual(safeBlur(zones,viewport),[middle]);
  assert.deepEqual(safeBlur(zones,visibleBox(meta,crop,'triple_square')),[corner,middle]);
  assert.equal(visibleBox(meta,null,'triple_circle').cropY,286);
});

test('OCR does not join a stack of text lines or an icon into one large patch',()=>{
  const a = {x:50,y:100,w:80,h:40};
  const zones = mergeOverlappingBoxes([a,{...a,x:90},{...a,y:132},{...a,matchedText:'[IG_ICON]'}]);
  assert.deepEqual(zones.map(z=>[z.w,z.h]),[[120,40],[80,40],[80,40]]);
});

test('detect top graphics of different colors within a donor circle, ignoring brief flashes',()=>{
  const blank = Buffer.alloc(30000,112);
  const depth = frames=>promoDepth(frames,100,100,{...box,rgbCircle:true},{width:100,height:100});
  for (const rgb of [[230,20,110],[20,70,230],[20,165,40],[247,190,20],[255,255,255],[2,2,2]]) {
    const frame = Buffer.from(blank);
    for (let y=0;y<20;y++) frame.fill(Buffer.from(rgb),y*300+36,y*300+264);
    for (let y=6;y<15;y++) {
      for (let x=34;x<68;x+=5) frame.fill(rgb[0]>235?0:255,y*300+x*3,y*300+x*3+6);
    }
    assert.equal(depth([blank,blank,frame,frame,blank]),0);
    const cut = depth([frame,blank,frame,blank,frame]);
    assert.ok(cut>=.2 && cut<.3, rgb+' cut '+cut);
  }
});

test('ignore a static graphic completely outside the donor circle',()=>{
  const f=Buffer.alloc(30000,100);
  for(let y=0;y<7;y++) f.fill(Buffer.from([222,38,110]),y*300,y*300+60);
  f.fill(255,0,60);
  assert.equal(promoDepth([f,f,f],100,100,{...box,rgbCircle:true},{width:100,height:100}),0);
});
