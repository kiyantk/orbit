import React, { forwardRef, memo, useImperativeHandle, useMemo, useRef } from 'react';
import { Surface } from 'gl-react-dom';
import { Node } from 'gl-react';
import { shaders, uniforms } from '../../photoEditor/shaders';
import { DEFAULTS } from '../../photoEditor/state';

// Pixel buffers NEVER enter React props/state. Development performance tracks
// may stringify/clone props; typed arrays there can produce huge retained entries.
const ExportTileSurface = memo(forwardRef(function ExportTileSurface({ source, edge, onError }, ref) {
  const surface = useRef(null), node = useRef(null), failure = useRef(null);
  const canvas = useMemo(() => document.createElement('canvas'), []);
  const initial = useMemo(() => {
    canvas.width = 1; canvas.height = 1;
    return uniforms({ ...source, url: () => canvas }, DEFAULTS, { width: edge, height: edge });
  }, [source, edge, canvas]);
  useImperativeHandle(ref, () => ({
    async render({ tile, state, output }, signal) {
      const deadline = performance.now() + 20000;
      while (!node.current || !surface.current?.glIsAvailable()) {
        if (signal?.aborted) throw new Error('Export cancelled.');
        if (failure.current) throw failure.current;
        if (performance.now() > deadline) throw new Error('Export graphics context did not become ready.');
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      if (signal?.aborted) throw new Error('Export cancelled.');
      if (failure.current) throw failure.current;
      const r = tile.region;
      if (canvas.width !== r.width) canvas.width = r.width;
      if (canvas.height !== r.height) canvas.height = r.height;
      const pixels = new Uint8ClampedArray(tile.bytes.buffer, tile.bytes.byteOffset, tile.bytes.byteLength);
      canvas.getContext('2d').putImageData(new ImageData(pixels, r.width, r.height), 0, 0);
      const input = { ...source, url: canvas, textureWidth: source.width, textureHeight: source.height, outputSize: output,
        // Fixed framebuffer; last tiles occupy its top-left rectangle. Padding
        // is not exported, and global coordinates stay identical at every size.
        tile: [tile.left/output.width, tile.top/output.height, edge/output.width, edge/output.height],
        rect: [r.left/source.width, r.top/source.height, r.width/source.width, r.height/source.height] };
      node.current.setDrawProps({ uniforms: uniforms(input, state, { width: edge, height: edge }) });
      surface.current.redraw(); surface.current.flush();
      if (failure.current) throw failure.current;
      const capture = surface.current.capture(0, edge-tile.height, tile.width, tile.height);
      const bytes = new Uint8Array(tile.width*tile.height*4);
      for (let y=0; y<tile.height; y++) {
        const offset = capture.offset + y*capture.stride[1];
        bytes.set(capture.data.subarray(offset, offset+tile.width*4), y*tile.width*4);
      }
      return bytes;
    },
  }), [source, edge, canvas]);
  const fail = error => { failure.current = error; onError(error); };
  return <Surface ref={surface} width={edge} height={edge} pixelRatio={1}
    webglContextAttributes={{ preserveDrawingBuffer: false, alpha: true, premultipliedAlpha: false }}
    onLoadError={fail} onContextLost={() => fail(new Error('Export graphics context was lost.'))}>
    <Node ref={node} shader={shaders.edit} uniforms={initial} blendFunc={{ src: 'one', dst: 'zero' }} />
  </Surface>;
}));
export default ExportTileSurface;
