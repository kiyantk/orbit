import React, { act } from "react";
import { createRoot } from "react-dom/client";
import PreviewPanel from "../components/PreviewPanel";
import { DEFAULT_PREVIEW_METADATA_FIELDS, PREVIEW_METADATA_FIELDS } from "../components/previewMetadata";

jest.mock("react-leaflet", () => {
  const React = require("react");
  return {
    MapContainer: ({ children }) => <div>{children}</div>,
    TileLayer: () => null,
    Marker: () => null,
  };
});

let container;
let root;
let props;
let people;
let invoke;

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { delete global.IS_REACT_ACT_ENVIRONMENT; });

beforeEach(() => {
  people = [{ id: 1, name: "Alex", birthDate: "2000-06-15", itemCount: 350 }];
  invoke = jest.fn(async (channel, options) => {
    if (channel === "people:get-file-metadata") return {
      success: true,
      data: people.filter((person) => person.itemCount >= options.minimumPhotos && (options.includeHidden || !person.hidden)),
    };
    if (channel === "get-country-name") return null;
    if (channel === "location:get-for-files") return { success: true, rows: [] };
    if (channel === "tags:get-all") return [];
    throw new Error(`Unexpected IPC channel: ${channel}`);
  });
  window.electron = { ipcRenderer: { invoke } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    item: {
      id: 11, filename: "photo.jpg", path: "photos/photo.jpg", file_type: "image",
      create_date_local: "2024-06-14 12:00:00",
    },
    currentSettings: { previewMetadataFields: ["people"], peopleMinPhotos: 1 },
    panelKey: 0,
    isMuted: true,
    setIsMuted: jest.fn(),
    setForceFullscreen: jest.fn(),
    selectedItemAvailable: true,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
});

async function renderPanel(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<PreviewPanel {...props} />));
}

function inlineNames() {
  return Array.from(container.querySelectorAll(".preview-people-list > li"), (line) => line.textContent);
}

test.each([
  ["unset settings", undefined],
  ["older settings", {}],
  ["saved defaults", { previewMetadataFields: DEFAULT_PREVIEW_METADATA_FIELDS }],
  ["disabled fields", { previewMetadataFields: [] }],
])("People is off by default with %s and does not request recognition data", async (_, currentSettings) => {
  await renderPanel({ currentSettings });
  expect(container.querySelector(".metadata-row-People")).toBeNull();
  expect(invoke.mock.calls.some(([channel]) => channel === "people:get-file-metadata")).toBe(false);
  expect(PREVIEW_METADATA_FIELDS.find(({ id }) => id === "people").label).toBe("People");
  expect(DEFAULT_PREVIEW_METADATA_FIELDS).not.toContain("people");
});

test("lists each person with their age at the image's date when available", async () => {
  people = [
    ...people,
    { id: 2, name: "Birthday", birthDate: "2000-06-14", itemCount: 3 },
    { id: 3, name: "Baby", birthDate: "2024-06-14", itemCount: 3 },
    { id: 4, name: "No birthdate", birthDate: null, itemCount: 3 },
    { id: 5, name: null, birthDate: "1990-01-01", itemCount: 3 },
  ];
  await renderPanel();
  expect(inlineNames()).toEqual(["Alex (23)", "Birthday (24)", "Baby (0)", "No birthdate", "Person 5 (34)"]);
});

test("uses the fallback file date when the taken date is missing", async () => {
  await renderPanel({ item: {
    ...props.item, create_date_local: null,
    created: new Date(2024, 5, 14, 12).getTime() / 1000,
    modified: new Date(2024, 5, 16, 12).getTime() / 1000,
  } });
  expect(inlineNames()).toEqual(["Alex (23)"]);
});

test.each([
  ["unknown image date", {}, "2000-06-15"],
  ["invalid birthdate", { create_date_local: "2024-06-14" }, "2000-02-30"],
  ["image before birth", { create_date_local: "1999-06-14" }, "2000-06-15"],
])("omits unavailable ages for %s", async (_, dates, birthDate) => {
  people[0].birthDate = birthDate;
  await renderPanel({ item: { id: 11, path: "photo.jpg", filename: "photo.jpg", file_type: "image", ...dates } });
  expect(inlineNames()).toEqual(["Alex"]);
});

test("shows ten names and an eleventh line opening the full list", async () => {
  people = Array.from({ length: 13 }, (_, index) => ({ id: index + 1, name: `Guest ${index + 1}`, itemCount: 250 }));
  await renderPanel();
  expect(inlineNames()).toEqual([...people.slice(0, 10).map(({ name }) => name), "+ 3 more"]);
  await act(async () => container.querySelector(".preview-people-more").click());
  expect(container.querySelector(".welcome-popup h2").textContent).toBe("People in this image");
  expect(Array.from(container.querySelectorAll(".preview-people-popup-list li"), (line) => line.textContent))
    .toEqual(people.map(({ name }) => name));
  await act(async () => container.querySelector(".popup-bottom-bar button").click());
  expect(container.querySelector(".welcome-popup")).toBeNull();
});

test("does not show a more button when exactly ten people match", async () => {
  people = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, name: `Guest ${index + 1}`, itemCount: 1 }));
  await renderPanel();
  expect(inlineNames()).toHaveLength(10);
  expect(container.querySelector(".preview-people-more")).toBeNull();
});

test("uses the same minimum-photo and hidden-person preferences as People view", async () => {
  people = [
    { id: 1, name: "Below", itemCount: 199 },
    { id: 2, name: "At minimum", itemCount: 200 },
    { id: 3, name: "Above", itemCount: 201 },
    { id: 4, name: "Hidden", itemCount: 250, hidden: true },
  ];
  await renderPanel({ currentSettings: { previewMetadataFields: ["people"], peopleMinPhotos: 200 } });
  expect(invoke).toHaveBeenCalledWith("people:get-file-metadata", { fileId: 11, minimumPhotos: 200, includeHidden: false });
  expect(inlineNames()).toEqual(["At minimum", "Above"]);
  await renderPanel({ currentSettings: { ...props.currentSettings, peopleMinPhotos: 201, showHiddenPeople: true } });
  expect(inlineNames()).toEqual(["Above", "Hidden"]);
});

test("ignores a previous image's late response", async () => {
  const defaultInvoke = invoke.getMockImplementation();
  let resolveFirst;
  invoke.mockImplementation((channel, options) => channel === "people:get-file-metadata" && options.fileId === 11
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : defaultInvoke(channel, options));
  await renderPanel();
  people = [{ id: 2, name: "Second image", itemCount: 1 }];
  await renderPanel({ item: { ...props.item, id: 12 } });
  await act(async () => resolveFirst({ success: true, data: [{ id: 1, name: "Old image", itemCount: 1 }] }));
  expect(inlineNames()).toEqual(["Second image"]);
});

test("closes the full list when switching images and hides the row when disabled", async () => {
  people = Array.from({ length: 11 }, (_, index) => ({ id: index + 1, name: `Guest ${index + 1}`, itemCount: 1 }));
  await renderPanel();
  await act(async () => container.querySelector(".preview-people-more").click());
  await renderPanel({ item: { ...props.item, id: 12 } });
  expect(container.querySelector(".welcome-popup")).toBeNull();
  await renderPanel({ currentSettings: { previewMetadataFields: [] } });
  expect(container.querySelector(".metadata-row-People")).toBeNull();
});

test("hides the row when no people meet the filter", async () => {
  people = [];
  await renderPanel();
  expect(container.querySelector(".metadata-row-People")).toBeNull();
});
