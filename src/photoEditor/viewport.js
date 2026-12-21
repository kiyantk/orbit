// Allow generous overscroll, while retaining a visible quarter of the smaller
// image/viewport dimension on each axis. Fit view always stays centered.
export function clampPan(pan, viewport, image, zoom) {
  if(zoom<=1) return {x:0,y:0};
  const limit=(available,extent)=>Math.max(0,(available+extent)/2-Math.min(available,extent)*0.25);
  const x=limit(viewport.width,image.width*zoom), y=limit(viewport.height,image.height*zoom);
  return {x:Math.max(-x,Math.min(x,pan.x)),y:Math.max(-y,Math.min(y,pan.y))};
}
