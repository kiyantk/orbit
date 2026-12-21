const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sameFile = (a,b) => a && b && a.dev===b.dev && a.ino===b.ino;
const sameVersion = (a,b) => sameFile(a,b) && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
const canonical = value => process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
const stat = filename => fs.stat(filename,{bigint:true}).catch(error=>{if(error.code==='ENOENT') return null;throw error;});

async function inspectDestination(source, originalIdentity, destination) {
  if(canonical(source)===canonical(destination)) throw new Error('Choose a separate file. The original image cannot be replaced.');
  const [target,currentSource]=await Promise.all([
    fs.lstat(destination,{bigint:true}).catch(error=>{if(error.code==='ENOENT') return null;throw error;}),stat(source),
  ]);
  if(target?.isSymbolicLink() || (target && !target.isFile())) throw new Error('Choose a regular destination file, not a directory or link.');
  if(sameFile(target,originalIdentity) || sameFile(target,currentSource)) throw new Error('Choose a separate file. The original image and its aliases cannot be replaced.');
  return target;
}

// New destinations remain exclusively created. Never truncate an existing file.
async function publishCopy(source, destination) {
  let handle, owned;
  try {
    handle=await fs.open(destination,'wx'); owned=await handle.stat();
    const input=await fs.open(source,'r');
    try {
      const buffer=Buffer.alloc(1024*1024); let bytes;
      while((bytes=(await input.read(buffer)).bytesRead)) {
        let offset=0;
        while(offset<bytes) offset+=(await handle.write(buffer,offset,bytes-offset)).bytesWritten;
      }
      await handle.sync();
    } finally { await input.close(); }
    await handle.close(); handle=null;
  } catch(error) {
    await handle?.close().catch(()=>{});
    if(owned) {
      const current=await fs.lstat(destination).catch(()=>null);
      if(current && !current.isSymbolicLink() && sameFile(current,owned)) await fs.unlink(destination);
    }
    throw error;
  }
}

// Native save-dialog acceptance authorizes replacement of this version only.
// Stage on the destination volume, flush, recheck, then rename atomically. A
// failed/cancelled render/encode never opens the existing destination for write.
async function publishReplacement(encoded,destination,expected,inspect) {
  const staging=path.join(path.dirname(destination),`.orbit-editor-${randomUUID()}.tmp`);
  let owned;
  try {
    await publishCopy(encoded,staging); owned=await stat(staging);
    const current=await inspect();
    if(!sameVersion(expected,current)) throw new Error('The destination changed after the save dialog. Save again to confirm the current file.');
    await fs.rename(staging,destination);
  } finally {
    if(owned) {
      const current=await fs.lstat(staging,{bigint:true}).catch(error=>{if(error.code==='ENOENT') return null;throw error;});
      if(current && !current.isSymbolicLink() && sameFile(owned,current)) await fs.unlink(staging);
    }
  }
}
module.exports={publishCopy,publishReplacement,inspectDestination};
