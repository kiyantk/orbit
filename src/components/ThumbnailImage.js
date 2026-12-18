import React, { useEffect, useRef, useState } from "react";
import { prioritizeThumbnail, useThumbnailSources } from "../thumbnailUpdates";

export default function ThumbnailImage({ file, overview = false, thumbnailPriority = "visible", fallback = null, onError, ...props }) {
  const id = typeof file === "number" ? file : file?.id;
  const { source, base } = useThumbnailSources(file, overview, thumbnailPriority);
  const [failed, setFailed] = useState([]);
  const retries = useRef({ key: null, count: 0 });
  useEffect(() => {
    const key = `${source}|${base}`;
    if (retries.current.key !== key) retries.current = { key, count: 0 };
    if (!source || !failed.includes(source) || !failed.includes(base) || retries.current.count >= 2) return;
    // A busy protocol response or transient read failure must not permanently
    // hide an unchanged revision. Retry without changing the cache URL.
    const timer = setTimeout(() => {
      retries.current.count++;
      setFailed(previous => previous.filter(url => url !== source && url !== base));
    }, 1000 * (2 ** retries.current.count));
    return () => clearTimeout(timer);
  }, [source, base, failed]);
  const src = failed.includes(source) && overview && source !== base ? base : source;
  if (!src || failed.includes(src)) return fallback;
  // Keep the decoded image while its revision or overview URL changes. Reset
  // only when a virtualized cell is reused for a different file.
  return <img {...props} key={id} src={src} alt={props.alt || ""} onError={event => {
    setFailed(previous => [...previous.slice(-3), src]);
    prioritizeThumbnail(id);
    onError?.(event);
  }} />;
}
