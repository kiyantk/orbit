export const GROUPS = {
  Light: ['exposure', 'brightness', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'],
  Color: ['warmth', 'tint', 'saturation', 'vibrance'],
  Detail: ['sharpness'],
  Effects: ['vignette', 'grain'],
};
export const RANGES = Object.fromEntries(Object.values(GROUPS).flat().map(key => [key,
  key === 'exposure' ? [-4, 4, 0.05] : ['sharpness', 'vignette', 'grain'].includes(key) ? [0, 100, 1] : [-100, 100, 1]]));
export const DEFAULTS = Object.freeze({ ...Object.fromEntries(Object.keys(RANGES).map(key => [key, 0])),
  turn: 0, angle: 0, flipX: false, flipY: false, crop: { x: 0, y: 0, width: 1, height: 1 }, seed: 17 });
export const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function outputSize(source, state) {
  const width = state.turn % 2 ? source.height : source.width;
  const height = state.turn % 2 ? source.width : source.height;
  return { width: Math.max(1, Math.floor(width * state.crop.width)), height: Math.max(1, Math.floor(height * state.crop.height)) };
}
export function aspectCrop(source, state, ratio) {
  if (!ratio) return { ...DEFAULTS.crop };
  const width = state.turn % 2 ? source.height : source.width;
  const height = state.turn % 2 ? source.width : source.height;
  const actual = width / height;
  const w = Math.min(1, ratio / actual), h = Math.min(1, actual / ratio);
  return { x: (1 - w) / 2, y: (1 - h) / 2, width: w, height: h };
}
export function createHistory(value = DEFAULTS) { return { past: [], value, future: [], start: null }; }
export function historyReducer(state, action) {
  switch (action.type) {
    case 'begin': return state.start ? state : { ...state, start: state.value };
    case 'change': return { ...state, value: { ...state.value, ...action.patch } };
    case 'cancel': return state.start ? { ...state, value: state.start, start: null } : state;
    case 'commit': {
      const start = state.start || state.value;
      const value = action.patch ? { ...state.value, ...action.patch } : state.value;
      return equal(start, value) ? { ...state, start: null } : { past: [...state.past, start].slice(-100), value, future: [], start: null };
    }
    case 'undo': return !state.past.length ? state : { past: state.past.slice(0, -1), value: state.past[state.past.length - 1], future: [state.value, ...state.future], start: null };
    case 'redo': return !state.future.length ? state : { past: [...state.past, state.value], value: state.future[0], future: state.future.slice(1), start: null };
    default: return state;
  }
}
