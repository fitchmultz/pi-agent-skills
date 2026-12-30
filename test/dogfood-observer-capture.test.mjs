import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { isRecord } from "../test-support/source-files.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @typedef {(event: unknown) => void} Listener
 * @typedef {{ type: string, listener: Listener, capture: boolean }} ListenerEntry
 * @typedef {{
 *   addEventListener: (type: string, listener: Listener, options?: boolean | { capture?: boolean }) => void,
 *   removeEventListener: (type: string, listener: Listener, options?: boolean | { capture?: boolean }) => void,
 *   dispatch: (type: string, event: unknown) => void,
 *   listeners: ListenerEntry[],
 * }} FakeTarget
 */

/**
 * @returns {FakeTarget}
 */
function createEventTarget() {
  /** @type {ListenerEntry[]} */
  const listeners = [];
  /** @param {boolean | { capture?: boolean } | undefined} options */
  const isCapture = (options) => (typeof options === "boolean" ? options : options?.capture === true);
  return {
    listeners,
    addEventListener: (type, listener, options) => {
      listeners.push({ type, listener, capture: isCapture(options) });
    },
    removeEventListener: (type, listener, options) => {
      const capture = isCapture(options);
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
      );
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
    dispatch: (type, event) => {
      for (const entry of listeners) {
        if (entry.type === type) {
          entry.listener(event);
        }
      }
    },
  };
}

class FakeElement {
  /**
   * @param {string} tag
   * @param {string} [id]
   */
  constructor(tag, id = "") {
    this.tagName = tag;
    this.id = id;
    /** @type {Record<string, string>} */
    this.attrs = {};
    this.textContent = "";
    this.scrollLeft = 0;
    this.scrollTop = 0;
  }

  /** @param {string} name */
  getAttribute(name) {
    const value = this.attrs[name];
    return value === undefined ? null : value;
  }

  getBoundingClientRect() {
    return { x: 1, y: 2, width: 30, height: 40 };
  }
}

/** @typedef {{ getEntries: () => unknown[] }} FakePerformanceList */

class FakePerformanceObserver {
  /** @param {(list: FakePerformanceList) => void} callback */
  constructor(callback) {
    this.callback = callback;
    /** @type {Record<string, unknown>[]} */
    this.observed = [];
    this.disconnected = false;
  }

  /** @param {Record<string, unknown>} options */
  observe(options) {
    this.observed.push(options);
  }

  disconnect() {
    this.disconnected = true;
  }

  /** @param {unknown[]} entries */
  emit(entries) {
    this.callback({ getEntries: () => entries });
  }
}

class FakeMutationObserver {
  /** @param {(records: unknown[]) => void} callback */
  constructor(callback) {
    this.callback = callback;
    /** @type {unknown} */
    this.target = null;
    /** @type {unknown} */
    this.options = null;
    this.disconnected = false;
  }

  /**
   * @param {unknown} target
   * @param {unknown} options
   */
  observe(target, options) {
    this.target = target;
    this.options = options;
  }

  disconnect() {
    this.disconnected = true;
  }
}

/**
 * @typedef {FakeTarget & {
 *   __QA_OBSERVER_INSTALLED__?: boolean,
 *   __QA_OBSERVER_STOP__?: () => void,
 *   __VFR_OBSERVER_OPTIONS__?: Record<string, boolean>,
 *   __QA_EVENTS__?: Record<string, unknown>[],
 * }} ObserverWindow
 */

/**
 * @param {Record<string, boolean>} [observerOptions]
 */
function createObserverHarness(observerOptions = {}) {
  /** @type {ObserverWindow} */
  const windowTarget = { ...createEventTarget() };
  windowTarget.__VFR_OBSERVER_OPTIONS__ = observerOptions;
  const documentTarget = createEventTarget();
  const documentObject = {
    ...documentTarget,
    visibilityState: "visible",
    title: "observer-test",
    body: { innerText: "", textContent: "" },
  };
  Object.defineProperty(documentObject, "documentElement", {
    get() {
      throw new Error("documentElement must not be read during document_start");
    },
  });

  /** @type {Map<number, { callback: () => void, ms: number }>} */
  const intervals = new Map();
  let nextTimerId = 1;
  /** @param {() => void} callback @param {number} ms */
  const fakeSetInterval = (callback, ms) => {
    const id = nextTimerId;
    nextTimerId += 1;
    intervals.set(id, { callback, ms });
    return id;
  };
  /** @param {number} id */
  const fakeClearInterval = (id) => {
    intervals.delete(id);
  };

  /** @type {Map<number, (now: number) => void>} */
  const rafCallbacks = new Map();
  let nextRafId = 1;
  /** @type {number[]} */
  const cancelledRafs = [];
  /** @param {(now: number) => void} callback */
  const requestAnimationFrame = (callback) => {
    const id = nextRafId;
    nextRafId += 1;
    rafCallbacks.set(id, callback);
    return id;
  };
  /** @param {number} id */
  const cancelAnimationFrame = (id) => {
    rafCallbacks.delete(id);
    cancelledRafs.push(id);
  };
  /** @param {number} now */
  const stepRaf = (now) => {
    const callbacks = [...rafCallbacks.values()];
    rafCallbacks.clear();
    for (const callback of callbacks) {
      callback(now);
    }
  };

  /** @type {FakePerformanceObserver[]} */
  const performanceObservers = [];
  class TrackingPerformanceObserver extends FakePerformanceObserver {
    /** @param {(list: FakePerformanceList) => void} callback */
    constructor(callback) {
      super(callback);
      performanceObservers.push(this);
    }
  }

  /** @type {FakeMutationObserver[]} */
  const mutationObservers = [];
  class TrackingMutationObserver extends FakeMutationObserver {
    /** @param {(records: unknown[]) => void} callback */
    constructor(callback) {
      super(callback);
      mutationObservers.push(this);
    }
  }

  let clock = 0;
  /** @param {number} value */
  const setClock = (value) => {
    clock = value;
  };
  /** @type {string[]} */
  const consoleLines = [];
  const sandbox = {
    window: windowTarget,
    document: documentObject,
    location: { href: "https://app.example.test/dashboard?token=secret#section" },
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    scrollX: 0,
    scrollY: 0,
    navigator: { userAgent: "ObserverTest/1.0" },
    performance: { now: () => clock },
    URL,
    Element: FakeElement,
    MutationObserver: TrackingMutationObserver,
    PerformanceObserver: TrackingPerformanceObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    console: {
      /** @param {unknown} line */
      log: (line) => {
        consoleLines.push(String(line));
      },
    },
  };
  runInNewContext(readFileSync(path.join(root, "skills/dogfood/assets/browser-observer.js"), "utf8"), sandbox, {
    filename: "browser-observer.js",
  });
  return {
    window: windowTarget,
    document: documentObject,
    performanceObservers,
    mutationObservers,
    intervals,
    rafCallbacks,
    cancelledRafs,
    stepRaf,
    setClock,
    consoleLines,
  };
}

/**
 * @param {ObserverWindow} windowTarget
 * @returns {Record<string, unknown>[]}
 */
function observerEvents(windowTarget) {
  const events = windowTarget.__QA_EVENTS__;
  if (events === undefined) {
    throw new Error("observer events were not exposed on window");
  }
  return events;
}

/**
 * @param {Record<string, unknown>[]} events
 * @param {string} kind
 */
function eventsOfKind(events, kind) {
  return events.filter((event) => event["kind"] === kind);
}

/**
 * @param {Record<string, unknown>[]} events
 * @param {number} index
 */
function eventAt(events, index) {
  const event = events[index];
  if (event === undefined) {
    throw new Error(`missing event at index ${index}`);
  }
  return event;
}

/**
 * @param {FakePerformanceObserver[]} observers
 * @param {string} type
 */
function perfObserverFor(observers, type) {
  const found = observers.find((observer) => observer.observed.some((options) => options["type"] === type));
  if (found === undefined) {
    throw new Error(`missing performance observer for ${type}`);
  }
  return found;
}

/**
 * @param {unknown} value
 * @param {number} expected
 */
function assertClose(value, expected) {
  if (typeof value !== "number") {
    throw new Error(`expected a number, got ${typeof value}`);
  }
  assert.ok(Math.abs(value - expected) < 1e-9, `${value} != ${expected}`);
}

await test("browser observer sanitizes URLs, resources, opaque schemes, and structured rejections", () => {
  const harness = createObserverHarness();
  const windowTarget = harness.window;
  const ready = observerEvents(windowTarget)[0];
  assert.ok(ready);
  assert.equal(ready["url"], "https://app.example.test/dashboard");
  assert.equal(ready["privacyMode"], "default-safe");

  const resourceObserver = perfObserverFor(harness.performanceObservers, "resource");
  resourceObserver.emit([
    {
      name: "https://app.example.test/api/items?token=secret",
      initiatorType: "fetch",
      duration: 50,
      startTime: 10,
    },
    {
      name: "https://app.example.test/api/slow?token=secret",
      initiatorType: "fetch",
      duration: 1500,
      startTime: 20,
    },
  ]);
  const slowResources = eventsOfKind(observerEvents(windowTarget), "perf_resource_slow");
  assert.equal(slowResources.length, 1);
  const slowResource = eventAt(slowResources, 0);
  assert.equal(slowResource["name"], "https://app.example.test/api/slow");
  assert.equal(slowResource["initiatorType"], "fetch");

  class PrototypeTiming {
    get sourceURL() {
      return "https://app.example.test/prototype.js?token=secret";
    }

    get invoker() {
      return "https://app.example.test/prototype-handler.js?token=secret";
    }

    get containerSrc() {
      return "https://app.example.test/prototype-frame?token=secret";
    }

    toJSON() {
      return { sourceURL: this.sourceURL, invoker: this.invoker, containerSrc: this.containerSrc };
    }
  }

  const longtaskObserver = perfObserverFor(harness.performanceObservers, "longtask");
  longtaskObserver.emit([
    {
      duration: 80,
      startTime: 30,
      toJSON: () => ({
        name: "https://app.example.test/task?token=secret",
        url: "https://app.example.test/page?token=secret",
        sourceURL: "https://app.example.test/script.js?token=secret",
        containerSrc: "https://app.example.test/frame?token=secret",
        scripts: [
          { sourceURL: "https://app.example.test/nested.js?token=secret", invoker: "click" },
          { sourceURL: "data:text/html,secret?x=1" },
          { sourceURL: "blob:https://app.example.test/uuid?token=secret" },
          { invoker: "https://app.example.test/handler.js?token=secret" },
          { invoker: "file:///tmp/handler.js?token=secret" },
          { invoker: "data:text/html,secret?x=1" },
          new PrototypeTiming(),
        ],
      }),
    },
    {
      duration: 60,
      startTime: 40,
      toJSON: () => ({
        name: "file:///tmp/task.js?token=secret",
      }),
    },
  ]);
  const longtaskEvents = eventsOfKind(observerEvents(windowTarget), "perf_longtask");
  assert.equal(longtaskEvents.length, 2);
  const longtask = longtaskEvents[0];
  assert.ok(longtask);
  assert.equal(longtask["name"], "https://app.example.test/task");
  assert.equal(longtask["url"], "https://app.example.test/page");
  assert.equal(longtask["sourceURL"], "https://app.example.test/script.js");
  assert.equal(longtask["containerSrc"], "https://app.example.test/frame");
  const scripts = longtask["scripts"];
  assert.ok(Array.isArray(scripts));
  assert.ok(isRecord(scripts[0]));
  assert.equal(scripts[0]["sourceURL"], "https://app.example.test/nested.js");
  assert.equal(scripts[0]["invoker"], "click");
  assert.ok(isRecord(scripts[1]));
  assert.equal(scripts[1]["sourceURL"], "data:");
  assert.ok(isRecord(scripts[2]));
  assert.equal(scripts[2]["sourceURL"], "blob:https://app.example.test/uuid");
  assert.ok(isRecord(scripts[3]));
  assert.equal(scripts[3]["invoker"], "https://app.example.test/handler.js");
  assert.ok(isRecord(scripts[4]));
  assert.equal(scripts[4]["invoker"], "file:///tmp/handler.js");
  assert.ok(isRecord(scripts[5]));
  assert.equal(scripts[5]["invoker"], "data:");
  assert.ok(isRecord(scripts[6]));
  assert.equal(scripts[6]["sourceURL"], "https://app.example.test/prototype.js");
  assert.equal(scripts[6]["invoker"], "https://app.example.test/prototype-handler.js");
  assert.equal(scripts[6]["containerSrc"], "https://app.example.test/prototype-frame");
  const fileLongtask = longtaskEvents[1];
  assert.ok(fileLongtask);
  assert.equal(fileLongtask["name"], "file:///tmp/task.js");

  windowTarget.dispatch("error", { message: "x", filename: "about:blank?x=1", lineno: 1, colno: 2 });
  windowTarget.dispatch("error", {
    message: "x",
    filename: "data:text/html,secret?x=1",
    lineno: 1,
    colno: 2,
  });
  windowTarget.dispatch("error", {
    message: "x",
    filename: "blob:https://app.example.test/uuid?token=secret",
    lineno: 1,
    colno: 2,
  });
  const errors = eventsOfKind(observerEvents(windowTarget), "window_error");
  assert.equal(errors.length, 3);
  assert.equal(eventAt(errors, 0)["source"], "about:blank");
  assert.equal(eventAt(errors, 1)["source"], "data:");
  assert.equal(eventAt(errors, 2)["source"], "blob:https://app.example.test/uuid");

  windowTarget.dispatch("unhandledrejection", {
    reason: { name: "AbortError", message: "request aborted", code: "EABORT" },
  });
  class RejectionLike {
    get name() {
      return "QuotaExceededError";
    }

    get message() {
      return "storage full";
    }

    get code() {
      return 22;
    }
  }
  windowTarget.dispatch("unhandledrejection", { reason: new RejectionLike() });
  const rejections = eventsOfKind(observerEvents(windowTarget), "unhandled_rejection");
  assert.equal(rejections.length, 2);
  const firstRejection = eventAt(rejections, 0);
  assert.equal(firstRejection["reason"], "request aborted");
  assert.equal(firstRejection["name"], "AbortError");
  assert.equal(firstRejection["message"], "request aborted");
  assert.equal(firstRejection["code"], "EABORT");
  const secondRejection = eventAt(rejections, 1);
  assert.equal(secondRejection["reason"], "storage full");
  assert.equal(secondRejection["name"], "QuotaExceededError");
  assert.equal(secondRejection["message"], "storage full");
  assert.equal(secondRejection["code"], 22);
  assert.equal(JSON.stringify(observerEvents(windowTarget)).includes("secret"), false);
});

await test("browser observer captures all sanitized resource timings when enabled", () => {
  const harness = createObserverHarness({ captureResourceTimings: true });
  assert.equal(eventAt(observerEvents(harness.window), 0)["privacyMode"], "custom");
  const resourceObserver = perfObserverFor(harness.performanceObservers, "resource");
  resourceObserver.emit([
    {
      name: "https://app.example.test/api/fast?token=secret",
      initiatorType: "fetch",
      duration: 20,
      startTime: 5,
    },
  ]);
  const resources = eventsOfKind(observerEvents(harness.window), "perf_resource");
  assert.equal(resources.length, 1);
  assert.equal(eventAt(resources, 0)["name"], "https://app.example.test/api/fast");
});

await test("browser observer preserves prototype-only layout shift sources and breaks cycles", () => {
  const harness = createObserverHarness();
  const node = new FakeElement("DIV", "banner");
  class Attribution {
    get node() {
      return node;
    }
    get previousRect() {
      return { x: 10 };
    }
    get currentRect() {
      return { x: 30 };
    }
  }
  const shift = {
    startTime: 100,
    value: 0.1,
    sources: [new Attribution()],
    get cycle() {
      return this;
    },
  };
  perfObserverFor(harness.performanceObservers, "layout-shift").emit([{ ...shift, toJSON: () => shift }]);
  const event = eventAt(eventsOfKind(observerEvents(harness.window), "perf_layout_shift"), 0);
  assert.ok(Array.isArray(event["sources"]) && isRecord(event["sources"][0]));
  const source = event["sources"][0];
  assert.ok(isRecord(source["node"]) && source["node"]["id"] === "banner");
  assert.ok(isRecord(source["previousRect"]) && source["previousRect"]["x"] === 10);
  assert.ok(isRecord(source["currentRect"]) && source["currentRect"]["x"] === 30);
  assert.equal(event["cycle"], null);
});

await test("browser observer accumulates CLS session windows and resets rAF across visibility", () => {
  const harness = createObserverHarness();
  const layoutObserver = perfObserverFor(harness.performanceObservers, "layout-shift");
  /**
   * @param {number} startTime
   * @param {number} value
   */
  const shift = (startTime, value) => ({
    startTime,
    duration: 0,
    value,
    hadRecentInput: false,
    toJSON: () => ({ startTime, duration: 0, value, hadRecentInput: false }),
  });
  layoutObserver.emit([
    shift(100, 0.005),
    shift(300, 0.004),
    { ...shift(350, 0.5), hadRecentInput: true },
    shift(1400, 0.002),
    shift(2200, 0.001),
    shift(3050, 0.001),
    shift(3900, 0.001),
    shift(4750, 0.001),
    shift(5600, 0.001),
    shift(6400, 0.003),
  ]);
  const shifts = eventsOfKind(observerEvents(harness.window), "perf_layout_shift");
  assert.equal(shifts.length, 9);
  assertClose(eventAt(shifts, 0)["sessionValue"], 0.005);
  assertClose(eventAt(shifts, 1)["sessionValue"], 0.009);
  assert.equal(eventAt(shifts, 2)["sessionStartTime"], 1400);
  assertClose(eventAt(shifts, 2)["sessionValue"], 0.002);
  assert.equal(eventAt(shifts, 7)["sessionStartTime"], 1400);
  assert.equal(eventAt(shifts, 8)["sessionStartTime"], 6400);
  assertClose(eventAt(shifts, 8)["sessionValue"], 0.003);

  harness.stepRaf(16);
  assert.equal(eventsOfKind(observerEvents(harness.window), "raf_gap").length, 0);
  harness.document.dispatch("visibilitychange", {});
  harness.stepRaf(50000);
  assert.equal(eventsOfKind(observerEvents(harness.window), "raf_gap").length, 0);
  harness.stepRaf(50016);
  harness.stepRaf(50050);
  const gaps = eventsOfKind(observerEvents(harness.window), "raf_gap");
  assert.equal(gaps.length, 1);
  assert.equal(eventAt(gaps, 0)["delta"], 34);
});

await test("browser observer resolves shadow targets, container scrolls, and tears down cleanly", () => {
  const harness = createObserverHarness();
  const host = new FakeElement("DIV", "host");
  const inner = new FakeElement("BUTTON", "inner");
  inner.textContent = "Save";
  inner.attrs["aria-label"] = "Save changes";
  harness.document.dispatch("click", {
    target: host,
    composedPath: () => [inner, host],
    clientX: 12,
    clientY: 34,
  });
  harness.document.dispatch("focusin", { target: host, composedPath: () => [inner] });
  const scroller = new FakeElement("DIV", "scroller");
  scroller.scrollLeft = 5;
  scroller.scrollTop = 120;
  harness.document.dispatch("scroll", { target: scroller, composedPath: () => [scroller] });

  const events = observerEvents(harness.window);
  const click = eventsOfKind(events, "click")[0];
  assert.ok(click);
  assert.equal(click["tag"], "BUTTON");
  assert.equal(click["id"], "inner");
  assert.equal(click["label"], "Save changes");
  const clickBox = click["box"];
  assert.ok(isRecord(clickBox));
  assert.equal(clickBox["x"], 1);
  assert.equal(clickBox["y"], 2);
  assert.equal(clickBox["width"], 30);
  assert.equal(clickBox["height"], 40);
  const focus = eventsOfKind(events, "focusin")[0];
  assert.ok(focus);
  assert.equal(focus["tag"], "BUTTON");
  assert.equal(focus["id"], "inner");
  const scroll = eventsOfKind(events, "scroll_change")[0];
  assert.ok(scroll);
  assert.equal(scroll["container"], true);
  assert.equal(scroll["id"], "scroller");
  assert.equal(scroll["x"], 5);
  assert.equal(scroll["y"], 120);

  assert.equal(harness.mutationObservers.length, 1);
  const mutationObserver = harness.mutationObservers[0];
  assert.ok(mutationObserver);
  assert.equal(mutationObserver.target, harness.document);
  assert.equal(typeof mutationObserver.options, "object");
  assert.equal(harness.window.__QA_OBSERVER_INSTALLED__, true);
  const stopObserver = harness.window.__QA_OBSERVER_STOP__;
  if (stopObserver === undefined) {
    throw new Error("observer stop hook is missing");
  }
  stopObserver();
  assert.equal(harness.window.__QA_OBSERVER_INSTALLED__, false);
  assert.equal(harness.intervals.size, 0);
  assert.ok(harness.cancelledRafs.length > 0);
  assert.equal(harness.rafCallbacks.size, 0);
  assert.ok(harness.performanceObservers.every((observer) => observer.disconnected));
  assert.equal(mutationObserver.disconnected, true);
  assert.equal(harness.window.listeners.length, 0);
  assert.equal(harness.document.listeners.length, 0);
});

await test("browser observer throttles container scroll events per element", () => {
  const harness = createObserverHarness();
  const scroller = new FakeElement("DIV", "scroller");
  const dispatchScroll = () => {
    harness.document.dispatch("scroll", { target: scroller, composedPath: () => [scroller] });
  };
  scroller.scrollLeft = 5;
  scroller.scrollTop = 120;
  dispatchScroll();
  harness.setClock(50);
  scroller.scrollLeft = 8;
  scroller.scrollTop = 122;
  dispatchScroll();
  const other = new FakeElement("DIV", "other");
  other.scrollLeft = 7;
  harness.document.dispatch("scroll", { target: other, composedPath: () => [other] });
  let scrolls = eventsOfKind(observerEvents(harness.window), "scroll_change");
  assert.equal(scrolls.length, 2);
  assert.equal(eventAt(scrolls, 0)["id"], "scroller");
  assert.equal(eventAt(scrolls, 1)["id"], "other");

  harness.setClock(100);
  scroller.scrollLeft = 9;
  scroller.scrollTop = 123;
  dispatchScroll();
  scrolls = eventsOfKind(observerEvents(harness.window), "scroll_change");
  assert.equal(scrolls.length, 3);

  harness.setClock(110);
  scroller.scrollTop = 150;
  dispatchScroll();
  scrolls = eventsOfKind(observerEvents(harness.window), "scroll_change");
  assert.equal(scrolls.length, 4);

  harness.setClock(120);
  scroller.scrollLeft = 11;
  scroller.scrollTop = 151;
  dispatchScroll();
  assert.equal(eventsOfKind(observerEvents(harness.window), "scroll_change").length, 4);

  const scrollPoll = [...harness.intervals.values()].find((interval) => interval.ms === 100);
  if (scrollPoll === undefined) {
    throw new Error("missing scroll poll timer");
  }
  harness.setClock(150);
  scrollPoll.callback();
  scrolls = eventsOfKind(observerEvents(harness.window), "scroll_change");
  assert.equal(scrolls.length, 5);
  assert.equal(eventAt(scrolls, 4)["x"], 11);
  assert.equal(eventAt(scrolls, 4)["y"], 151);
  scrollPoll.callback();
  assert.equal(eventsOfKind(observerEvents(harness.window), "scroll_change").length, 5);
});

/**
 * @typedef {{
 *   textContent: string,
 *   display?: string,
 *   visibility?: string,
 *   opacity?: string,
 *   width?: number,
 *   height?: number,
 * }} OverlayFixture
 */

/**
 * @typedef {{
 *   nodeType: number,
 *   textContent: string,
 * }} NodeFixture
 */

/**
 * @typedef {{
 *   tagName: string,
 *   className: string,
 *   textContent: string,
 *   childNodes: Array<NodeFixture>,
 *   style: { display: string, visibility: string, opacity: string },
 *   getBoundingClientRect: () => { width: number, height: number },
 * }} TerminalChildFixture
 */

/**
 * @param {{
 *   term?: Record<string, unknown>,
 *   overlay?: OverlayFixture,
 *   screenText?: string,
 *   bodyText?: string,
 * }} options
 */
function runTerminalCapture(options) {
  const screenText = options.screenText ?? "";
  /** @type {TerminalChildFixture} */
  const screenElement = {
    tagName: "DIV",
    className: "xterm-screen",
    textContent: screenText,
    childNodes: [{ nodeType: 1, textContent: screenText }],
    style: { display: "block", visibility: "visible", opacity: "1" },
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  };
  /** @type {Array<TerminalChildFixture>} */
  const terminalChildren = [screenElement];
  if (options.overlay !== undefined) {
    const overlay = options.overlay;
    terminalChildren.push({
      tagName: "DIV",
      className: "",
      textContent: overlay.textContent,
      childNodes: [{ nodeType: 3, textContent: overlay.textContent }],
      style: {
        display: overlay.display ?? "block",
        visibility: overlay.visibility ?? "visible",
        opacity: overlay.opacity ?? "0.75",
      },
      getBoundingClientRect: () => ({
        width: overlay.width ?? 120,
        height: overlay.height ?? 24,
      }),
    });
  }
  const documentObject = {
    title: "ttyd",
    body: {
      innerText: options.bodyText ?? "",
      textContent: options.bodyText ?? "",
    },
  };
  /** @param {{ style: Record<string, string> }} element */
  const getComputedStyle = (element) => element.style;
  /** @type {unknown} */
  const result = runInNewContext(
    readFileSync(path.join(root, "skills/dogfood/assets/terminal-capture.js"), "utf8"),
    {
      window: { term: { ...options.term, element: { children: terminalChildren } } },
      document: documentObject,
      location: { href: "http://127.0.0.1:7681/" },
      getComputedStyle,
    },
    { filename: "terminal-capture.js" },
  );
  if (!isRecord(result)) {
    throw new Error("terminal capture did not return an object");
  }
  return result;
}

await test("terminal capture rejects reconnect overlays and reports viewport cursor visibility", () => {
  /** @param {number} viewportY @param {number} [rows] */
  const makeTerm = (viewportY, rows = 24) => ({
    rows,
    cols: 80,
    buffer: {
      active: {
        viewportY,
        baseY: 100,
        cursorX: 3,
        cursorY: 5,
        /** @param {number} y */
        getLine: (y) => ({ translateToString: () => `line ${y}` }),
      },
    },
  });
  const overlay = runTerminalCapture({
    term: makeTerm(95),
    overlay: { textContent: "Press ⏎ to Reconnect" },
  });
  assert.equal(overlay["ok"], false);
  assert.equal(overlay["stale"], true);
  const enterOverlay = runTerminalCapture({
    term: makeTerm(95),
    overlay: { textContent: "Press Enter to Reconnect" },
  });
  assert.equal(enterOverlay["ok"], false);
  assert.equal(enterOverlay["stale"], true);
  const screenDecoy = runTerminalCapture({
    term: makeTerm(95),
    screenText: "Press ⏎ to Reconnect",
  });
  assert.equal(screenDecoy["ok"], true);
  assert.equal(screenDecoy["stale"], undefined);
  const bodyOnly = runTerminalCapture({
    term: makeTerm(95),
    bodyText: "Press ⏎ to Reconnect",
  });
  assert.equal(bodyOnly["ok"], true);
  const normalOverlayText = runTerminalCapture({
    term: makeTerm(95),
    overlay: { textContent: "Reconnected" },
  });
  assert.equal(normalOverlayText["ok"], true);
  assert.equal(normalOverlayText["stale"], undefined);
  for (const visibleOverlay of [
    { textContent: "Press ⏎ to Reconnect", display: "none" },
    { textContent: "Press ⏎ to Reconnect", visibility: "hidden" },
    { textContent: "Press ⏎ to Reconnect", opacity: "0" },
    { textContent: "Press ⏎ to Reconnect", width: 0 },
  ]) {
    const ignored = runTerminalCapture({ term: makeTerm(95), overlay: visibleOverlay });
    assert.equal(ignored["ok"], true);
    assert.equal(ignored["stale"], undefined);
  }

  const visible = runTerminalCapture({ term: makeTerm(95) });
  assert.equal(visible["ok"], true);
  const cursor = visible["cursor"];
  assert.ok(isRecord(cursor));
  assert.equal(cursor["x"], 3);
  assert.equal(cursor["y"], 10);
  assert.equal(cursor["absoluteY"], 105);
  assert.equal(cursor["visible"], true);

  const hidden = runTerminalCapture({ term: makeTerm(0) });
  assert.equal(hidden["ok"], true);
  const hiddenCursor = hidden["cursor"];
  assert.ok(isRecord(hiddenCursor));
  assert.equal(hiddenCursor["y"], 105);
  assert.equal(hiddenCursor["visible"], false);
});
