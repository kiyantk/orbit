/** Main-process bridge for the local InsightFace background indexer. */
const path = require("path");
const { Worker } = require("worker_threads");
const { BackgroundIndexer } = require("./background-indexing");

const WORKER_RESTART_DELAY = 5_000;

class FacialRecognitionService extends BackgroundIndexer {
  constructor(db, getMainWindow, modelDirectory) {
    super();
    this._dbPath = db.name;
    this._getMainWindow = getMainWindow;
    this._modelDirectory = modelDirectory;
    this._worker = null;
    this._stopped = false;
    this._modelReady = false;
    this._initError = null;
    this._total = 0;
    this._done = 0;
    this._faces = 0;
    this._people = 0;
    this._paused = false;
    this._pausePending = false;
    this._reclusterRequestId = 0;
    this._pendingRecluster = null;
    this._peopleDecisionRequestId = 0;
    this._pendingPeopleDecision = null;
    this._peopleBulkDecisionRequestId = 0;
    this._pendingPeopleBulkDecision = null;
    this._peopleActionRequestId = 0;
    this._pendingPeopleAction = null;
    this._peopleFaceActionRequestId = 0;
    this._pendingPeopleFaceAction = null;
    this._peopleItemActionRequestId = 0;
    this._pendingPeopleItemAction = null;
    this._peopleListPageRequestId = 0;
    this._pendingPeopleListPages = new Map();
  }

  setInitialPaused(paused) {
    this._paused = paused;
    this._pausePending = false;
  }

  pause() {
    this._paused = true;
    this._pausePending = true;
    this._worker?.postMessage({ type: "pause" });
  }

  resume() {
    this._paused = false;
    this._pausePending = true;
    this._worker?.postMessage({ type: "resume" });
  }

  rebuild() {
    this._total = 0;
    this._done = 0;
    this._faces = 0;
    this._people = 0;
    this.start();
    this._worker?.postMessage({ type: "rebuild" });
  }

  recluster() {
    if (this._pendingRecluster) return this._pendingRecluster.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._reclusterRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingRecluster = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "recluster", requestId });
    return promise;
  }

  decidePeople(kind, firstPersonId, secondPersonId) {
    if (this._pendingPeopleDecision) return this._pendingPeopleDecision.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleDecisionRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleDecision = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "people-decision", requestId, kind, firstPersonId, secondPersonId });
    return promise;
  }

  decidePeopleBulk(kind, personIds, targetPersonId = null) {
    if (this._pendingPeopleBulkDecision) return this._pendingPeopleBulkDecision.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleBulkDecisionRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleBulkDecision = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "people-bulk-decision", requestId, kind, personIds, targetPersonId });
    return promise;
  }

  managePerson(action, personId, value = null) {
    if (this._pendingPeopleAction) return this._pendingPeopleAction.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleActionRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleAction = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "people-action", requestId, action, personId, value });
    return promise;
  }

  managePersonFace(action, faceId, targetPersonId = null) {
    if (this._pendingPeopleFaceAction) return this._pendingPeopleFaceAction.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleFaceActionRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleFaceAction = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "people-face-action", requestId, action, faceId, targetPersonId });
    return promise;
  }

  managePersonItems(action, targetPersonId, fileIds = [], faceIds = []) {
    if (this._pendingPeopleItemAction) return this._pendingPeopleItemAction.promise;
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleItemActionRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleItemAction = { requestId, promise, resolve: resolveRequest, reject: rejectRequest };
    this._worker.postMessage({ type: "people-item-action", requestId, action, targetPersonId, fileIds, faceIds });
    return promise;
  }

  listPeoplePage(options = {}) {
    return this._requestPeopleList("people-list-page", options);
  }

  listFilePeople(options = {}) {
    return this._requestPeopleList("people-file-metadata", options);
  }

  _requestPeopleList(type, options) {
    this.start();
    if (!this._worker) return Promise.reject(new Error("Facial-recognition worker is unavailable."));

    const requestId = ++this._peopleListPageRequestId;
    let resolveRequest;
    let rejectRequest;
    const promise = new Promise((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    this._pendingPeopleListPages.set(requestId, { promise, resolve: resolveRequest, reject: rejectRequest });
    this._worker.postMessage({ type, requestId, options });
    return promise;
  }

  stop() {
    this._stopped = true;
    this._pendingRecluster?.reject(new Error("Facial-recognition worker stopped before regrouping completed."));
    this._pendingRecluster = null;
    this._pendingPeopleDecision?.reject(new Error("Facial-recognition worker stopped before saving the people decision."));
    this._pendingPeopleDecision = null;
    this._pendingPeopleBulkDecision?.reject(new Error("Facial-recognition worker stopped before saving the bulk people decision."));
    this._pendingPeopleBulkDecision = null;
    this._pendingPeopleAction?.reject(new Error("Facial-recognition worker stopped before saving the people action."));
    this._pendingPeopleAction = null;
    this._pendingPeopleFaceAction?.reject(new Error("Facial-recognition worker stopped before saving the face action."));
    this._pendingPeopleFaceAction = null;
    this._pendingPeopleItemAction?.reject(new Error("Facial-recognition worker stopped before saving the manual media change."));
    this._pendingPeopleItemAction = null;
    this._pendingPeopleListPages.forEach((request) => request.reject(new Error("Facial-recognition worker stopped before loading people.")));
    this._pendingPeopleListPages.clear();
    this._worker?.postMessage({ type: "stop" });
    setTimeout(() => this._worker?.terminate().catch(() => {}), 2_000);
    this._worker = null;
  }

  getStatus() {
    return {
      modelReady: this._modelReady,
      initError: this._initError,
      total: this._total,
      done: this._done,
      faces: this._faces,
      people: this._people,
      paused: this._paused,
      suspended: this._indexingSuspended,
      pausePending: this._pausePending,
      stopped: this._stopped,
      percentage: this._total > 0 ? Math.round((this._done / this._total) * 100) : 0,
    };
  }

  _spawnWorker() {
    this._worker = new Worker(path.join(__dirname, "facial-recognition-worker.js"));
    this._worker.on("message", (message) => this._handleMessage(message));
    this._worker.on("error", (error) => console.error("[FacialRecognitionService] worker error:", error));
    this._worker.on("exit", (code) => {
      this._pendingRecluster?.reject(new Error("Facial-recognition worker exited before regrouping completed."));
      this._pendingRecluster = null;
      this._pendingPeopleDecision?.reject(new Error("Facial-recognition worker exited before saving the people decision."));
      this._pendingPeopleDecision = null;
      this._pendingPeopleBulkDecision?.reject(new Error("Facial-recognition worker exited before saving the bulk people decision."));
      this._pendingPeopleBulkDecision = null;
      this._pendingPeopleAction?.reject(new Error("Facial-recognition worker exited before saving the people action."));
      this._pendingPeopleAction = null;
      this._pendingPeopleFaceAction?.reject(new Error("Facial-recognition worker exited before saving the face action."));
      this._pendingPeopleFaceAction = null;
      this._pendingPeopleItemAction?.reject(new Error("Facial-recognition worker exited before saving the manual media change."));
      this._pendingPeopleItemAction = null;
      this._pendingPeopleListPages.forEach((request) => request.reject(new Error("Facial-recognition worker exited before loading people.")));
      this._pendingPeopleListPages.clear();
      if (this._stopped) return;
      console.warn(`[FacialRecognitionService] worker exited (code=${code}), restarting…`);
      this._worker = null;
      this._modelReady = false;
      setTimeout(() => !this._stopped && this.start(), WORKER_RESTART_DELAY);
    });
    this._worker.postMessage({ type: "start", dbPath: this._dbPath, modelDirectory: this._modelDirectory });
    if (this._paused) this._worker.postMessage({ type: "pause" });
  }

  _handleMessage(message) {
    if (message.type === "progress") {
      this._modelReady = !!message.modelReady;
      this._initError = message.initError ?? null;
      this._total = message.total ?? 0;
      this._done = message.done ?? 0;
      this._faces = message.faces ?? 0;
      this._people = message.people ?? 0;
      if (!this._pausePending || message.paused === this._paused) {
        this._paused = !!message.paused;
        this._pausePending = false;
      }
      const win = this._getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send("facial-recognition-progress", this.getStatus());
      }
    } else if (message.type === "reclustered" || message.type === "recluster-error") {
      if (message.requestId !== this._pendingRecluster?.requestId) return;
      const request = this._pendingRecluster;
      this._pendingRecluster = null;
      if (message.type === "reclustered") request.resolve({ faces: message.faces ?? 0, people: message.people ?? 0 });
      else request.reject(new Error(message.error || "Unable to regroup people."));
    } else if (message.type === "people-decision-complete" || message.type === "people-decision-error") {
      if (message.requestId !== this._pendingPeopleDecision?.requestId) return;
      const request = this._pendingPeopleDecision;
      this._pendingPeopleDecision = null;
      if (message.type === "people-decision-complete") request.resolve(message.result ?? {});
      else request.reject(new Error(message.error || "Unable to save the people decision."));
    } else if (message.type === "people-bulk-decision-complete" || message.type === "people-bulk-decision-error") {
      if (message.requestId !== this._pendingPeopleBulkDecision?.requestId) return;
      const request = this._pendingPeopleBulkDecision;
      this._pendingPeopleBulkDecision = null;
      if (message.type === "people-bulk-decision-complete") request.resolve(message.result ?? {});
      else request.reject(new Error(message.error || "Unable to save the bulk people decision."));
    } else if (message.type === "people-action-complete" || message.type === "people-action-error") {
      if (message.requestId !== this._pendingPeopleAction?.requestId) return;
      const request = this._pendingPeopleAction;
      this._pendingPeopleAction = null;
      if (message.type === "people-action-complete") request.resolve(message.result ?? {});
      else request.reject(new Error(message.error || "Unable to save the people action."));
    } else if (message.type === "people-face-action-complete" || message.type === "people-face-action-error") {
      if (message.requestId !== this._pendingPeopleFaceAction?.requestId) return;
      const request = this._pendingPeopleFaceAction;
      this._pendingPeopleFaceAction = null;
      if (message.type === "people-face-action-complete") request.resolve(message.result ?? {});
      else request.reject(new Error(message.error || "Unable to save the face action."));
    } else if (message.type === "people-item-action-complete" || message.type === "people-item-action-error") {
      if (message.requestId !== this._pendingPeopleItemAction?.requestId) return;
      const request = this._pendingPeopleItemAction;
      this._pendingPeopleItemAction = null;
      if (message.type === "people-item-action-complete") request.resolve(message.result ?? {});
      else request.reject(new Error(message.error || "Unable to save the manual media change."));
    } else if (message.type === "people-list-page-complete" || message.type === "people-list-page-error") {
      const request = this._pendingPeopleListPages.get(message.requestId);
      if (!request) return;
      this._pendingPeopleListPages.delete(message.requestId);
      if (message.type === "people-list-page-complete") request.resolve(message.result ?? { data: [], total: 0 });
      else request.reject(new Error(message.error || "Unable to load people."));
    } else if (message.type === "log") {
      (console[message.level] ?? console.log)(`[facial-recognition-worker] ${message.message}`);
    }
  }
}

module.exports = FacialRecognitionService;
