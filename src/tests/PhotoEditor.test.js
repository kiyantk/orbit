import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import PhotoEditor from '../components/photo-editor/PhotoEditor';
import { DEFAULTS, createHistory, historyReducer, aspectCrop, outputSize } from '../photoEditor/state';
jest.mock('../components/photo-editor/EditorPreview', () => props => <div data-testid="gpu-preview" data-grid={String(props.showGrid)} data-cropping={String(props.cropping)} />);
jest.mock('../components/photo-editor/EditorSurface', () => () => null);

test('a slider gesture is one snapshot, reset and branch clear redo', () => {
  let h=createHistory();
  h=historyReducer(h,{type:'begin'});
  for(let n=1;n<=20;n++) h=historyReducer(h,{type:'change',patch:{contrast:n}});
  expect(h.past).toHaveLength(0);
  h=historyReducer(h,{type:'commit'});
  expect(h.past).toHaveLength(1);
  h=historyReducer(h,{type:'undo'}); expect(h.value.contrast).toBe(0);
  h=historyReducer(h,{type:'redo'}); expect(h.value.contrast).toBe(20);
  h=historyReducer(h,{type:'commit',patch:DEFAULTS}); expect(h.value).toEqual(DEFAULTS);
  h=historyReducer(h,{type:'undo'});
  h=historyReducer(h,{type:'commit',patch:{exposure:1}}); expect(h.future).toHaveLength(0);
  h=historyReducer(h,{type:'begin'}); h=historyReducer(h,{type:'change',patch:{brightness:40}});
  h=historyReducer(h,{type:'cancel'}); expect(h.value.brightness).toBe(0);
});

test('crop and quarter turn use full oriented source dimensions', () => {
  const source={width:6000,height:4000};
  expect(outputSize(source,DEFAULTS)).toEqual(source);
  const crop=aspectCrop(source,DEFAULTS,1);
  expect(outputSize(source,{...DEFAULTS,crop})).toEqual({width:4000,height:4000});
  expect(outputSize(source,{...DEFAULTS,turn:1})).toEqual({width:4000,height:6000});
});

test('StrictMode opens once; before, transactional slider, discard and cleanup work', async () => {
  global.IS_REACT_ACT_ENVIRONMENT=true;
  const close=jest.fn(async()=>({success:true})), onClose=jest.fn(), unsubscribe=jest.fn();
  const open=jest.fn(async()=>({success:true,token:'test',width:600,height:400}));
  window.electron={photoEditor:{open,close},ipcRenderer:{on:jest.fn(()=>unsubscribe)}};
  const div=document.createElement('div'); document.body.appendChild(div);
  const root=createRoot(div);
  try {
    await act(async()=>root.render(<React.StrictMode><PhotoEditor item={{id:1,filename:'test.jpg'}} onClose={onClose}/></React.StrictMode>));
    expect(open).toHaveBeenCalledTimes(1);
    const buttons=()=>[...document.querySelectorAll('.photo-editor button')];
    await act(async()=>buttons().find(b=>b.textContent==='Before').click());
    expect(buttons().find(b=>b.textContent==='Before').getAttribute('aria-pressed')).toBe('true');
    const input=document.querySelector('#editor-exposure');
    await act(async()=>input.dispatchEvent(new Event('pointerdown',{bubbles:true})));
    await act(async()=>{ Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'1'); input.dispatchEvent(new Event('change',{bubbles:true})); });
    await act(async()=>input.dispatchEvent(new Event('pointerup',{bubbles:true})));
    expect(document.querySelector('.photo-editor .menu-bar')).not.toBeNull();
    expect(document.querySelector('.editor-toolbar [data-icon="sliders"]')).not.toBeNull();
    expect(document.querySelector('.editor-status small')).toBeNull();
    expect(document.querySelector('.editor-status .editor-save')).not.toBeNull();
    expect(document.querySelectorAll('.editor-sidebar summary [data-icon="chevron-right"]')).toHaveLength(5);
    const angle=document.querySelector('#editor-angle');
    await act(async()=>angle.dispatchEvent(new Event('pointerdown',{bubbles:true})));
    expect(document.querySelector('[data-testid="gpu-preview"]').dataset.grid).toBe('true');
    await act(async()=>angle.dispatchEvent(new Event('pointerup',{bubbles:true})));
    expect(document.querySelector('[data-testid="gpu-preview"]').dataset.grid).toBe('false');
    const ratio=document.querySelector('.editor-aspect select');
    await act(async()=>{ratio.value='freeform';ratio.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(document.querySelector('[data-testid="gpu-preview"]').dataset.cropping).toBe('true');
    await act(async()=>{ratio.value='1';ratio.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(document.querySelector('[data-testid="gpu-preview"]').dataset.cropping).toBe('false');
    await act(async()=>buttons().find(b=>b.textContent==='Undo').click());
    await act(async()=>document.querySelector('[aria-label="Close photo editor"]').click());
    expect(document.body.textContent).toContain('Discard unsaved edits?');
    expect(onClose).not.toHaveBeenCalled();
    await act(async()=>buttons().find(b=>b.textContent==='Keep editing').click());
    await act(async()=>buttons().find(b=>b.textContent==='Undo').click());
    expect(document.querySelector('#editor-exposure').value).toBe('0');
    await act(async()=>document.querySelector('[aria-label="Close photo editor"]').click());
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async()=>root.unmount()); div.remove(); delete window.electron; delete global.IS_REACT_ACT_ENVIRONMENT;
  }
  expect(close).toHaveBeenCalledWith('test'); expect(unsubscribe).toHaveBeenCalled();
});
