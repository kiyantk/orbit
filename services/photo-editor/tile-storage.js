const fs = require('node:fs/promises');
const PIXEL_OFFSET = 256;
const READ_WINDOW_BYTES = 8 * 1024 * 1024;
// Small uncompressed RGBA TIFF container. Its pixel storage is written by row,
// so assembly and final libvips encoding don't require an image-sized JS buffer.
async function createAssembly(filename,width,height) {
  const header=Buffer.alloc(PIXEL_OFFSET);
  header.write('II'); header.writeUInt16LE(42,2); header.writeUInt32LE(8,4);
  const tags=[[256,4,1,width],[257,4,1,height],[258,3,4,192],[259,3,1,1],[262,3,1,2],
    [273,4,1,PIXEL_OFFSET],[274,3,1,1],[277,3,1,4],[278,4,1,height],[279,4,1,width*height*4],[284,3,1,1],[338,3,1,2]];
  header.writeUInt16LE(tags.length,8);
  tags.forEach(([tag,type,count,value],i)=>{const p=10+i*12;header.writeUInt16LE(tag,p);header.writeUInt16LE(type,p+2);header.writeUInt32LE(count,p+4);header.writeUInt32LE(value,p+8);});
  for(let i=0;i<4;i++) header.writeUInt16LE(8,192+i*2);
  const handle=await fs.open(filename,'wx');
  try { await handle.writeFile(header); await handle.truncate(PIXEL_OFFSET+width*height*4); }
  catch(error) { await handle.close(); throw error; }
  return handle;
}
async function readRegion(file,source,region,scratch,check=()=>{}) {
  const {left,top,width,height}=region;
  if([left,top,width,height].some(n=>!Number.isInteger(n)) || left<0 || top<0 || width<1 || height<1 ||
      left+width>source.width || top+height>source.height || width>2056 || height>2056) throw new Error('Invalid source region.');
  const buffer=Buffer.allocUnsafeSlow(width*height*4), own=typeof file==='string';
  const handle=own?await fs.open(file,'r'):file;
  const stride=source.width*4, rowBytes=width*4;
  scratch ||= Buffer.allocUnsafe(Math.min(READ_WINDOW_BYTES,source.width*source.height*4));
  try {
    for(let row=0;row<height;) {
      check();
      const rows=Math.min(height-row,Math.max(1,Math.floor((scratch.length-rowBytes)/stride)+1));
      const length=(rows-1)*stride+rowBytes;
      let offset=0;
      while(offset<length) {
        check();
        const {bytesRead}=await handle.read(scratch,offset,length-offset,((top+row)*source.width+left)*4+offset);
        if(!bytesRead) throw new Error('Incomplete source pixels.');
        offset+=bytesRead;
      }
      for(let y=0;y<rows;y++) buffer.set(scratch.subarray(y*stride,y*stride+rowBytes),(row+y)*rowBytes);
      row+=rows;
    }
  } finally { if(own) await handle.close(); }
  return buffer;
}
async function writeTile(file,output,tile,bytes,check=()=>{}) {
  const own=typeof file==='string', handle=own?await fs.open(file,'r+'):file;
  try {
    for(let row=0;row<tile.height;row++) {
      check();
      let offset=0;
      while(offset<tile.width*4) offset+=(await handle.write(bytes,row*tile.width*4+offset,tile.width*4-offset,
        PIXEL_OFFSET+((tile.top+row)*output.width+tile.left)*4+offset)).bytesWritten;
    }
  } finally { if(own) await handle.close(); }
}
module.exports={createAssembly,readRegion,writeTile,PIXEL_OFFSET,READ_WINDOW_BYTES};
