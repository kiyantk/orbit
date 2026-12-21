import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import EditorPreview from '../components/photo-editor/EditorPreview';
import { DEFAULTS } from '../photoEditor/state';
import { clampPan } from '../photoEditor/viewport';
jest.mock('../components/photo-editor/EditorSurface', () => () => null);

function visible(available, extent, pan) {
  const start=(available-extent)/2+pan;
  return Math.max(0,Math.min(available,start+extent)-Math.max(0,start));
}

test('pan bounds allow overscroll and retain visible image for portrait, panorama, small and zoomed images', () => {
  for(const viewport of [{width:800,height:600},{width:140,height:90}]) {
    for(const image of [{width:752,height:500},{width:48,height:552},{width:752,height:12},{width:20,height:10}]) {
      for(const zoom of [1.1,2,8,32]) for(const sign of [-1,1]) {
        const pan=clampPan({x:sign*100000,y:-sign*100000},viewport,image,zoom);
        expect(Math.sign(pan.x)).toBe(sign);
        for(const [axis,key] of [['x','width'],['y','height']]) {
          expect(visible(viewport[key],image[key]*zoom,pan[axis])+1e-8).toBeGreaterThanOrEqual(Math.min(viewport[key],image[key]*zoom)*.25);
        }
      }
    }
  }
  expect(clampPan({x:100000,y:-100000},{width:800,height:600},{width:752,height:500},1)).toEqual({x:0,y:0});
});

test('preview clamps dragging and reclamps on zoom, resize and geometry changes; Before preserves its position and Fit centers', async () => {
  global.IS_REACT_ACT_ENVIRONMENT=true;
  const previousObserver=global.ResizeObserver; let resized;
  const disconnect=jest.fn();
  global.ResizeObserver=class {
    constructor(callback) {resized=callback;}
    observe() {resized([{contentRect:{width:800,height:600}}]);}
    disconnect=disconnect;
  };
  const host=document.createElement('div');document.body.appendChild(host);
  const root=createRoot(host),source={width:2400,height:1600,url:'preview.png'};
  const props={source,state:DEFAULTS,before:false,cropping:false,gpuLimit:0,dispatch:jest.fn()};
  const image=()=>host.querySelector('.editor-preview-image');
  const geometry=()=>{
    const [,x,y,z]=image().style.transform.match(/translate\(([-\d.]+)px,([-\d.]+)px\) scale\(([-\d.]+)\)/);
    return {x:Number(x),y:Number(y),zoom:Number(z),width:parseFloat(image().style.width),height:parseFloat(image().style.height)};
  };
  const drag=async()=>{
    image().setPointerCapture=jest.fn();
    await act(async()=>image().dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,button:0,clientX:0,clientY:0})));
    await act(async()=>image().dispatchEvent(new MouseEvent('pointermove',{bubbles:true,clientX:100000,clientY:-100000})));
    await act(async()=>image().dispatchEvent(new MouseEvent('pointerup',{bubbles:true})));
  };
  const remainsVisible=(width,height)=>{
    const g=geometry();
    expect(visible(width,g.width*g.zoom,g.x)+1e-7).toBeGreaterThanOrEqual(Math.min(width,g.width*g.zoom)*.25);
    expect(visible(height,g.height*g.zoom,g.y)+1e-7).toBeGreaterThanOrEqual(Math.min(height,g.height*g.zoom)*.25);
  };
  try {
    await act(async()=>root.render(<EditorPreview {...props}/>));
    await act(async()=>image().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-100})));
    await drag();remainsVisible(800,600);
    const transform=image().style.transform;
    await act(async()=>root.render(<EditorPreview {...props} before/>));
    expect(image().style.transform).toBe(transform);
    await act(async()=>root.render(<EditorPreview {...props} state={{...DEFAULTS,turn:1,crop:{x:0,y:0,width:.2,height:.8}}}/>));
    remainsVisible(800,600);
    await act(async()=>resized([{contentRect:{width:140,height:90}}]));remainsVisible(140,90);
    await act(async()=>image().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:100})));
    expect(geometry()).toMatchObject({x:0,y:0,zoom:1});
    await act(async()=>image().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-100})));
    await drag();
    await act(async()=>[...host.querySelectorAll('button')].find(button=>button.textContent==='Fit').click());
    expect(geometry()).toMatchObject({x:0,y:0,zoom:1});
  } finally {
    await act(async()=>root.unmount());host.remove();global.ResizeObserver=previousObserver;delete global.IS_REACT_ACT_ENVIRONMENT;
  }
  expect(disconnect).toHaveBeenCalled();
});
