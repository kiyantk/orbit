// Project-owned, uncompressed 12-bit RGGB DNG in a 16-bit TIFF container.
// Generated in memory so tests never depend on private camera files.
module.exports = function syntheticDng(width=64,height=48) {
  const entries=[];
  const tag=(id,type,values)=>{
    if(typeof values==='string') values=Buffer.from(values+'\0');
    const sizes={1:1,2:1,3:2,4:4,5:8,10:8},data=Buffer.alloc(values.length*sizes[type]);
    Array.from(values).forEach((value,i)=>{
      if(type===1||type===2) data[i]=value;
      else if(type===3) data.writeUInt16LE(value,i*2);
      else if(type===4) data.writeUInt32LE(value,i*4);
      else { data.writeInt32LE(value,i*8);data.writeInt32LE(1,i*8+4); }
    });
    entries.push({id,type,count:values.length,data});
  };
  tag(256,4,[width]);tag(257,4,[height]);tag(258,3,[16]);tag(259,3,[1]);tag(262,3,[32803]);
  tag(271,2,'Orbit');tag(272,2,'Synthetic CFA');tag(273,4,[0]);tag(274,3,[1]);
  tag(277,3,[1]);tag(278,4,[height]);tag(279,4,[width*height*2]);tag(284,3,[1]);
  tag(33421,3,[2,2]);tag(33422,1,[0,1,1,2]);
  tag(50706,1,[1,4,0,0]);tag(50707,1,[1,1,0,0]);tag(50708,2,'Orbit Synthetic CFA');
  tag(50710,1,[0,1,2]);tag(50711,3,[1]);tag(50714,4,[64]);tag(50717,4,[4095]);
  tag(50721,10,[1,0,0,0,1,0,0,0,1]);tag(50728,5,[1,1,1]);tag(50778,3,[21]);
  entries.sort((a,b)=>a.id-b.id);
  let offset=8+2+entries.length*12+4;
  for(const entry of entries) if(entry.data.length>4) {entry.offset=offset;offset+=entry.data.length+(entry.data.length%2);}
  entries.find(entry=>entry.id===273).data.writeUInt32LE(offset);
  const result=Buffer.alloc(offset+width*height*2);
  result.write('II');result.writeUInt16LE(42,2);result.writeUInt32LE(8,4);result.writeUInt16LE(entries.length,8);
  entries.forEach((entry,i)=>{
    const position=10+i*12;
    result.writeUInt16LE(entry.id,position);result.writeUInt16LE(entry.type,position+2);result.writeUInt32LE(entry.count,position+4);
    if(entry.offset) {result.writeUInt32LE(entry.offset,position+8);entry.data.copy(result,entry.offset);}
    else entry.data.copy(result,position+8);
  });
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) result.writeUInt16LE(512+Math.round(x/(width-1)*2500)+((x+y)%2)*100,offset+(y*width+x)*2);
  return result;
};
