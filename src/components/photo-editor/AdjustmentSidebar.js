import React from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronRight, faRotateLeft, faRotateRight } from '@fortawesome/free-solid-svg-icons';
import { DEFAULTS, GROUPS, RANGES, aspectCrop } from '../../photoEditor/state';

const label = key => ({ warmth: 'Temperature / warmth', grain: 'Film grain', angle: 'Straighten' }[key] || key[0].toUpperCase()+key.slice(1));
export function Slider({ name, value, range, dispatch, onActivity }) {
  const [min, max, step] = range;
  const begin = () => { dispatch({ type:'begin' }); onActivity?.(true); };
  const commit = () => { dispatch({ type:'commit' }); onActivity?.(false); };
  const change = e => {
    if (e.target.value === '') return;
    const n = Number(e.target.value);
    if (Number.isFinite(n)) dispatch({ type: 'change', patch: { [name]: Math.max(min, Math.min(max, n)) } });
  };
  return <div className="editor-adjustment">
    <label htmlFor={`editor-${name}`}>{label(name)}</label>
    <input aria-label={`${label(name)} value`} type="number" min={min} max={max} step={step} value={value}
      onFocus={begin} onChange={change}
      onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
    <input id={`editor-${name}`} type="range" min={min} max={max} step={step} value={value}
      onFocus={() => onActivity?.(true)}
      onPointerDown={e => { e.currentTarget.setPointerCapture?.(e.pointerId); begin(); }}
      onKeyDown={begin} onKeyUp={commit}
      onChange={change} onPointerUp={commit} onBlur={commit}
      onPointerCancel={() => { dispatch({ type:'cancel' }); onActivity?.(false); }}
      onDoubleClick={() => dispatch({ type: 'commit', patch: { [name]: DEFAULTS[name] } })} />
  </div>;
}

const RATIOS=[['1:1',1],['4:3',4/3],['3:2',1.5],['16:9',16/9],['3:4',.75],['2:3',2/3],['9:16',9/16]];
export default function AdjustmentSidebar({ state, dispatch, source, cropping, setCropping, onStraightenActivity, disabled }) {
  const commit = patch => dispatch({ type: 'commit', patch });
  const {crop}=state;
  const fullCrop=crop.x===0&&crop.y===0&&crop.width===1&&crop.height===1;
  const aspect=(state.turn%2?source.height/source.width:source.width/source.height)*crop.width/crop.height;
  const ratio=cropping?'freeform':fullCrop?'':String(RATIOS.find(([,value])=>Math.abs(value-aspect)<.001)?.[1]||'custom');
  return <fieldset className="editor-sidebar" disabled={disabled}>
    {Object.entries(GROUPS).map(([group, controls]) => <details key={group} open={group === 'Light'}>
      <summary><FontAwesomeIcon icon={faChevronRight} />{group}</summary>
      <button className="editor-section-reset" onClick={() => commit(Object.fromEntries(controls.map(key => [key, DEFAULTS[key]])))}>Reset {group.toLowerCase()}</button>
      {controls.map(key => <Slider key={key} name={key} value={state[key]} range={RANGES[key]} dispatch={dispatch} />)}
    </details>)}
    <details open><summary><FontAwesomeIcon icon={faChevronRight} />Geometry</summary>
      <button className="editor-section-reset" onClick={() => { setCropping(false); commit({ turn: 0, angle: 0, flipX: false, flipY: false, crop: DEFAULTS.crop }); }}>Reset geometry</button>
      <div className="editor-geometry-buttons">
        <button onClick={() => commit({ turn: (state.turn+3)%4, crop: DEFAULTS.crop })} aria-label="Rotate left"><FontAwesomeIcon icon={faRotateLeft} /> 90°</button>
        <button onClick={() => commit({ turn: (state.turn+1)%4, crop: DEFAULTS.crop })} aria-label="Rotate right"><FontAwesomeIcon icon={faRotateRight} /> 90°</button>
        <button aria-pressed={state.flipX} onClick={() => commit({ flipX: !state.flipX })}>Flip horizontal</button>
        <button aria-pressed={state.flipY} onClick={() => commit({ flipY: !state.flipY })}>Flip vertical</button>
      </div>
      <Slider name="angle" value={state.angle} range={[-20,20,0.1]} dispatch={dispatch} onActivity={onStraightenActivity} />
      <label className="editor-aspect">Crop
        <select value={ratio} onChange={e => {
          const value=e.target.value;
          setCropping(value==='freeform');
          if(value!=='freeform') commit({ crop:aspectCrop(source,state,Number(value)) });
        }}>
          <option value="">Original / reset crop</option>
          <option value="freeform">Freeform</option>
          {ratio==='custom' && <option value="custom" disabled>Custom crop</option>}
          {RATIOS.map(([name,value]) => <option key={name} value={value}>{name}</option>)}
        </select>
      </label>
      <p className="editor-hint">{cropping ? 'Drag a rectangle on the preview to crop. Escape leaves crop mode.' : 'Straighten automatically trims corners. Double-click the preview to fit.'}</p>
    </details>
  </fieldset>;
}
