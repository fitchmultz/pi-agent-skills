import assert from "node:assert/strict";
import test from "node:test";
import { isRecord } from "../test-support/source-files.mjs";
import { assertClose, createObserverHarness, eventAt, FakeElement } from "./fixtures/dogfood-browser-observer.mjs";

await test("browser observer strips sensitive URL parts from page, resource, longtask, and error events", () => {
  const harness = createObserverHarness();
  const ready = eventAt(harness.events());
  assert.equal(ready["url"], "https://app.example.test/dashboard");
  assert.equal(ready["privacyMode"], "default-safe");

  harness.perf("resource").emit([
    { name: "https://app.example.test/api/items?token=secret", initiatorType: "fetch", duration: 50, startTime: 10 },
    { name: "https://app.example.test/api/slow?token=secret", initiatorType: "fetch", duration: 1500, startTime: 20 },
  ]);
  const slowResources = harness.eventsOf("perf_resource_slow");
  assert.equal(slowResources.length, 1);
  assert.equal(eventAt(slowResources)["name"], "https://app.example.test/api/slow");
  assert.equal(eventAt(slowResources)["initiatorType"], "fetch");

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

  harness.perf("longtask").emit([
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
    { duration: 60, startTime: 40, toJSON: () => ({ name: "file:///tmp/task.js?token=secret" }) },
  ]);
  const longtasks = harness.eventsOf("perf_longtask");
  assert.equal(longtasks.length, 2);
  const firstLongtask = eventAt(longtasks, 0);
  assert.equal(firstLongtask["name"], "https://app.example.test/task");
  assert.equal(firstLongtask["url"], "https://app.example.test/page");
  assert.equal(firstLongtask["sourceURL"], "https://app.example.test/script.js");
  assert.equal(firstLongtask["containerSrc"], "https://app.example.test/frame");
  assert.deepEqual(firstLongtask["scripts"], [
    { sourceURL: "https://app.example.test/nested.js", invoker: "click" },
    { sourceURL: "data:" },
    { sourceURL: "blob:https://app.example.test/uuid" },
    { invoker: "https://app.example.test/handler.js" },
    { invoker: "file:///tmp/handler.js" },
    { invoker: "data:" },
    {
      sourceURL: "https://app.example.test/prototype.js",
      invoker: "https://app.example.test/prototype-handler.js",
      containerSrc: "https://app.example.test/prototype-frame",
    },
  ]);
  assert.equal(eventAt(longtasks, 1)["name"], "file:///tmp/task.js");

  const errorCases = [
    { filename: "about:blank?x=1", expected: "about:blank" },
    { filename: "data:text/html,secret?x=1", expected: "data:" },
    { filename: "blob:https://app.example.test/uuid?token=secret", expected: "blob:https://app.example.test/uuid" },
  ];
  for (const { filename } of errorCases) {
    harness.window.dispatch("error", { message: "x", filename, lineno: 1, colno: 2 });
  }
  const errors = harness.eventsOf("window_error");
  assert.deepEqual(
    errors.map((event) => event["source"]),
    errorCases.map(({ expected }) => expected),
  );
  assert.equal(JSON.stringify(harness.events()).includes("secret"), false);
});

await test("browser observer normalizes plain and prototype-getter unhandled rejections", () => {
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

  const harness = createObserverHarness();
  const cases = [
    {
      reason: { name: "AbortError", message: "request aborted", code: "EABORT" },
      expected: { reason: "request aborted", name: "AbortError", message: "request aborted", code: "EABORT" },
    },
    {
      reason: new RejectionLike(),
      expected: { reason: "storage full", name: "QuotaExceededError", message: "storage full", code: 22 },
    },
  ];
  for (const { reason } of cases) {
    harness.window.dispatch("unhandledrejection", { reason });
  }
  const rejections = harness.eventsOf("unhandled_rejection");
  assert.equal(rejections.length, cases.length);
  for (const [index, { expected }] of cases.entries()) {
    const event = eventAt(rejections, index);
    assert.deepEqual(
      { reason: event["reason"], name: event["name"], message: event["message"], code: event["code"] },
      expected,
    );
  }
});

await test("browser observer captures all sanitized resource timings when enabled", () => {
  const harness = createObserverHarness({ captureResourceTimings: true });
  assert.equal(eventAt(harness.events())["privacyMode"], "custom");
  harness
    .perf("resource")
    .emit([
      { name: "https://app.example.test/api/fast?token=secret", initiatorType: "fetch", duration: 20, startTime: 5 },
    ]);
  const resources = harness.eventsOf("perf_resource");
  assert.equal(resources.length, 1);
  assert.equal(eventAt(resources)["name"], "https://app.example.test/api/fast");
});

await test("browser observer serializes prototype-only layout shift sources and breaks cycles", () => {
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
  harness.perf("layout-shift").emit([{ ...shift, toJSON: () => shift }]);
  const event = eventAt(harness.eventsOf("perf_layout_shift"));
  assert.ok(Array.isArray(event["sources"]) && isRecord(event["sources"][0]));
  const source = event["sources"][0];
  assert.ok(isRecord(source["node"]) && source["node"]["id"] === "banner");
  assert.deepEqual(source["previousRect"], { x: 10 });
  assert.deepEqual(source["currentRect"], { x: 30 });
  assert.equal(event["cycle"], null);
});

await test("browser observer groups CLS session windows and resets rAF gaps across visibility changes", () => {
  const harness = createObserverHarness();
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
  harness
    .perf("layout-shift")
    .emit([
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
  const shifts = harness.eventsOf("perf_layout_shift");
  assert.equal(shifts.length, 9);
  assertClose(eventAt(shifts, 0)["sessionValue"], 0.005);
  assertClose(eventAt(shifts, 1)["sessionValue"], 0.009);
  assert.equal(eventAt(shifts, 2)["sessionStartTime"], 1400);
  assertClose(eventAt(shifts, 2)["sessionValue"], 0.002);
  assert.equal(eventAt(shifts, 7)["sessionStartTime"], 1400);
  assert.equal(eventAt(shifts, 8)["sessionStartTime"], 6400);
  assertClose(eventAt(shifts, 8)["sessionValue"], 0.003);

  harness.stepRaf(16);
  assert.equal(harness.eventsOf("raf_gap").length, 0);
  harness.document.dispatch("visibilitychange", {});
  harness.stepRaf(50000);
  assert.equal(harness.eventsOf("raf_gap").length, 0);
  harness.stepRaf(50016);
  harness.stepRaf(50050);
  const gaps = harness.eventsOf("raf_gap");
  assert.equal(gaps.length, 1);
  assert.equal(eventAt(gaps)["delta"], 34);
});

await test("browser observer resolves composed targets, container scrolls, and tears down cleanly", () => {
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

  const click = eventAt(harness.eventsOf("click"));
  assert.equal(click["tag"], "BUTTON");
  assert.equal(click["id"], "inner");
  assert.equal(click["label"], "Save changes");
  assert.deepEqual(click["box"], { x: 1, y: 2, width: 30, height: 40 });
  const focus = eventAt(harness.eventsOf("focusin"));
  assert.equal(focus["tag"], "BUTTON");
  assert.equal(focus["id"], "inner");
  const scroll = eventAt(harness.eventsOf("scroll_change"));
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

  harness.stop();
  assert.equal(harness.window.__QA_OBSERVER_INSTALLED__, false);
  assert.equal(harness.intervals.size, 0);
  assert.ok(harness.cancelledRafs.length > 0);
  assert.equal(harness.rafCallbacks.size, 0);
  assert.ok(harness.performanceObservers.every((observer) => observer.disconnected));
  assert.equal(mutationObserver.disconnected, true);
  assert.equal(harness.window.listeners.length, 0);
  assert.equal(harness.document.listeners.length, 0);
});

await test("browser observer throttles container scroll events per element and flushes pending moves", () => {
  const harness = createObserverHarness();
  const scroller = new FakeElement("DIV", "scroller");
  const other = new FakeElement("DIV", "other");
  /** @param {FakeElement} target */
  const dispatchScroll = (target) => {
    harness.document.dispatch("scroll", { target, composedPath: () => [target] });
  };

  scroller.scrollLeft = 5;
  scroller.scrollTop = 120;
  dispatchScroll(scroller);
  harness.setClock(50);
  scroller.scrollLeft = 8;
  scroller.scrollTop = 122;
  dispatchScroll(scroller);
  other.scrollLeft = 7;
  dispatchScroll(other);
  let scrolls = harness.eventsOf("scroll_change");
  assert.deepEqual(
    scrolls.map((event) => event["id"]),
    ["scroller", "other"],
  );

  harness.setClock(100);
  scroller.scrollLeft = 9;
  scroller.scrollTop = 123;
  dispatchScroll(scroller);
  assert.equal(harness.eventsOf("scroll_change").length, 3);

  harness.setClock(110);
  scroller.scrollTop = 150;
  dispatchScroll(scroller);
  assert.equal(harness.eventsOf("scroll_change").length, 4);

  harness.setClock(120);
  scroller.scrollLeft = 11;
  scroller.scrollTop = 151;
  dispatchScroll(scroller);
  assert.equal(harness.eventsOf("scroll_change").length, 4);

  const poll = harness.scrollPoll();
  harness.setClock(150);
  poll();
  scrolls = harness.eventsOf("scroll_change");
  assert.equal(scrolls.length, 5);
  assert.equal(eventAt(scrolls, 4)["x"], 11);
  assert.equal(eventAt(scrolls, 4)["y"], 151);
  poll();
  assert.equal(harness.eventsOf("scroll_change").length, 5);
});
