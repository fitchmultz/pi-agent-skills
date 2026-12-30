(() => {
  /**
   * @typedef {{
   *   captureElementText: boolean,
   *   captureResourceTimings: boolean,
   *   captureUserAgent: boolean,
   * }} ObserverOptions
   */
  /**
   * @typedef {Record<string, unknown> & {
   *   t: number,
   *   wall: number,
   *   kind: string,
   *   url: string,
   *   visibility: DocumentVisibilityState,
   * }} QaEvent
   */
  /**
   * @typedef {Window & typeof globalThis & {
   *   __QA_OBSERVER_INSTALLED__?: boolean,
   *   __QA_OBSERVER_STOP__?: () => void,
   *   __VFR_OBSERVER_OPTIONS__?: Partial<ObserverOptions>,
   *   __QA_EVENTS__?: QaEvent[],
   * }} QaWindow
   */
  /** @type {QaWindow} */
  const qaWindow = window;
  if (qaWindow.__QA_OBSERVER_INSTALLED__ === true) {
    return;
  }

  /** @type {ObserverOptions} */
  const options = {
    captureElementText: false,
    captureResourceTimings: false,
    captureUserAgent: false,
    ...qaWindow.__VFR_OBSERVER_OPTIONS__,
  };

  /** @type {QaEvent[]} */
  const events = [];
  const MAX_EVENTS = 5000;
  /** @type {(() => void)[]} */
  const teardown = [];

  /**
   * @param {unknown} value
   * @param {number} [max]
   * @returns {string}
   */
  const safeText = (value, max = 160) => {
    try {
      if (value === null || value === undefined) {
        return "";
      }
      let text;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        text = String(value);
      } else if (value instanceof Error) {
        text = value.message;
      } else {
        text = Object.prototype.toString.call(value);
      }
      return text.replace(/\s+/g, " ").slice(0, max);
    } catch {
      return "";
    }
  };

  /**
   * @param {unknown} [value]
   * @returns {string}
   */
  const safeUrl = (value = location.href) => {
    try {
      const raw = typeof value === "string" ? value : "";
      if (raw.length === 0) {
        return "";
      }
      const url = new URL(raw, location.href);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return `${url.origin}${url.pathname}`;
      }
      if (url.protocol === "about:") {
        return `about:${url.pathname}`;
      }
      if (url.protocol === "data:") {
        return "data:";
      }
      if (url.protocol === "blob:") {
        if (/^https?:\/\//i.test(url.pathname)) {
          return `blob:${safeUrl(url.pathname)}`;
        }
        return "blob:";
      }
      if (url.protocol === "file:") {
        return `file://${url.pathname}`;
      }
      return url.protocol;
    } catch {
      return "";
    }
  };

  const urlSchemePattern = /^(?:https?:|file:|blob:|data:|about:)/i;

  /**
   * @param {object} value
   * @returns {object | null}
   */
  const perfToJSONObject = (value) => {
    const toJSON = /** @type {{ toJSON?: unknown }} */ (value).toJSON;
    if (typeof toJSON !== "function") {
      return null;
    }
    try {
      /** @type {unknown} */
      const serialized = toJSON.call(value);
      if (serialized !== null && typeof serialized === "object" && serialized !== value) {
        return serialized;
      }
    } catch {
      return null;
    }
    return null;
  };

  /**
   * @param {object} value
   */
  const perfKeys = (value) => {
    const keys = Object.keys(value);
    if (keys.length > 0) {
      return keys;
    }
    // Some WebIDL objects expose their entire payload through prototype getters.
    const proto = Reflect.getPrototypeOf(value);
    return proto === null
      ? []
      : Object.getOwnPropertyNames(proto).filter(
          (name) => name !== "__proto__" && Object.getOwnPropertyDescriptor(proto, name)?.get !== undefined,
        );
  };

  /**
   * @param {string} key
   * @param {string} value
   */
  const sanitizePerfString = (key, value) => {
    if (key === "url" || key === "sourceURL" || key === "containerSrc") {
      return value.length > 0 ? safeUrl(value) : "";
    }
    return (key === "name" || key === "invoker") && urlSchemePattern.test(value) ? safeUrl(value) : value;
  };

  /**
   * @param {string} key
   * @param {unknown} value
   * @param {WeakSet<object>} [ancestors]
   * @returns {unknown}
   */
  const sanitizePerfValue = (key, value, ancestors = new WeakSet()) => {
    if (typeof value === "string") {
      return sanitizePerfString(key, value);
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (ancestors.has(value)) {
      return null;
    }
    if (key === "node") {
      return value instanceof Element ? elementPayload(value) : null;
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizePerfValue("", item, ancestors));
      }
      const serialized = perfToJSONObject(value);
      if (serialized !== null) {
        return sanitizePerfValue(key, serialized, ancestors);
      }
      /** @type {Record<string, unknown>} */
      const result = {};
      for (const childKey of perfKeys(value)) {
        if (childKey !== "serverTiming") {
          result[childKey] = sanitizePerfValue(childKey, Reflect.get(value, childKey), ancestors);
        }
      }
      return result;
    } finally {
      ancestors.delete(value);
    }
  };

  /**
   * @param {PerformanceEntry} entry
   * @returns {Record<string, unknown>}
   */
  const safeEntry = (entry) => {
    const raw = perfToJSONObject(entry) ?? { name: entry.name, startTime: entry.startTime, duration: entry.duration };
    const sanitized = sanitizePerfValue("", raw);
    if (sanitized === null || typeof sanitized !== "object" || Array.isArray(sanitized)) {
      return {};
    }
    return { ...sanitized };
  };

  /**
   * @param {Element | null} el
   * @param {string} name
   * @returns {string | undefined}
   */
  const attrOrUndefined = (el, name) => {
    const value = el?.getAttribute(name) ?? "";
    return value.length > 0 ? value : undefined;
  };

  /**
   * @param {Event} event
   * @returns {EventTarget | null}
   */
  const eventTarget = (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const first = path[0];
    return first === undefined ? event.target : first;
  };

  /**
   * @param {EventTarget | null} target
   * @returns {Record<string, unknown>}
   */
  const elementPayload = (target) => {
    const el = target instanceof Element ? target : null;
    const id = el?.id ?? "";
    return {
      tag: el?.tagName,
      id: id.length > 0 ? id : undefined,
      role: attrOrUndefined(el, "role"),
      label: attrOrUndefined(el, "aria-label"),
      placeholder: attrOrUndefined(el, "placeholder"),
      text: options.captureElementText ? safeText(el?.textContent, 120) : undefined,
    };
  };

  /**
   * @param {string} kind
   * @param {Record<string, unknown>} [data]
   */
  const log = (kind, data = {}) => {
    /** @type {QaEvent} */
    const event = {
      t: performance.now(),
      wall: Date.now(),
      kind,
      url: safeUrl(),
      visibility: document.visibilityState,
      ...data,
    };
    events.push(event);
    if (events.length > MAX_EVENTS) {
      events.shift();
    }
    try {
      console.log(`__QA_EVENT__${JSON.stringify(event)}`);
    } catch {
      /* Ignore telemetry serialization failures in host pages. */
    }
  };

  /**
   * @param {unknown} reason
   * @returns {Record<string, unknown> | null}
   */
  const rejectionFields = (reason) => {
    if (reason === null || typeof reason !== "object") {
      return null;
    }
    /** @type {Record<string, unknown>} */
    const payload = {};
    try {
      if ("name" in reason && typeof reason.name === "string") {
        payload["name"] = safeText(reason.name, 80);
      }
      if ("message" in reason && typeof reason.message === "string") {
        payload["message"] = safeText(reason.message, 240);
      }
      if ("code" in reason) {
        const code = reason.code;
        if (typeof code === "string") {
          payload["code"] = safeText(code, 80);
        } else if (typeof code === "number") {
          payload["code"] = code;
        }
      }
    } catch {
      return null;
    }
    return Object.keys(payload).length > 0 ? payload : null;
  };

  /**
   * @param {unknown} reason
   * @returns {Record<string, unknown>}
   */
  const rejectionPayload = (reason) => {
    const payload = rejectionFields(reason);
    if (payload === null) {
      return { reason: safeText(reason, 240) };
    }
    const message = payload["message"];
    const name = payload["name"];
    if (typeof message === "string" && message.length > 0) {
      payload["reason"] = message;
    } else if (typeof name === "string" && name.length > 0) {
      payload["reason"] = name;
    } else if (payload["code"] !== undefined) {
      payload["reason"] = safeText(payload["code"], 80);
    } else {
      payload["reason"] = safeText(reason, 240);
    }
    return payload;
  };

  qaWindow.__QA_EVENTS__ = events;
  log("observer_ready", {
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    userAgent: options.captureUserAgent ? navigator.userAgent : undefined,
    privacyMode:
      options.captureElementText || options.captureResourceTimings || options.captureUserAgent
        ? "custom"
        : "default-safe",
  });

  /** @param {ErrorEvent} e */
  const handleWindowError = (e) => {
    log("window_error", {
      message: safeText(e.message, 240),
      source: safeUrl(e.filename),
      line: e.lineno,
      col: e.colno,
    });
  };
  qaWindow.addEventListener("error", handleWindowError);
  teardown.push(() => qaWindow.removeEventListener("error", handleWindowError));

  /** @param {PromiseRejectionEvent} e */
  const handleUnhandledRejection = (e) => {
    log("unhandled_rejection", rejectionPayload(e.reason));
  };
  qaWindow.addEventListener("unhandledrejection", handleUnhandledRejection);
  teardown.push(() => qaWindow.removeEventListener("unhandledrejection", handleUnhandledRejection));

  /**
   * @param {PerformanceEntry} entry
   */
  const handleResourcePerf = (entry) => {
    if (!options.captureResourceTimings && entry.duration < 1000) {
      return;
    }
    const initiatorType =
      "initiatorType" in entry && typeof entry.initiatorType === "string" ? entry.initiatorType : undefined;
    log(options.captureResourceTimings ? "perf_resource" : "perf_resource_slow", {
      name: safeUrl(entry.name),
      initiatorType,
      duration: entry.duration,
      startTime: entry.startTime,
    });
  };

  /** @type {{ startTime: number, lastTime: number, value: number } | null} */
  let clsSession = null;
  let clsMaxSession = 0;

  /**
   * @param {PerformanceEntry} entry
   * @param {Record<string, unknown>} json
   */
  const handleLayoutShift = (entry, json) => {
    if ("hadRecentInput" in entry && entry.hadRecentInput === true) {
      return;
    }
    const value = "value" in entry && typeof entry.value === "number" ? entry.value : 0;
    if (!(value > 0)) {
      return;
    }
    const startTime =
      typeof entry.startTime === "number" && Number.isFinite(entry.startTime) ? entry.startTime : performance.now();
    if (clsSession === null || startTime - clsSession.lastTime >= 1000 || startTime - clsSession.startTime >= 5000) {
      clsSession = { startTime, lastTime: startTime, value: 0 };
    }
    clsSession.lastTime = startTime;
    clsSession.value += value;
    clsMaxSession = Math.max(clsMaxSession, clsSession.value);
    log("perf_layout_shift", {
      ...json,
      value,
      sessionValue: clsSession.value,
      maxSessionValue: clsMaxSession,
      sessionStartTime: clsSession.startTime,
      sessionDuration: Math.max(0, startTime - clsSession.startTime),
    });
  };

  /**
   * @param {string} type
   * @param {PerformanceEntry} entry
   */
  const handlePerfEntry = (type, entry) => {
    if (type === "resource") {
      handleResourcePerf(entry);
      return;
    }
    const json = safeEntry(entry);
    if (type === "layout-shift") {
      handleLayoutShift(entry, json);
      return;
    }
    if (type === "longtask" || type === "long-animation-frame") {
      if (entry.duration >= 50) {
        log(`perf_${type.replaceAll("-", "_")}`, json);
      }
      return;
    }
    if (type === "event") {
      if (entry.duration >= 40) {
        log("perf_event", json);
      }
      return;
    }
    log(`perf_${type}`, json);
  };

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [optionsForObserver]
   */
  const observePerf = (type, optionsForObserver = {}) => {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          handlePerfEntry(type, entry);
        }
      });
      observer.observe({ type, buffered: true, ...optionsForObserver });
      teardown.push(() => observer.disconnect());
    } catch {
      /* Unsupported observer entry type on this browser. */
    }
  };

  for (const type of [
    "long-animation-frame",
    "longtask",
    "layout-shift",
    "event",
    "paint",
    "largest-contentful-paint",
    "resource",
    "navigation",
  ]) {
    observePerf(type, type === "event" ? { durationThreshold: 40 } : {});
  }

  let lastRaf = performance.now();
  let rafResetPending = false;
  let rafId = 0;
  /** @type {number[]} */
  const rafSamples = [];
  /** @param {number} now */
  const raf = (now) => {
    if (rafResetPending) {
      rafResetPending = false;
      lastRaf = now;
    } else {
      const delta = now - lastRaf;
      lastRaf = now;
      rafSamples.push(delta);
      if (rafSamples.length > 300) {
        rafSamples.shift();
      }
      if (delta > 25) {
        log("raf_gap", { delta });
      }
    }
    rafId = requestAnimationFrame(raf);
  };
  rafId = requestAnimationFrame(raf);
  teardown.push(() => cancelAnimationFrame(rafId));

  const rafSummaryTimer = setInterval(() => {
    if (rafSamples.length === 0) {
      return;
    }
    const sorted = [...rafSamples].sort((a, b) => a - b);
    /** @param {number} p */
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    log("raf_summary", {
      count: sorted.length,
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: sorted[sorted.length - 1],
    });
  }, 5000);
  teardown.push(() => clearInterval(rafSummaryTimer));

  /** @type {WeakMap<Element, { x: number, y: number, time: number }>} */
  const containerScrollState = new WeakMap();
  /** @type {Set<Element>} */
  const pendingContainerScrolls = new Set();
  /** @param {Element} target */
  const logContainerScroll = (target) => {
    log("scroll_change", {
      ...elementPayload(target),
      container: true,
      x: target.scrollLeft,
      y: target.scrollTop,
    });
  };
  let lastScroll = { x: scrollX, y: scrollY };
  const scrollPollTimer = setInterval(() => {
    const dx = scrollX - lastScroll.x;
    const dy = scrollY - lastScroll.y;
    if (Math.abs(dx) > 20 || Math.abs(dy) > 20) {
      log("scroll_change", { x: scrollX, y: scrollY, dx, dy });
    }
    lastScroll = { x: scrollX, y: scrollY };
    const pending = [...pendingContainerScrolls];
    pendingContainerScrolls.clear();
    for (const target of pending) {
      const last = containerScrollState.get(target);
      if (last && (target.scrollLeft !== last.x || target.scrollTop !== last.y)) {
        containerScrollState.set(target, {
          x: target.scrollLeft,
          y: target.scrollTop,
          time: performance.now(),
        });
        logContainerScroll(target);
      }
    }
  }, 100);
  teardown.push(() => clearInterval(scrollPollTimer));
  teardown.push(() => pendingContainerScrolls.clear());

  /** @param {FocusEvent} e */
  const handleFocusIn = (e) => {
    log("focusin", elementPayload(eventTarget(e)));
  };
  document.addEventListener("focusin", handleFocusIn, true);
  teardown.push(() => document.removeEventListener("focusin", handleFocusIn, true));

  /** @param {MouseEvent} e */
  const handleClick = (e) => {
    const target = eventTarget(e);
    const rect = target instanceof Element ? target.getBoundingClientRect() : undefined;
    log("click", {
      ...elementPayload(target),
      x: e.clientX,
      y: e.clientY,
      box: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined,
    });
  };
  document.addEventListener("click", handleClick, true);
  teardown.push(() => document.removeEventListener("click", handleClick, true));

  /** @param {Event} e */
  const handleDocumentScroll = (e) => {
    const target = eventTarget(e);
    if (!(target instanceof Element)) {
      return;
    }
    const now = performance.now();
    const last = containerScrollState.get(target);
    const dx = last ? Math.abs(target.scrollLeft - last.x) : 0;
    const dy = last ? Math.abs(target.scrollTop - last.y) : 0;
    if (last && now - last.time < 100 && dx <= 20 && dy <= 20) {
      pendingContainerScrolls.add(target);
      return;
    }
    pendingContainerScrolls.delete(target);
    containerScrollState.set(target, {
      x: target.scrollLeft,
      y: target.scrollTop,
      time: now,
    });
    logContainerScroll(target);
  };
  document.addEventListener("scroll", handleDocumentScroll, true);
  teardown.push(() => document.removeEventListener("scroll", handleDocumentScroll, true));

  let mutationCount = 0;
  const mutationObserver = new MutationObserver((records) => {
    mutationCount += records.length;
  });
  mutationObserver.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  teardown.push(() => mutationObserver.disconnect());

  const mutationTimer = setInterval(() => {
    if (mutationCount > 50) {
      log("mutation_burst", { count: mutationCount });
    }
    mutationCount = 0;
  }, 250);
  teardown.push(() => clearInterval(mutationTimer));

  const handleVisibilityChange = () => {
    lastRaf = performance.now();
    rafResetPending = true;
    rafSamples.length = 0;
    log("visibility_change", { state: document.visibilityState });
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);
  teardown.push(() => document.removeEventListener("visibilitychange", handleVisibilityChange));

  const handleResize = () => {
    log("resize", { width: innerWidth, height: innerHeight, dpr: devicePixelRatio });
  };
  qaWindow.addEventListener("resize", handleResize);
  teardown.push(() => qaWindow.removeEventListener("resize", handleResize));

  qaWindow.__QA_OBSERVER_STOP__ = () => {
    for (const cleanup of teardown.splice(0)) {
      try {
        cleanup();
      } catch {
        /* Ignore teardown errors from partially initialized host pages. */
      }
    }
    qaWindow.__QA_OBSERVER_INSTALLED__ = false;
  };
  qaWindow.__QA_OBSERVER_INSTALLED__ = true;
})();
