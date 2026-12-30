import { open } from 'node:fs/promises';

// Only for the local MOV muxer with a reserved moov area. Keep all media offsets
// unchanged, place the five timed metadata samples in a separate mdat at EOF.
export const MOV_RESERVE = 1024 * 1024;
const u32 = (...values) => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((n,i)=>b.writeUInt32BE(n,i*4));
  return b;
};
const atom = (type,...data) => {
  const body=Buffer.concat(data);
  return Buffer.concat([u32(body.length+8),typeof type==='string'?Buffer.from(type):u32(type),body]);
};
const full = (type,...data)=>atom(type,u32(0),...data);
function find(b,start,end,type) {
  for(let p=start;p+8<=end;) {
    const size=b.readUInt32BE(p);
    if(size<8 || p+size>end) break;
    if(b.toString('ascii',p+4,p+8)===type) return {start:p,end:p+size};
    p+=size;
  }
  throw Error('MOV missing '+type);
}

function track(id,scale,duration,key,offset,length) {
  const tkhd=atom('tkhd',u32(3,0,0,id,0,duration,0,0,0,0,
    65536,0,0,0,65536,0,0,0,1073741824,0,0));
  const mdhd=full('mdhd',u32(0,0,scale,duration,0));
  const hdlr=full('hdlr',Buffer.from('mhlrmeta'),u32(0,0,0),Buffer.from([0]));
  const dinf=atom('dinf',full('dref',u32(1),atom('url ',u32(1))));
  const keys=atom('keys',atom(1,atom('keyd',Buffer.from('mdta'+key)),full('dtyp',u32(1))));
  const stbl=atom('stbl',full('stsd',u32(1),atom('mebx',u32(0,1),keys)),
    full('stts',u32(1,1,duration)),full('stsc',u32(1,1,1,1)),
    full('stsz',u32(length,1)),full('stco',u32(1,offset)));
  return atom('trak',tkhd,atom('mdia',mdhd,hdlr,atom('minf',full('nmhd'),dinf,stbl)));
}

export async function addMovTracks(file,src) {
  const handle=await open(file,'r+');
  try {
    const size=(await handle.stat()).size;
    const header=Buffer.alloc(MOV_RESERVE+64);
    const {bytesRead}=await handle.read(header,0,header.length,0);
    const moov=find(header,0,bytesRead,'moov');
    const free=find(header,moov.end,bytesRead,'free');
    const mvhd=find(header,moov.start+8,moov.end,'mvhd');
    if(header[mvhd.start+8]!==0 || free.start!==moov.end) throw Error('Unsupported MOV header');
    const scale=header.readUInt32BE(mvhd.start+20);
    const duration=header.readUInt32BE(mvhd.start+24);
    const fields={dimensions:src.width+'x'+src.height,orientation:src.height>src.width?'portrait':'landscape',
      color:'BT.709',video:'HEVC hvc1',audio:src.hasAudio?'AAC':'none'};
    let offset=size+8, id=header.readUInt32BE(mvhd.end-4);
    const samples=[], tracks=[];
    for(const [key,value] of Object.entries(fields)) {
      const sample=atom(1,Buffer.from(value));
      tracks.push(track(id++,scale,duration,'video.export.'+key,offset,sample.length));
      samples.push(sample);
      offset+=sample.length;
    }
    header.writeUInt32BE(id,mvhd.end-4);
    const updated=atom('moov',header.subarray(moov.start+8,moov.end),...tracks);
    const padding=free.end-moov.start-updated.length;
    if(padding<8) throw Error('MOV header overflow');
    await handle.write(atom('mdat',...samples),0,offset-size,size);
    const patch=Buffer.concat([updated,u32(padding),Buffer.from('free')]);
    await handle.write(patch,0,patch.length,moov.start);
  } finally { await handle.close(); }
}
