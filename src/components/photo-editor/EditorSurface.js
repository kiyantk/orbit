import React, { useRef } from 'react';
import { Surface } from 'gl-react-dom';
import { Node } from 'gl-react';
import { shaders, uniforms } from '../../photoEditor/shaders';

export default function EditorSurface({ source, state, size, before, exporting = false, onReady, onError, onDraw }) {
  const surface = useRef(null);
  return <Surface ref={surface} width={size.width} height={size.height} pixelRatio={1}
    preload={[source.url]} webglContextAttributes={{ preserveDrawingBuffer: exporting, alpha: true, premultipliedAlpha: false }}
    onLoad={() => onReady?.(surface.current)} onLoadError={onError}
    onContextLost={() => onError(new Error('The graphics context was lost. Close and reopen the editor to retry; your original is unchanged.'))}>
    <Node shader={shaders.edit} uniforms={uniforms(source, state, size, before)} blendFunc={{ src: 'one', dst: 'zero' }} onDraw={()=>onDraw?.(surface.current)} />
  </Surface>;
}
