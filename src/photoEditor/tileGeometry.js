// Pure geometry shared by the renderer and privileged tile planner. Coordinates
// here are top-left pixel coordinates; GLSL uses the equivalent bottom-left UVs.
function validateGeometry(g) {
  if (!g || !Number.isInteger(g.turn) || g.turn < 0 || g.turn > 3 || !Number.isFinite(g.angle) || Math.abs(g.angle) > 20 ||
      typeof g.flipX !== 'boolean' || typeof g.flipY !== 'boolean') throw new Error('Invalid editor geometry.');
  const c = g.crop;
  if (!c || ![c.x,c.y,c.width,c.height].every(Number.isFinite) || c.x < 0 || c.y < 0 || c.width <= 0 || c.height <= 0 ||
      c.x+c.width > 1+1e-9 || c.y+c.height > 1+1e-9) throw new Error('Invalid crop.');
  return { turn:g.turn, angle:g.angle, flipX:g.flipX, flipY:g.flipY, crop:{x:c.x,y:c.y,width:c.width,height:c.height} };
}
function outputDimensions(source, g) {
  return { width:Math.max(1,Math.floor((g.turn%2?source.height:source.width)*g.crop.width)),
    height:Math.max(1,Math.floor((g.turn%2?source.width:source.height)*g.crop.height)) };
}
function sourcePoint(source, g, x, y) {
  let u=g.crop.x+x*g.crop.width, v=1-g.crop.y-y*g.crop.height;
  const w=g.turn%2?source.height:source.width, h=g.turn%2?source.width:source.height;
  const a=g.angle*Math.PI/180, c=Math.cos(a), s=Math.sin(a);
  const inset=Math.max(c+Math.abs(s)*h/w,c+Math.abs(s)*w/h);
  const px=(u-.5)*w/inset, py=(v-.5)*h/inset;
  u=(c*px-s*py)/w+.5; v=(s*px+c*py)/h+.5;
  if(g.flipX) u=1-u; if(g.flipY) v=1-v;
  if(g.turn===1) [u,v]=[1-v,u];
  else if(g.turn===2) [u,v]=[1-u,1-v];
  else if(g.turn===3) [u,v]=[v,1-u];
  return [u*source.width,(1-v)*source.height];
}
function planTile(source, g, output, index, edge=1024) {
  const columns=Math.ceil(output.width/edge), rows=Math.ceil(output.height/edge);
  if (!Number.isInteger(index) || index<0 || index>=columns*rows) throw new Error('Invalid tile index.');
  const left=index%columns*edge, top=Math.floor(index/columns)*edge;
  const width=Math.min(edge,output.width-left), height=Math.min(edge,output.height-top);
  const points=[[left,top],[left+width,top],[left,top+height],[left+width,top+height]]
    .map(([x,y])=>sourcePoint(source,g,x/output.width,y/output.height));
  // Two source pixels cover bilinear sampling plus the one-pixel detail kernel.
  const x=Math.max(0,Math.floor(Math.min(...points.map(p=>p[0])))-2);
  const y=Math.max(0,Math.floor(Math.min(...points.map(p=>p[1])))-2);
  const right=Math.min(source.width,Math.ceil(Math.max(...points.map(p=>p[0])))+2);
  const bottom=Math.min(source.height,Math.ceil(Math.max(...points.map(p=>p[1])))+2);
  const region={left:x,top:y,width:right-x,height:bottom-y};
  if(region.width<1 || region.height<1 || region.width>edge*2+8 || region.height>edge*2+8) throw new Error('Invalid source region.');
  return {index,left,top,width,height,region,total:columns*rows};
}
module.exports={validateGeometry,outputDimensions,sourcePoint,planTile};
