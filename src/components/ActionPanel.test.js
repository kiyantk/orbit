import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ActionPanel from "./ActionPanel";

jest.mock("react-select", () => {
  const React = require("react");
  return {
    __esModule: true,
    default: ({ value, options, onChange }) => (
      <select
        multiple
        value={value.map((option) => option.value)}
        onChange={(event) => onChange(
          Array.from(event.target.selectedOptions, (option) => ({
            value: option.value,
            label: option.textContent,
          })),
        )}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    ),
    components: { MenuList: ({ children }) => <div>{children}</div> },
  };
});

const OPTIONS = {
  devices: [],
  folders: [{ value: "photos", label: "Photos" }],
  filetypes: [],
  mediaTypes: [],
  captureTypes: [],
  minDate: "",
  maxDate: "",
  countries: [],
  years: [],
  tags: [{ id: 7, name: "Holiday" }, { id: 9, name: "Family" }],
  ages: [],
};

let container;
let root;
let props;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  window.electron = {
    ipcRenderer: {
      invoke: jest.fn(async (channel) => channel === "tags:get-all" ? OPTIONS.tags : OPTIONS),
      on: jest.fn(() => () => {}),
    },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  props = {
    settings: {},
    type: null,
    activeView: "explore",
    activeFilters: {},
    actionPanelKey: 0,
    onApply: jest.fn(),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
});

async function renderPanel(changes = {}) {
  props = { ...props, ...changes };
  await act(async () => root.render(<ActionPanel {...props} />));
}

function filterControl(label) {
  return Array.from(container.querySelectorAll(".filter-panel label"))
    .find((element) => element.textContent === label).parentElement
    .querySelector("select");
}

function selectedValues(label) {
  return Array.from(filterControl(label).selectedOptions, (option) => option.value);
}

async function selectValues(label, values) {
  await act(async () => {
    const control = filterControl(label);
    Array.from(control.options).forEach((option) => {
      option.selected = values.includes(option.value);
    });
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

test("shows a preview tag applied while the filter panel was closed", async () => {
  await renderPanel();
  await renderPanel({ activeFilters: { tagId: "7" } });
  await renderPanel({ type: "filter" });

  expect(selectedValues("Tag")).toEqual(["7"]);
  expect(props.onApply).not.toHaveBeenCalled();
});

test.each([
  ["filter", "explore"],
  ["shuffle-filter", "shuffle"],
  ["map-filter", "map"],
])("refreshes tag options when reopening %s without resetting filters", async (type, activeView) => {
  let latestTags = OPTIONS.tags;
  window.electron.ipcRenderer.invoke.mockImplementation(async (channel) =>
    channel === "tags:get-all" ? latestTags : OPTIONS,
  );
  const filters = { tagId: "7", folder: ["photos"] };
  await renderPanel({
    type,
    activeView,
    activeFilters: filters,
    activeShuffleFilters: filters,
    activeMapFilters: filters,
  });
  expect(filterControl("Tag").selectedOptions[0].textContent).toBe("Holiday");
  props.onApply.mockClear();

  await renderPanel({ type: null });
  latestTags = [
    { id: 7, name: "Renamed holiday" },
    { id: 10, name: "New empty tag", media_ids: [] },
  ];
  await renderPanel({ type });

  expect(Array.from(filterControl("Tag").options, (option) => option.textContent))
    .toEqual(["Renamed holiday", "New empty tag"]);
  expect(filterControl("Tag").selectedOptions[0].textContent).toBe("Renamed holiday");
  expect(selectedValues("Source")).toEqual(["photos"]);
  expect(props.onApply).not.toHaveBeenCalled();
});

test("shows a newly created empty tag by name even if fetch-options has an older tag list", async () => {
  await renderPanel();
  const newTag = { id: 10, name: "New empty tag", media_ids: [] };
  window.electron.ipcRenderer.invoke.mockImplementation(async (channel) =>
    channel === "tags:get-all" ? [...OPTIONS.tags, newTag] : OPTIONS,
  );
  await renderPanel({ type: "filter", activeFilters: { tagId: "10" } });

  expect(filterControl("Tag").selectedOptions[0].textContent).toBe("New empty tag");
  expect(props.onApply).not.toHaveBeenCalled();
});

test("ignores an older tag request that finishes after the panel reopens", async () => {
  let resolveOldTags;
  window.electron.ipcRenderer.invoke.mockImplementation((channel) =>
    channel === "tags:get-all"
      ? new Promise((resolve) => { resolveOldTags = resolve; })
      : Promise.resolve(OPTIONS),
  );
  await renderPanel({ type: "filter", activeFilters: { tagId: "7" } });
  await renderPanel({ type: null });
  window.electron.ipcRenderer.invoke.mockImplementation(async (channel) =>
    channel === "tags:get-all" ? [{ id: 7, name: "Updated name" }] : OPTIONS,
  );
  await renderPanel({ type: "filter" });
  await act(async () => resolveOldTags(OPTIONS.tags));

  expect(filterControl("Tag").selectedOptions[0].textContent).toBe("Updated name");
});

test("updates an open panel and clears filters replaced by a preview tag", async () => {
  await renderPanel({
    type: "filter",
    activeFilters: { tagId: ["9"], tagMatch: "and", folder: ["photos"] },
  });
  await renderPanel({ activeFilters: { tagId: "7", sortBy: "name", sortOrder: "asc" } });

  expect(selectedValues("Tag")).toEqual(["7"]);
  expect(selectedValues("Source")).toEqual([]);
  expect(props.onApply).not.toHaveBeenCalled();

  await selectValues("Source", ["photos"]);
  expect(props.onApply).toHaveBeenCalledTimes(1);
  const applied = props.onApply.mock.calls[0][0];
  expect(applied).toMatchObject({ tagId: "7", folder: ["photos"] });
  expect(applied).not.toHaveProperty("tagMatch");

  await renderPanel({ activeFilters: { ...applied, sortBy: "name", sortOrder: "asc" } });
  expect(props.onApply).toHaveBeenCalledTimes(1);
});

test("allows changing and clearing a synchronized tag", async () => {
  await renderPanel({ type: "filter" });
  await renderPanel({ activeFilters: { tagId: "7" } });
  await selectValues("Tag", ["9"]);

  expect(props.onApply).toHaveBeenCalledTimes(1);
  expect(props.onApply.mock.calls[0][0].tagId).toEqual(["9"]);
  await renderPanel({ activeFilters: props.onApply.mock.calls[0][0] });
  await selectValues("Tag", []);

  expect(props.onApply).toHaveBeenCalledTimes(2);
  expect(props.onApply.mock.calls[1][0].tagId).toEqual([]);
});

test("clears the selected tag when Explorer filters are cleared", async () => {
  await renderPanel({ type: "filter", activeFilters: { tagId: "7" } });
  await renderPanel({ activeFilters: {} });

  expect(selectedValues("Tag")).toEqual([]);
  expect(props.onApply).not.toHaveBeenCalled();
});

test("can reset a synchronized tag and then apply another tag", async () => {
  await renderPanel({ activeFilters: null });
  await renderPanel({ type: "filter", activeFilters: { tagId: "7" } });
  await act(async () => {
    container.querySelector(".filter-panel .action-panel-reset button").click();
  });

  expect(props.onApply).toHaveBeenCalledTimes(1);
  expect(props.onApply.mock.calls[0][0].tagId).toEqual([]);
  await renderPanel({ activeFilters: props.onApply.mock.calls[0][0] });
  await selectValues("Tag", ["9"]);
  expect(props.onApply).toHaveBeenCalledTimes(2);
  expect(props.onApply.mock.calls[1][0].tagId).toEqual(["9"]);
});

test("preserves an applied media selection when editing its tag filter", async () => {
  await renderPanel({ type: "filter" });
  await renderPanel({ activeFilters: { ids: [42, 43], _facePersonId: 3 } });
  expect(container.querySelector(".filter-static").textContent).toBe("2 items");
  expect(props.onApply).not.toHaveBeenCalled();

  await selectValues("Tag", ["7"]);
  expect(props.onApply).toHaveBeenCalledTimes(1);
  expect(props.onApply.mock.calls[0][0]).toMatchObject({
    ids: [42, 43], _facePersonId: 3, tagId: ["7"],
  });
});

test.each(["smart", "text", "similar"])(
  "keeps %s results out of filter edits when synchronizing a tag",
  async (searchType) => {
    const searchFlag = searchType === "text" ? "_textSearch" : "_smartSearch";
    await renderPanel({ type: "filter" });
    await renderPanel({
      activeFilters: {
        tagId: "7",
        ids: [42],
        [searchFlag]: true,
        ...(searchType === "similar" ? { _similarTo: "photo.jpg" } : {}),
        searchBy: searchType === "text" ? "text" : "smart",
        searchTerm: "summer",
        sortBy: "relevance",
        sortOrder: "desc",
      },
    });

    expect(container.querySelector(".filter-static")).toBeNull();
    await selectValues("Source", ["photos"]);
    expect(props.onApply).toHaveBeenCalledTimes(1);
    const applied = props.onApply.mock.calls[0][0];
    expect(applied).toMatchObject({ tagId: "7", folder: ["photos"], ids: null });
    expect(applied).not.toHaveProperty(searchFlag);
    expect(applied).not.toHaveProperty("searchBy");
    expect(applied).not.toHaveProperty("sortBy");
    expect(applied).not.toHaveProperty("_similarTo");
  },
);
