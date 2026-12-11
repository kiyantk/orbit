import React, { useState } from "react";
import { prioritizeThumbnail, useThumbnailSource } from "../thumbnailUpdates";

export default function ThumbnailImage({ file, overview = false, fallback = null, onError, ...props }) {
  const source = useThumbnailSource(file, overview);
  const base = useThumbnailSource(file);
  const [failed, setFailed] = useState([]);
  const src = failed.includes(source) && overview && source !== base ? base : source;
  if (!src || failed.includes(src)) return fallback;
  return <img {...props} key={src} src={src} alt={props.alt || ""} onError={event => {
    setFailed(previous => [...previous.slice(-3), src]);
    prioritizeThumbnail(typeof file === "number" ? file : file?.id);
    onError?.(event);
  }} />;
}
