export function computeMosaicLayout(scale, containerWidth, totalCount, mode = "mobile") {
  let width = Math.min(containerWidth, 400);
  if (mode === "wide") {
    width = containerWidth < 1300 ? containerWidth * 0.9 : 1200;
  } else if (mode === "full") {
    width = containerWidth;
  }
  const tileSize = Math.max(14, 42 * (scale / 0.4));
  const step = tileSize;
  const cols = Math.max(1, Math.floor(width / step));
  const totalRows = Math.ceil(totalCount / cols);
  return { width, tileSize, step, cols, totalRows, totalHeight: totalRows * step };
}
