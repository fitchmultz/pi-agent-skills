import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const observerSource = readFileSync(
  new URL("../../skills/dogfood/assets/browser-observer.js", import.meta.url),
  "utf8",
);

/**
 * @typedef {(event: unknown) => void} Listener
 * @typedef {{ type: string, listener: Listener, capture: boolean }} ListenerEntry
 */

function createEventTarget() {
  /** @type {ListenerEntry[]} */
  const listeners = [];
  /** @param {boolean | { capture?: boolean } | undefined} options */
  const isCapture = (options) => (typeof options === "boolean" ? options : options?.capture === true);
  return {
    listeners,
    /** @param {string} type @param {Listener} listener @param {boolean | { capture?: boolean }} [options] */
    addEventListener(type, listener, options) {
      listeners.push({ type, listener, capture: isCapture(options) });
    },
    /** @param {string} type @param {Listener} listener @param {boolean | { capture?: boolean }} [options] */
    removeEventListener(type, listener, options) {
      const capture = isCapture(options);
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener && entry.capture === capture,
      );
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
    /** @param {string} type @param {unknown} event */
    dispatch(type, event) {
      for (const entry of listeners) {
        if (entry.type === type) {
          entry.listener(event);
        }
      }
    },
  };
}

export class FakeElement {
  /** @param {string} tag @param {string} [id] */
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

/** @param {Record<string, boolean>} [observerOptions] */
export function createObserverHarness(observerOptions = {}) {
  /**
   * @type {ReturnType<typeof createEventTarget> & {
   *   __QA_OBSERVER_INSTALLED__?: boolean,
   *   __QA_OBSERVER_STOP__?: () => void,
   *   __VFR_OBSERVER_OPTIONS__?: Record<string, boolean>,
   *   __QA_EVENTS__?: Record<string, unknown>[],
   * }}
   */
  const windowTarget = { ...createEventTarget(), __VFR_OBSERVER_OPTIONS__: observerOptions };
  const documentObject = {
    ...createEventTarget(),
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
  const setInterval = (callback, ms) => {
    const id = nextTimerId;
    nextTimerId += 1;
    intervals.set(id, { callback, ms });
    return id;
  };
  /** @param {number} id */
  const clearInterval = (id) => {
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

  /** @type {TrackingPerformanceObserver[]} */
  const performanceObservers = [];
  class TrackingPerformanceObserver {
    /** @param {(list: { getEntries: () => unknown[] }) => void} callback */
    constructor(callback) {
      this.callback = callback;
      /** @type {Record<string, unknown>[]} */
      this.observed = [];
      this.disconnected = false;
      performanceObservers.push(this);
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

  /** @type {TrackingMutationObserver[]} */
  const mutationObservers = [];
  class TrackingMutationObserver {
    /** @param {(records: unknown[]) => void} callback */
    constructor(callback) {
      this.callback = callback;
      /** @type {unknown} */
      this.target = null;
      /** @type {unknown} */
      this.options = null;
      this.disconnected = false;
      mutationObservers.push(this);
    }

    /** @param {unknown} target @param {unknown} options */
    observe(target, options) {
      this.target = target;
      this.options = options;
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  let clock = 0;
  /** @param {number} value */
  const setClock = (value) => {
    clock = value;
  };

  runInNewContext(
    observerSource,
    {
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
      setInterval,
      clearInterval,
      console: { log: () => {} },
    },
    { filename: "browser-observer.js" },
  );

  const events = () => {
    const list = windowTarget.__QA_EVENTS__;
    assert.ok(list !== undefined, "observer events were not exposed on window");
    return structuredClone(list);
  };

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
    events,
    /** @param {string} kind */
    eventsOf: (kind) => events().filter((event) => event["kind"] === kind),
    /** @param {string} type */
    perf: (type) => {
      const found = performanceObservers.find((observer) =>
        observer.observed.some((options) => options["type"] === type),
      );
      assert.ok(found !== undefined, `missing performance observer for ${type}`);
      return found;
    },
    scrollPoll: () => {
      const timer = [...intervals.values()].find((interval) => interval.ms === 100);
      assert.ok(timer !== undefined, "missing scroll poll timer");
      return timer.callback;
    },
    stop: () => {
      const stopObserver = windowTarget.__QA_OBSERVER_STOP__;
      assert.ok(stopObserver !== undefined, "observer stop hook is missing");
      stopObserver();
    },
  };
}

/** @param {readonly Record<string, unknown>[]} events @param {number} [index] */
export function eventAt(events, index = 0) {
  const event = events[index];
  assert.ok(event !== undefined, `missing event at index ${index}`);
  return event;
}

/** @param {unknown} value @param {number} expected */
export function assertClose(value, expected) {
  assert.equal(typeof value, "number");
  assert.ok(typeof value === "number" && Math.abs(value - expected) < 1e-9, `${String(value)} != ${expected}`);
}
