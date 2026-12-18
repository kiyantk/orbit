import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  useDeferredValue
} from "react";
import ThumbnailImage from "./ThumbnailImage";
import { computeMosaicLayout } from "../mosaicLayout";
import { createMosaicPreloader, MOSAIC_PREFETCH_LIMIT } from "../mosaicPreloader";

const GAP = 0;

// How many extra rows to render above/below the viewport (render buffer)
const OVERSCAN_ROWS = 3;

// ─── Single tile ─────────────────────────────────────────────────────────────
// Keep click callbacks inside the tile so unchanged tile props stay stable.
const Tile = React.memo(({ item, size, onClickItem, priority, imageLoading }) => {
  return (
    <div
      onClick={item?.id ? () => onClickItem(item) : undefined}
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        cursor: "pointer",
        overflow: "hidden",
        backgroundColor: item
            ? "var(--color-surface-base)"
            : "var(--color-surface-sunken)",
        userSelect: "none",
      }}
    >
      {item && (
        <ThumbnailImage
          file={item}
          overview
          key={item.id}
          width={size}
          height={size}
          draggable={false}
          style={{ display: "block", width: "100%", height: "100%", objectFit: "cover" }}
          // Don't decode on the main thread; browser handles async
          decoding="async"
          loading={imageLoading}
          thumbnailPriority={priority}
          fetchPriority={priority === "visible" ? "high" : "low"}
        />
      )}
    </div>
  );
});

// ─── Row of tiles ────────────────────────────────────────────────────────────
const TileRow = React.memo(({ rowIndex, cols, items, totalCount, tileSize, step, onClickItem, priority, imageLoading }) => {
  const startIndex = rowIndex * cols;
  const tiles = [];

  for (let col = 0; col < cols; col++) {
    const index = startIndex + col;
    if (index >= totalCount) break;
    const item = items[col];

    tiles.push(
      <Tile
        key={index}
        item={item}
        size={tileSize}
        onClickItem={onClickItem}
        priority={priority}
        imageLoading={imageLoading}
      />
    );
  }

  return (
    <div
      style={{
        position: "absolute",
        top: rowIndex * step,
        left: 0,
        display: "flex",
        gap: GAP,
      }}
    >
      {tiles}
    </div>
  );
}, (previous, next) => {
  if (previous.rowIndex !== next.rowIndex || previous.cols !== next.cols ||
      previous.totalCount !== next.totalCount || previous.tileSize !== next.tileSize ||
      previous.step !== next.step || previous.onClickItem !== next.onClickItem ||
      previous.priority !== next.priority || previous.imageLoading !== next.imageLoading ||
      previous.items.length !== next.items.length) return false;
  // Compare just this row's items. Holding the full viewport array per row
  // would retain old windows of items as rows enter and leave the viewport.
  for (let index = 0; index < next.items.length; index++) {
    if (previous.items[index] !== next.items[index]) return false;
  }
  return true;
});

function visibleRange(scrollTop, step, totalRows, containerHeight) {
  return {
    first: Math.max(0, Math.floor(scrollTop / step) - OVERSCAN_ROWS),
    last: Math.min(totalRows - 1, Math.ceil((scrollTop + containerHeight) / step) + OVERSCAN_ROWS),
    visibleFirst: Math.max(0, Math.floor(scrollTop / step)),
    visibleLast: Math.min(totalRows - 1, Math.ceil((scrollTop + containerHeight) / step) - 1),
  };
}

function useDebounced(value, delay = 120) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

// ─── Component ────────────────────────────────────────────────────────────────
const OverviewMosaic = ({
  scale,
  imageLoading = "eager",
  mosaicLayout = "mobile",
  fetchItems,
  containerWidth,
  containerHeight,
  scrollTop: controlledScrollTop,
  onSelectItem,
  totalCount,
  onMosaicScroll
}) => {
  const scrollRef = useRef(null);
  const ticking = useRef(false);
  const previousControlledTop = useRef(undefined);
  const previousTop = useRef(controlledScrollTop ?? 0);
  const directionRef = useRef(1);
  const [direction, setDirection] = useState(1);
  const preloaderRef = useRef(null);
  useEffect(() => {
    const preloader = createMosaicPreloader();
    preloaderRef.current = preloader;
    return () => { preloader.dispose(); preloaderRef.current = null; };
  }, []);

  const debouncedScale = useDebounced(scale, 120);
  const deferredWidth = useDeferredValue(containerWidth);

  const layout = useMemo(
    () => computeMosaicLayout(debouncedScale, deferredWidth, totalCount, mosaicLayout),
    [debouncedScale, deferredWidth, totalCount, mosaicLayout]
  );

  const [range, setRange] = useState(() => visibleRange(
    controlledScrollTop ?? 0, layout.step, layout.totalRows, containerHeight,
  ));
  const rangeRef = useRef(range);
  const updateRange = useCallback((top) => {
    const nextDirection = top === previousTop.current ? directionRef.current : top > previousTop.current ? 1 : -1;
    previousTop.current = top;
    if (nextDirection !== directionRef.current) {
      directionRef.current = nextDirection;
      setDirection(nextDirection);
    }
    const next = visibleRange(top, layout.step, layout.totalRows, containerHeight);
    if (next.first !== rangeRef.current.first || next.last !== rangeRef.current.last ||
        next.visibleFirst !== rangeRef.current.visibleFirst || next.visibleLast !== rangeRef.current.visibleLast) {
      rangeRef.current = next;
      setRange(next);
    }
  }, [layout.step, layout.totalRows, containerHeight]);

  // Recalculate after geometry changes, including browser scroll clamping.
  // A geometry change must not reapply an old externally supplied position.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (controlledScrollTop != null && controlledScrollTop !== previousControlledTop.current) {
      el.scrollTop = controlledScrollTop;
    }
    previousControlledTop.current = controlledScrollTop;
    updateRange(el.scrollTop);
  }, [controlledScrollTop, updateRange]);

  // Passive scroll handler — use RAF to throttle state updates to one per frame
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame;

    const onScroll = () => {
      if (!ticking.current) {
        ticking.current = true;
        frame = requestAnimationFrame(() => {
          updateRange(el.scrollTop);
          onMosaicScroll?.(el.scrollTop);
          ticking.current = false;
        });
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      ticking.current = false;
    };
  }, [onMosaicScroll, updateRange]);

  // Click handler with IPC fetch
  const handleClickItem = useCallback(async (item) => {
    if (!item?.id) return;
    try {
      const res = await window.electron.ipcRenderer.invoke("get-item-by-id", item.id);
      if (res?.success && res.item) {
        onSelectItem?.(res.item);
      } else {
        console.warn("Failed to resolve item", res?.error);
      }
    } catch (err) {
      console.error("IPC fetch failed:", err);
    }
  }, [onSelectItem]);

  const { width, tileSize, step, cols, totalHeight } = layout;

  // Which rows are visible (+ overscan buffer)
  const { first: firstVisibleRow, last: lastVisibleRow } = range;

  const startIndex = firstVisibleRow * cols;
  const endIndex = (lastVisibleRow + 1) * cols;
  const visibleItems = fetchItems(startIndex, endIndex);

  useEffect(() => {
    // Load farther than the DOM overscan, but never expand mounted tile count.
    const count = Math.min(MOSAIC_PREFETCH_LIMIT, Math.ceil(Math.min(containerHeight, 500) / step) * cols);
    const start = direction > 0 ? Math.min(totalCount, endIndex) : Math.max(0, startIndex - count);
    const end = direction > 0 ? Math.min(totalCount, start + count) : Math.min(totalCount, startIndex);
    const items = fetchItems(start, end);
    preloaderRef.current?.update(direction > 0 ? items : [...items].reverse());
  }, [direction, startIndex, endIndex, cols, step, totalCount, containerHeight, fetchItems]);

  const visibleRows = [];
  for (let row = firstVisibleRow; row <= lastVisibleRow; row++) {
    const rowStart = row * cols - startIndex;
    visibleRows.push(
      <TileRow
        key={row}
        rowIndex={row}
        cols={cols}
        items={visibleItems.slice(rowStart, rowStart + cols)}
        totalCount={totalCount}
        tileSize={tileSize}
        step={step}
        onClickItem={handleClickItem}
        priority={row >= range.visibleFirst && row <= range.visibleLast ? "visible" : "nearby"}
        imageLoading={imageLoading}
      />
    );
  }

  return (
    <div
      ref={scrollRef}
      style={{
        width: "100%",
        height: "100%",
        overflowY: "auto",
        // Promote to its own compositor layer — scroll happens off main thread
        willChange: "scroll-position",
        position: "relative",
      }}
    >
      <div style={{ display: "flex", justifyContent: "center" }}>
        <div
          style={{
            width: "100%",
            maxWidth: width,
            // Full scroll height so the scrollbar is correct
            height: totalHeight,
            position: "relative",
          }}
        >
          {visibleRows}
        </div>
      </div>
    </div>
  );
};

export default OverviewMosaic;
