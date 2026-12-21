import React, { useState, useRef, useEffect, useReducer, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSliders, faXmark } from '@fortawesome/free-solid-svg-icons';
import MenuBar from '../MenuBar';
import ConfirmPopup from '../ConfirmPopup';
import AdjustmentSidebar from './AdjustmentSidebar';
import EditorPreview from './EditorPreview';
import ExportTileSurface from './ExportTileSurface';
import { DEFAULTS, createHistory, historyReducer, equal, outputSize } from '../../photoEditor/state';
import { createEditorSession, releaseEditorSession } from '../../photoEditor/session';
import './PhotoEditor.css';

const api = () => window.electron.photoEditor;
const checked = result => { if (!result.success) throw new Error(result.error); return result; };

class PreviewBoundary extends React.Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { this.props.onError?.(error); }
  render() { return this.state.error ? <p role="alert">GPU preview failed: {this.state.error.message}. Close and reopen the editor to retry.</p> : this.props.children; }
}

export default function PhotoEditor({ item, onClose }) {
  const [history, dispatch] = useReducer(historyReducer, undefined, createHistory);
  const [saved, setSaved] = useState(DEFAULTS), [source, setSource] = useState(null);
  const [before, setBefore] = useState(false), [cropping, setCropping] = useState(false);
  const [straightening, setStraightening] = useState(false);
  const [error, setError] = useState(''), [status, setStatus] = useState('Preparing full-resolution image…');
  const [busy, setBusy] = useState(false), [discard, setDiscard] = useState(false);
  const [format, setFormat] = useState('jpeg'), [quality, setQuality] = useState(95);
  const [gpuLimit, setGpuLimit] = useState(0);
  const root = useRef(null), token = useRef(null), cancelled = useRef(false), tileRenderer = useRef(null), exportAbort = useRef(null), closeWindow = useRef(false);
  const sessionRef=useRef(null);
  const state = history.value;
  const fail = useCallback(e => { setError(e.message || String(e)); }, []);

  useEffect(() => {
    let active=true;
    let session=sessionRef.current;
    if(!session || session.id!==item.id || session.closing || session.failed) {
      session=createEditorSession(api(),item.id,session);
      sessionRef.current=session;
      token.current=null;
      setSource(null);setGpuLimit(0);setError('');setStatus('Preparing full-resolution image…');
    }
    session.active=true;
    session.promise.then(result => {
      if (!active || !result) return;
      token.current=result.token;
      const base=`http://localhost:54055/photo-editor/${result.token}/`;
      const factor=Math.min(1,2048/Math.max(result.width,result.height));
      setSource(current=>current?.token===result.token?current:{...result,url:base+'preview.png',master:base+'master.png',textureWidth:result.previewWidth||Math.max(1,Math.round(result.width*factor)),textureHeight:result.previewHeight||Math.max(1,Math.round(result.height*factor))});
      if(!session.presented) { session.presented=true;setFormat(result.alpha?'png':'jpeg');setStatus(''); }
    }).catch(e => { if(active) { fail(e); setStatus(''); } });
    return () => { active=false; cancelled.current=true; exportAbort.current?.abort(); releaseEditorSession(session).catch(()=>{}); };
  }, [item.id, fail]);

  // The editor is portaled outside .App: make every underlying application
  // control inert and restore the previous focus when returning to the viewer.
  useEffect(() => {
    const app=document.querySelector('.App'), previous=document.activeElement;
    if(app) app.inert=true;
    root.current?.querySelector('.editor-close')?.focus();
    return () => { if(app) app.inert=false; previous?.focus?.(); };
  }, []);
  const leave = useCallback(async () => {
    await api().close(token.current || undefined);
    token.current=null;
    if(closeWindow.current) await api().confirmWindowClose();
    else onClose();
  }, [onClose]);
  const requestClose = useCallback(() => {
    if(busy) { closeWindow.current=false; setError('Cancel the export before closing the editor.'); return; }
    if(!equal(state,saved)) setDiscard(true); else leave();
  }, [busy,state,saved,leave]);
  useEffect(() => window.electron.ipcRenderer.on('check-unsaved-changes', () => { closeWindow.current=true; requestClose(); }), [requestClose]);
  useEffect(() => {
    if(!discard) return;
    const previous=document.activeElement;
    root.current?.querySelector('.welcome-popup button')?.focus();
    return () => previous?.focus?.();
  }, [discard]);
  useEffect(() => {
    const key=e => {
      if(e.key==='Tab') {
        const scope=discard?root.current.querySelector('.welcome-popup'):root.current;
        const buttons=[...scope.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')].filter(el=>el.getClientRects().length);
        if(!buttons.length) return;
        const index=buttons.indexOf(document.activeElement);
        if(e.shiftKey && index<=0) { e.preventDefault(); buttons[buttons.length-1].focus(); }
        else if(!e.shiftKey && index===buttons.length-1) { e.preventDefault(); buttons[0].focus(); }
      }
      // Stop gallery/window-level shortcuts while leaving native input editing intact.
      if(e.key==='Escape') { e.preventDefault(); e.stopPropagation(); if(discard) { setDiscard(false); closeWindow.current=false; } else if(cropping) setCropping(false); else requestClose(); }
      if(discard) return;
      if(e.target.matches('input,textarea,select')) return;
      if((e.ctrlKey||e.metaKey) && !busy) {
        if(e.key.toLowerCase()==='z') { e.preventDefault(); e.stopPropagation(); dispatch({type:e.shiftKey?'redo':'undo'}); }
        if(e.key.toLowerCase()==='y') { e.preventDefault(); e.stopPropagation(); dispatch({type:'redo'}); }
      }
    };
    document.addEventListener('keydown',key,true);
    return () => document.removeEventListener('keydown',key,true);
  }, [busy,discard,cropping,requestClose]);

  const cancel = async () => {
    cancelled.current=true;
    exportAbort.current?.abort();
    if(token.current) await api().cancel(token.current);
  };
  const save = async () => {
    setError(''); setStatus('Choose where to save the edited copy…'); setBusy(true); cancelled.current=false;
    const abort = new AbortController(); exportAbort.current = abort;
    const snapshot=state, size=outputSize(source,state);
    try {
      if(gpuLimit<64) throw new Error('The graphics device cannot allocate an export tile.');
      const tileEdge=Math.min(1024,Math.floor((gpuLimit-8)/2));
      const job=checked(await api().begin({token:token.current,...size,format,quality,geometry:snapshot,tileEdge}));
      if(job.canceled || cancelled.current) { setStatus(job.canceled?'Save cancelled.':'Export cancelled.'); return; }
      for(let index=0;index<job.total;index++) {
        if(cancelled.current) throw new Error('Export cancelled.');
        setStatus(`Rendering copy… ${Math.round(index/job.total*100)}%`);
        const tile=checked(await api().nextTile({token:token.current,jobId:job.jobId,index}));
        if(cancelled.current) throw new Error('Export cancelled.');
        if (!tileRenderer.current) throw new Error('Export renderer is not ready.');
        const bytes=await tileRenderer.current.render({ state:snapshot, output:size, tile }, abort.signal);
        if(cancelled.current) throw new Error('Export cancelled.');
        checked(await api().putTile({token:token.current,jobId:job.jobId,index,bytes}));
      }
      if(cancelled.current) throw new Error('Export cancelled.');
      setStatus('Encoding and saving copy…');
      const result=checked(await api().finish({token:token.current,jobId:job.jobId}));
      setSaved(snapshot); setStatus(`Saved copy: ${result.filePath}`);
    } catch(e) { if(!cancelled.current) fail(e); setStatus(cancelled.current?'Export cancelled.':''); }
    finally {
      exportAbort.current=null;
      if(token.current) await api().cancel(token.current).catch(()=>{});
      setBusy(false);
    }
  };
  const ready = useCallback(surface => {
    const gl=surface.gl;
    const limits=[gl.getParameter(gl.MAX_TEXTURE_SIZE),gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),...gl.getParameter(gl.MAX_VIEWPORT_DIMS)];
    setGpuLimit(Math.min(...limits));
  }, []);
  return createPortal(<div className="photo-editor" role="dialog" aria-modal="true" aria-label={`Edit ${item.filename}`} ref={root} onKeyDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
    <div inert={discard}><MenuBar /></div>
    <div className="editor-toolbar" inert={discard}>
      <div className="editor-identity">
        <span className="editor-icon" role="img" aria-label="Photo editor"><FontAwesomeIcon icon={faSliders} /></span>
        <span className="editor-title" title={item.filename}>{item.filename}</span>
      </div>
      <div className="editor-toolbar-options">
        <div className="editor-history-controls" role="group" aria-label="Editing controls">
          <button disabled={busy||!history.past.length} onClick={()=>dispatch({type:'undo'})} title="Undo (Ctrl/Cmd+Z)">Undo</button>
          <button disabled={busy||!history.future.length} onClick={()=>dispatch({type:'redo'})} title="Redo (Ctrl/Cmd+Shift+Z)">Redo</button>
          <button aria-pressed={before} onClick={()=>setBefore(!before)} title="Show original colors with current geometry">Before</button>
          <button disabled={busy} onClick={()=>dispatch({type:'commit',patch:DEFAULTS})}>Reset all</button>
        </div>
        <div className="editor-export-options" role="group" aria-label="Export options">
          <label>Format <select disabled={busy} value={format} onChange={e=>setFormat(e.target.value)}><option value="jpeg">JPEG (white background)</option><option value="png">PNG</option></select></label>
          {format==='jpeg' && <label>Quality <input aria-label="JPEG quality" type="number" min="1" max="100" value={quality} disabled={busy} onChange={e=>setQuality(Math.max(1,Math.min(100,Number(e.target.value)||95)))} /></label>}
        </div>
      </div>
      <div className="editor-close-section"><button className="editor-close" aria-label="Close photo editor" title="Close photo editor" onClick={requestClose}><FontAwesomeIcon icon={faXmark} /></button></div>
    </div>
    <div className="editor-body" inert={discard}>
      {source && <AdjustmentSidebar state={state} dispatch={dispatch} source={source} cropping={cropping} setCropping={setCropping} onStraightenActivity={setStraightening} disabled={busy} />}
      {source && <PreviewBoundary key={source.token} onError={fail}><EditorPreview source={source} state={state} before={before} cropping={!busy&&cropping} showGrid={!busy&&straightening} dispatch={dispatch} onReady={ready} onError={fail} gpuLimit={gpuLimit} /></PreviewBoundary>}
    </div>
    <div className="editor-status" inert={discard}>
      <div className="editor-status-messages">{status && <span role="status">{status}</span>}{error && <span role="alert">{error}</span>}</div>
      <div className="editor-status-actions">
        {busy && <button className="settings-cancel-btn" style={{backgroundColor:'var(--color-surface-raised)'}} onClick={cancel}>Cancel export</button>}
        <button className="settings-save-btn editor-save" disabled={!source||busy||!gpuLimit} onClick={save}>Save copy</button>
      </div>
    </div>
    {busy && source && <div className="editor-export-surface" aria-hidden="true"><PreviewBoundary onError={fail}>
      <ExportTileSurface ref={tileRenderer} source={source} edge={Math.min(1024,Math.floor((gpuLimit-8)/2))} onError={fail} />
    </PreviewBoundary></div>}
    {discard && <ConfirmPopup maxWidth={460} title="Discard unsaved edits?" message="Your original image will remain unchanged." confirmLabel="Discard edits" cancelLabel="Keep editing"
      onConfirm={leave} onCancel={()=>{setDiscard(false);closeWindow.current=false;}} />}
  </div>,document.body);
}
