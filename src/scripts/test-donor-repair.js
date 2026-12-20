import test from 'node:test';
import assert from 'node:assert/strict';
import {safeBlur,promoDepth,trimTop} from '../video/donorRepair.js';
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
