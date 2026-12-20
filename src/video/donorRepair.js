// Coordinates are in the original donor frame, before any scaling or overlays.
export function safeBlur(zones, box) {
  const side = Math.min(box.cropW, box.cropH);
  let budget = side * side * 0.06;
  return zones.filter(({x,y,w,h}) => {
    const area = Math.max(16,w) * Math.max(16,h);
    if (!(w > 0 && h > 0 && w <= side*.48 && h <= side*.12 &&
          area <= side*side*.035 && area <= budget)) return false;
    if (x+w <= box.cropX || x >= box.cropX+box.cropW ||
        y+h <= box.cropY || y >= box.cropY+box.cropH) return false;
    budget -= area;
    return true;
  });
}

// Require a persistent saturated pink strip with white lettering or border.
export function promoDepth(frames, width, height, box, meta) {
  if (frames.length < 3) return 0;
  const x = Math.round(box.cropX * width/meta.width);
  const y = Math.round(box.cropY * height/meta.height);
  const w = Math.floor(box.cropW * width/meta.width);
  const h = Math.floor(box.cropH * height/meta.height);
  let first = -1, last = -1, rows = 0, white = 0;
  for (let j=0; j<h*.35; j++) {
    let pink = 0;
    for (let i=Math.ceil(w*.12); i<w*.88; i++) {
      const k = ((y+j)*width+x+i)*3;
      let votes = 0, bright = 0;
      for (const f of frames) {
        const r=f[k], g=f[k+1], b=f[k+2];
        if (r>160 && r-g>75 && b-g>26 && r>b+20) votes++;
        if (Math.min(r,g,b)>200) bright++;
      }
      if (votes >= frames.length*.6) pink++;
      if (bright >= frames.length*.6) white++;
    }
    if (pink >= w*.095) {
      if (first < 0) first=j;
      last=j;
      rows++;
    }
    if (last>=0 && j-last>Math.max(3,h*.04)) break;
  }
  return first>=0 && first<h*.14 && rows>=Math.max(3,h*.03) && white>=w*.05
    ? Math.min(.38,(last+1)/h+.045) : 0;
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
