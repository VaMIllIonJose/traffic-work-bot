// Mirror the centered crop after scale=...:force_original_aspect_ratio=increase.
// All coordinates remain in source pixels, including for manual blur presets.
export function visibleBox(meta, crop, mode) {
  const box = crop || {cropX:0, cropY:0, cropW:meta.width, cropH:meta.height};
  if (!['triple_circle','triple_square','yt_reaction','yt_reaction_square'].includes(mode)) return box;
  const side = Math.min(box.cropW,box.cropH);
  const anchor = !crop && meta.height > meta.width*1.15 ? .34 : .5;
  return {
    cropX: box.cropX + Math.floor((box.cropW-side)/2),
    cropY: box.cropY + Math.round((box.cropH-side)*anchor),
    cropW: side, cropH: side,
    round: mode === 'triple_circle' || mode === 'yt_reaction',
  };
}

export function safeBlur(zones, box) {
  const side = Math.min(box.cropW, box.cropH);
  const areaLimit = side ** 2 * (box.round ? Math.PI/4 : 1);
  let budget = areaLimit * .06;
  return zones.filter(({x,y,w,h}) => {
    const area = Math.max(16,w) * Math.max(16,h);
    if (![x,y,w,h].every(Number.isFinite) || !(w > 0 && h > 0 && w <= side*.48 && h <= side*.12 &&
          area <= areaLimit*.035 && area <= budget)) return false;
    const cx = x+w/2-box.cropX, cy = y+h/2-box.cropY;
    if (cx<0 || cy<0 || cx>=box.cropW || cy>=box.cropH) return false;
    if (box.round && Math.hypot(cx-side/2,cy-side/2) > side*.49) return false;
    budget -= area;
    return true;
  });
}

// A stable graphic has a repeated fill, contrasting details touching that fill,
// and a lower edge. Don't infer a banner from color alone or from one frame.
function stablePixel(frames, k) {
  const needed = Math.max(3, Math.ceil(frames.length*.6));
  for (let i=0; i<=frames.length-needed; i++) {
    const f = frames[i];
    let matches = 1;
    for (let j=i+1; j<frames.length; j++) {
      const g = frames[j];
      if (Math.abs(f[k]-g[k])+Math.abs(f[k+1]-g[k+1])+Math.abs(f[k+2]-g[k+2])<=64) matches++;
    }
    if (matches>=needed) return [f[k],f[k+1],f[k+2]];
  }
  return null;
}

export function promoDepth(frames, width, height, box, meta) {
  if (frames.length<3) return 0;
  const x = Math.round(box.cropX * width/meta.width);
  const y = Math.round(box.cropY * height/meta.height);
  const w = Math.floor(box.cropW * width/meta.width);
  const h = Math.floor(box.cropH * height/meta.height);
  const scanH = Math.floor(h*.42);
  const rows = [];
  const colors = new Map();
  for (let j=0; j<scanH; j++) {
    const row = [];
    rows.push(row);
    for (let i=Math.ceil(w*.07); i<w*.93; i++) {
      // Ignore animated or static donor scenery outside the actual circle.
      if (box.rgbCircle && Math.hypot((i+.5)/w-.5,(j+.5)/h-.5)>.49) continue;
      const rgb = stablePixel(frames, ((y+j)*width+x+i)*3);
      if (!rgb) continue;
      row[i]=rgb;
      if (j>=h*.15) continue;
      const hi=Math.max(...rgb), lo=Math.min(...rgb);
      if (hi-lo<75 && hi>48 && lo<210) continue;
      const key = rgb.map(v=>v>>5).join(',');
      const c = colors.get(key) || {rgb,n:0};
      c.n++;
      colors.set(key,c);
    }
  }

  let depth = 0;
  const candidates = [...colors.values()].sort((a,b)=>b.n-a.n).slice(0,8);
  for (const {rgb,n} of candidates) {
    if (n<Math.max(8,w*h*.002)) break;
    const neutral = Math.max(...rgb)-Math.min(...rgb)<75;
    const distance = p => Math.max(...p.map((v,k)=>Math.abs(v-rgb[k])));
    let first=-1, last=-1, count=0, contacts=0, textRows=0;
    for (let j=0; j<scanH; j++) {
      const row = rows[j];
      let fill=0, transitions=0;
      row.forEach((p,i)=>{
        if (distance(p)>45) return;
        fill++;
        for (const q of [row[i-1],row[i+1],rows[j-1]?.[i],rows[j+1]?.[i]]) {
          if (!q || distance(q)<105) continue;
          if (Math.min(...q)>168 || (Math.max(...q)<85 && Math.min(...rgb)>185)) contacts++;
        }
        for (const q of [row[i-1],row[i+1]]) {
          if (q && distance(q)>105) transitions++;
        }
      });
      if (fill>=w*(neutral ? .24 : .095)) {
        if (first<0) first=j;
        last=j;
        count++;
        if (transitions>=5) textRows++;
      }
      if (last>=0 && j-last>Math.max(2,h*.035)) break;
    }
    if (first<0 || first>=h*.15 || last>=scanH-1 || count<Math.max(3,h*.03)) continue;
    if (neutral ? textRows<3 : contacts<w*.13 && textRows<3) continue;
    // Include the shadow, rim or small decorations below the main fill.
    depth = Math.max(depth,(last+1)/h+.07);
  }
  return depth;
}

export function trimTop(box, fraction) {
  if (!fraction) return box;
  const cut = Math.ceil(box.cropH*fraction/2)*2;
  const cropH = box.cropH-cut;
  const cropW = box.circleDetected ? Math.min(box.cropW,cropH) : box.cropW;
  const cropX = box.cropX+2*Math.round((box.cropW-cropW)/4);
  const cropY = box.cropY+cut;
  return {...box,cropX,cropY,cropW,cropH, circleCenterX:cropX+cropW/2,
    circleCenterY:cropY+cropH/2,circleRadius:Math.min(cropW,cropH)/2};
}
