import React, { useEffect, useState } from "react";
import Popup from "./Popup";

const INLINE_PEOPLE_LIMIT = 10;

function calendarDate(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})(?:$|[ T])/);
  if (!match || match[1].startsWith("0000")) return null;
  const date = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return null;
  return match[1].split("-").map(Number);
}

function personLabel(person, item) {
  const name = person.name || `Person ${person.id}`;
  const birth = calendarDate(person.birthDate);
  if (!birth) return name;
  let taken = calendarDate(item.create_date_local);
  if (!taken) {
    const epoch = item.create_date ?? Math.min(item.created ?? Infinity, item.modified ?? Infinity);
    const date = new Date(epoch * 1000);
    if (!Number.isFinite(date.getTime())) return name;
    taken = [date.getFullYear(), date.getMonth() + 1, date.getDate()];
  }
  let age = taken[0] - birth[0];
  if (taken[1] < birth[1] || (taken[1] === birth[1] && taken[2] < birth[2])) age--;
  return age >= 0 ? `${name} (${age})` : name;
}

export default function PeopleMetadata({ item, currentSettings, panelKey }) {
  const [result, setResult] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const requestedMinimum = Number(currentSettings?.peopleMinPhotos);
  const minimumPhotos = Number.isFinite(requestedMinimum)
    ? Math.min(1000, Math.max(1, Math.floor(requestedMinimum)))
    : 1;
  const includeHidden = !!currentSettings?.showHiddenPeople;
  const fileId = item?.id;
  const requestKey = `${fileId}:${minimumPhotos}:${includeHidden}:${panelKey ?? ""}`;

  useEffect(() => {
    let cancelled = false;
    setShowAll(false);
    if (!fileId) return undefined;
    window.electron.ipcRenderer.invoke("people:get-file-metadata", { fileId, minimumPhotos, includeHidden })
      .then((response) => {
        if (!cancelled) setResult({ requestKey, people: response?.success ? response.data ?? [] : [] });
      })
      .catch(() => {
        if (!cancelled) setResult({ requestKey, people: [] });
      });
    return () => { cancelled = true; };
  }, [fileId, minimumPhotos, includeHidden, panelKey, requestKey]);

  const people = result?.requestKey === requestKey ? result.people : [];
  if (!people.length) return null;
  const labels = people.map((person) => ({ id: person.id, label: personLabel(person, item) }));

  return (
    <>
      <div className="metadata-row metadata-row-People">
        <span className="metadata-label">People</span>
        <div className="metadata-value">
          <ul className="preview-people-list" aria-label="People in this image">
            {labels.slice(0, INLINE_PEOPLE_LIMIT).map(({ id, label }) => <li key={id} title={label}>{label}</li>)}
            {people.length > INLINE_PEOPLE_LIMIT && (
              <li><button type="button" className="preview-people-more" onClick={() => setShowAll(true)}>
                + {people.length - INLINE_PEOPLE_LIMIT} more
              </button></li>
            )}
          </ul>
        </div>
      </div>
      {showAll && (
        <Popup
          title="People in this image"
          width="min(480px, calc(100vw - 48px))"
          bodyStyle={{ maxHeight: "calc(100vh - 180px)", overflowY: "auto" }}
          actions={[{ label: "Close", kind: "secondary", onClick: () => setShowAll(false) }]}
        >
          <ul className="preview-people-popup-list">
            {labels.map(({ id, label }) => <li key={id}>{label}</li>)}
          </ul>
        </Popup>
      )}
    </>
  );
}
