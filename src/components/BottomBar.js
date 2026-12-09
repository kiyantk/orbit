import React, { useState, useEffect } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faPhotoFilm,
  faMagnifyingGlass,
  faLocationDot,
  faPanorama,
  faUserGroup,
  faTag,
} from "@fortawesome/free-solid-svg-icons";

const COUNT_VIEWS = new Set(["explore", "map", "memories", "places", "people", "tags"]);
const VIEW_ICONS = {
  explore: faPhotoFilm,
  map: faLocationDot,
  memories: faPanorama,
  places: faLocationDot,
  people: faUserGroup,
  tags: faTag,
};

const BottomBar = ({ explorerScale, filteredCount, activeView, viewCount }) => {
  const [photoCount, setPhotoCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let requestId = 0;
    let refreshTimeout;

    const fetchPhotoCount = async () => {
      const currentRequestId = ++requestId;
      try {
        if (window.electron?.ipcRenderer) {
          const count = await window.electron.ipcRenderer.invoke("get-indexed-files-count");
          if (!cancelled && currentRequestId === requestId) setPhotoCount(count);
        }
      } catch (err) {
        console.error("Failed to fetch photo count:", err);
      }
    };

    // Coalesce progress events so indexing refreshes the total without a query
    // for every file. The last event also refreshes it when indexing finishes.
    const handleIndexingProgress = () => {
      clearTimeout(refreshTimeout);
      refreshTimeout = setTimeout(fetchPhotoCount, 250);
    };

    fetchPhotoCount();
    const interval = setInterval(fetchPhotoCount, 10000);
    const unsubscribe = window.electron?.ipcRenderer?.on("indexing-progress", handleIndexingProgress);

    return () => {
      cancelled = true;
      clearInterval(interval);
      clearTimeout(refreshTimeout);
      unsubscribe?.();
    };
  }, [activeView, filteredCount]);

  const count = activeView === "explore"
    ? { total: photoCount, filtered: filteredCount }
    : viewCount;
  const hasCount = COUNT_VIEWS.has(activeView) && count && Number.isFinite(count.total);
  const hasFilteredCount =
    hasCount &&
    Number.isFinite(count.filtered) &&
    count.filtered !== count.total;
  const countIcon = VIEW_ICONS[activeView];

  return (
    <div className="bottom-bar">
      <div className="bottom-bar-left">
        {hasCount && (
          <div className="bottom-bar-media-counter">
            <FontAwesomeIcon icon={countIcon} />
            <span>{count.total} {hasFilteredCount ? `(${count.filtered})` : ""}</span>
          </div>
        )}
      </div>

      <div className="bottom-bar-right">
        { activeView === "explore" && Number(explorerScale) !== 1 ? (
          <div className="bottom-bar-scale-counter">
            <FontAwesomeIcon icon={faMagnifyingGlass} />
            <span>{Number(explorerScale * 100).toFixed(0) + '%'}</span>
          </div>
        ) : ('') }
      </div>
    </div>
  );
};

export default BottomBar;
