import React, { act } from "react";
import { createRoot } from "react-dom/client";
import PeopleView from "../components/PeopleView";

jest.mock("react-virtualized", () => {
  const React = require("react");
  return {
    Grid: ({ rowCount, columnCount, cellRenderer }) => <div>{
      Array.from({ length: rowCount * columnCount }, (_, index) => cellRenderer({
        key: String(index), rowIndex: Math.floor(index / columnCount),
        columnIndex: index % columnCount, style: {},
      }))
    }</div>,
  };
});

const originalResizeObserver = global.ResizeObserver;
let container;
let root;
let person;
let invoke;

beforeAll(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  global.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ contentRect: { width: 800, height: 600 } }]); }
    disconnect() {}
  };
});

afterAll(() => {
  delete global.IS_REACT_ACT_ENVIRONMENT;
  global.ResizeObserver = originalResizeObserver;
});

beforeEach(() => {
  person = { id: 7, name: "Alex", birthDate: "1992-02-29", itemCount: 3, faceCount: 3, coverFaceId: 70, coverFileId: 11 };
  invoke = jest.fn(async (channel, options) => {
    if (channel === "people:list-page") return { success: true, data: [{ ...person }], total: 1 };
    if (channel === "facial-recognition:get-status") return { resource: { installed: true, state: "ready" } };
    if (channel === "people:ensure-face-avatar") return { success: false };
    if (channel === "people:action") {
      person = { ...person, name: options.value.name.trim() || null, birthDate: options.value.birthDate };
      return { success: true };
    }
    throw new Error(`Unexpected IPC channel: ${channel}`);
  });
  window.electron = { ipcRenderer: { invoke, on: jest.fn(() => () => {}) } };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.electron;
});

async function renderPeople() {
  await act(async () => root.render(<PeopleView currentSettings={{}} />));
}

async function openEditor() {
  await act(async () => container.querySelector(".person-card").dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
  ));
  const editButton = Array.from(container.querySelectorAll('[role="menuitem"]'))
    .find((button) => button.textContent === "Edit person");
  expect(editButton).toBeDefined();
  await act(async () => editButton.click());
}

async function setInput(id, value) {
  const input = container.querySelector(`#${id}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickPopupAction(label) {
  const button = Array.from(container.querySelectorAll(".popup-bottom-bar button"))
    .find((candidate) => candidate.textContent === label);
  await act(async () => button.click());
}

test("Edit person opens the popup with the saved name and birthdate", async () => {
  await renderPeople();
  await openEditor();
  expect(container.querySelector(".welcome-popup h2").textContent).toBe("Edit person");
  expect(container.querySelector("#person-edit-name").value).toBe("Alex");
  expect(container.querySelector("#person-edit-birthdate").type).toBe("date");
  expect(container.querySelector("#person-edit-birthdate").value).toBe("1992-02-29");
});

test("saves both fields together and pre-fills them when reopened", async () => {
  await renderPeople();
  await openEditor();
  await setInput("person-edit-name", "Jamie");
  await setInput("person-edit-birthdate", "2000-02-29");
  await clickPopupAction("Save");
  expect(invoke).toHaveBeenCalledWith("people:action", {
    action: "edit", personId: 7, value: { name: "Jamie", birthDate: "2000-02-29" },
  });
  expect(container.querySelector(".welcome-popup")).toBeNull();
  await openEditor();
  expect(container.querySelector("#person-edit-name").value).toBe("Jamie");
  expect(container.querySelector("#person-edit-birthdate").value).toBe("2000-02-29");
});

test("allows setting a birthdate without naming the person, and clearing it later", async () => {
  person = { ...person, name: null, birthDate: null };
  await renderPeople();
  await openEditor();
  await setInput("person-edit-birthdate", "2001-12-31");
  await clickPopupAction("Save");
  expect(invoke).toHaveBeenCalledWith("people:action", {
    action: "edit", personId: 7, value: { name: "", birthDate: "2001-12-31" },
  });
  await openEditor();
  await setInput("person-edit-birthdate", "");
  await clickPopupAction("Save");
  expect(invoke).toHaveBeenCalledWith("people:action", {
    action: "edit", personId: 7, value: { name: "", birthDate: null },
  });
  expect(person.birthDate).toBeNull();
});

test("Cancel discards edits", async () => {
  await renderPeople();
  await openEditor();
  await setInput("person-edit-name", "Unsaved");
  await setInput("person-edit-birthdate", "2001-01-01");
  await clickPopupAction("Cancel");
  expect(invoke.mock.calls.some(([channel]) => channel === "people:action")).toBe(false);
  await openEditor();
  expect(container.querySelector("#person-edit-name").value).toBe("Alex");
  expect(container.querySelector("#person-edit-birthdate").value).toBe("1992-02-29");
});

test("Enter saves the edited birthdate", async () => {
  await renderPeople();
  await openEditor();
  await setInput("person-edit-birthdate", "1985-04-15");
  await act(async () => container.querySelector("#person-edit-birthdate").dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  ));
  expect(person.birthDate).toBe("1985-04-15");
  expect(container.querySelector(".welcome-popup")).toBeNull();
});

test("shows save errors inside the popup and keeps the entered details", async () => {
  await renderPeople();
  await openEditor();
  await setInput("person-edit-name", "Jamie");
  invoke.mockResolvedValueOnce({ success: false, error: "Unable to save this person." });
  await clickPopupAction("Save");
  expect(container.querySelector('.welcome-popup [role="alert"]').textContent).toBe("Unable to save this person.");
  expect(container.querySelector("#person-edit-name").value).toBe("Jamie");
});
