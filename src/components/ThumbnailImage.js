import React, { useState } from "react";
import { prioritizeThumbnail, useThumbnailSource } from "../thumbnailUpdates";

export default function ThumbnailImage({ file, overview = false, fallback = null, onError, ...props }) {
  const id = typeof file === "number" ? file : file?.id;
  const source = useThumbnailSource(file, overview);
  const base = useThumbnailSource(file);
  const [failed, setFailed] = useState([]);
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
