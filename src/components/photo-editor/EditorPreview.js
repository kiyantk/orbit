import React, { useState, useRef, useEffect } from 'react';
import EditorSurface from './EditorSurface';
import { outputSize } from '../../photoEditor/state';
import { clampPan } from '../../photoEditor/viewport';

function EditorPreview({ source, state, before, cropping, showGrid, dispatch, onReady, onError, gpuLimit }) {
  const container = useRef(null), gesture = useRef(null);
  const [bounds, setBounds] = useState({ width: 800, height: 600 });
  const [zoom, setZoom] = useState(1), [pan, setPan] = useState({ x: 0, y: 0 });
  const [rectangle, setRectangle] = useState(null);
  useEffect(() => {
    const observer = new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      setBounds({ width: Math.max(1,width), height: Math.max(1,height) });
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const output = outputSize(source, state);
  const scale = Math.min(Math.max(1,bounds.width-48)/output.width, Math.max(1,bounds.height-48)/output.height, 2048/Math.max(output.width,output.height));
  const size = { width: Math.max(1,Math.floor(output.width*scale)), height: Math.max(1,Math.floor(output.height*scale)) };
  const position=clampPan(pan,bounds,size,zoom);
  const viewportWidth=bounds.width, viewportHeight=bounds.height, imageWidth=size.width, imageHeight=size.height;
  useEffect(()=>{
    setPan(current=>{
      const next=clampPan(current,{width:viewportWidth,height:viewportHeight},{width:imageWidth,height:imageHeight},zoom);
      return next.x===current.x&&next.y===current.y?current:next;
    });
  },[viewportWidth,viewportHeight,imageWidth,imageHeight,zoom]);
  const fullResolution = zoom > 1 && Math.max(source.width, source.height, output.width, output.height) <= gpuLimit;
  const input = fullResolution ? { ...source, url: source.master, textureWidth: source.width, textureHeight: source.height } : source;
  const fit = () => { setZoom(1); setPan({ x: 0, y: 0 }); };
  const point = e => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width)), y: Math.max(0,Math.min(1,(e.clientY-rect.top)/rect.height)) };
  };
  const end = (e, cancel = false) => {
    const g = gesture.current;
    if (g?.crop && !cancel) {
      const p=point(e), w=Math.abs(p.x-g.x), h=Math.abs(p.y-g.y);
      if (w*size.width>5 && h*size.height>5) dispatch({ type: 'commit', patch: { crop: {
        x: state.crop.x+Math.min(p.x,g.x)*state.crop.width, y: state.crop.y+Math.min(p.y,g.y)*state.crop.height,
        width: state.crop.width*w, height: state.crop.height*h,
      } } });
    }
    gesture.current=null; setRectangle(null);
  };
  return <div className="editor-preview" ref={container}>
    <div className="editor-preview-image" style={{ width:size.width, height:size.height, transform:`translate(${position.x}px,${position.y}px) scale(${zoom})`, cursor:cropping?'crosshair':zoom>1?'grab':'default' }}
      onWheel={e => { const next=Math.max(1,Math.min(32,zoom+(e.deltaY<0?.1:-.1))); setZoom(next); setPan(current=>clampPan(current,bounds,size,next)); }}
      onDoubleClick={fit}
      onPointerDown={e => {
        if(e.button!==0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        gesture.current=cropping?{...point(e),crop:true}:{x:e.clientX,y:e.clientY,pan:position};
      }}
      onPointerMove={e => {
        const g=gesture.current; if(!g) return;
        if(g.crop) { const p=point(e); setRectangle({left:Math.min(g.x,p.x)*100+'%',top:Math.min(g.y,p.y)*100+'%',width:Math.abs(g.x-p.x)*100+'%',height:Math.abs(g.y-p.y)*100+'%'}); }
        else if(zoom>1) setPan(clampPan({x:g.pan.x+e.clientX-g.x,y:g.pan.y+e.clientY-g.y},bounds,size,zoom));
      }} onPointerUp={e => end(e)} onPointerCancel={e => end(e,true)}>
      <EditorSurface key={fullResolution?'full':'preview'} source={input} state={state} size={fullResolution?output:size} before={before} onReady={onReady} onError={onError} />
      {showGrid && <svg className="editor-straighten-grid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d={Array.from({length:9},(_,i)=>{const p=(i+1)*10;return `M${p} 0V100 M0 ${p}H100`;}).join(' ')} />
      </svg>}
      {rectangle && <div className="editor-crop-rectangle" style={rectangle} />}
    </div>
    <div className="editor-preview-info"><div className="editor-preview-info-content">{output.width} × {output.height} · {Math.round(scale*zoom*100)}% · {before?'Before (current geometry)':'Edited'}
      <button onClick={fit}>Fit</button>
      <button disabled={Math.max(source.width,source.height)>gpuLimit || 1/scale>32} onClick={() => { setZoom(Math.max(1,1/scale)); setPan({x:0,y:0}); }}>100%</button>
    </div></div>
  </div>;
}
export default React.memo(EditorPreview);
