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
   *   __VFR_OBSERVER_OPTIONS__?: Partial<ObserverOptions>,
   *   __QA_EVENTS__?: QaEvent[],
   * }} QaWindow
   */
  /** @type {QaWindow} */
  const qaWindow = window;
  if (qaWindow.__QA_OBSERVER_INSTALLED__ === true) {
    return;
  }
  qaWindow.__QA_OBSERVER_INSTALLED__ = true;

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
      const url = new URL(raw, location.href);
      return `${url.origin}${url.pathname}`;
    } catch {
      return "";
    }
  };

  /**
   * @param {PerformanceEntry} entry
   * @returns {Record<string, unknown>}
   */
  const safeEntry = (entry) => {
    /** @type {unknown} */
    const raw =
      typeof entry.toJSON === "function"
        ? entry.toJSON()
        : {
            name: entry.name,
            startTime: entry.startTime,
            duration: entry.duration,
          };
    /** @type {Record<string, unknown>} */
    const json = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...raw } : {};
    if (typeof json.name === "string" && /^https?:/i.test(json.name)) {
      json.name = safeUrl(json.name);
    }
    delete json.serverTiming;
    return json;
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

  qaWindow.__QA_EVENTS__ = events;
  log("observer_ready", {
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    userAgent: options.captureUserAgent ? navigator.userAgent : undefined,
    privacyMode:
      options.captureElementText || options.captureResourceTimings || options.captureUserAgent
        ? "custom"
        : "default-safe",
  });

  qaWindow.addEventListener("error", (e) => {
    log("window_error", {
      message: safeText(e.message, 240),
      source: safeUrl(e.filename),
      line: e.lineno,
      col: e.colno,
    });
  });

  qaWindow.addEventListener("unhandledrejection", (e) => {
    log("unhandled_rejection", { reason: safeText(e.reason, 240) });
  });

  /**
   * @param {PerformanceEntry} entry
   */
  const handleResourcePerf = (entry) => {
    if (options.captureResourceTimings || entry.duration < 1000) {
      return;
    }
    const initiatorType =
      "initiatorType" in entry && typeof entry.initiatorType === "string" ? entry.initiatorType : undefined;
    log("perf_resource_slow", {
      name: safeUrl(entry.name),
      initiatorType,
      duration: entry.duration,
      startTime: entry.startTime,
    });
  };

  /**
   * @param {string} type
   * @param {PerformanceEntry} entry
   */
  const handlePerfEntry = (type, entry) => {
    const json = safeEntry(entry);
    if (type === "resource") {
      handleResourcePerf(entry);
      return;
    }
    if (type === "layout-shift") {
      const hadRecentInput = "hadRecentInput" in entry && entry.hadRecentInput === true;
      const value = "value" in entry && typeof entry.value === "number" ? entry.value : 0;
      if (!hadRecentInput && value > 0.01) {
        log("perf_layout_shift", json);
      }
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
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          handlePerfEntry(type, entry);
        }
      }).observe({ type, buffered: true, ...optionsForObserver });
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
  /** @type {number[]} */
  const rafSamples = [];
  /** @param {number} now */
  const raf = (now) => {
    const delta = now - lastRaf;
    lastRaf = now;
    rafSamples.push(delta);
    if (rafSamples.length > 300) {
      rafSamples.shift();
    }
    if (delta > 25) {
      log("raf_gap", { delta });
    }
    requestAnimationFrame(raf);
  };
  requestAnimationFrame(raf);

  setInterval(() => {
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

  let lastScroll = { x: scrollX, y: scrollY };
  setInterval(() => {
    const dx = scrollX - lastScroll.x;
    const dy = scrollY - lastScroll.y;
    if (Math.abs(dx) > 20 || Math.abs(dy) > 20) {
      log("scroll_change", { x: scrollX, y: scrollY, dx, dy });
    }
    lastScroll = { x: scrollX, y: scrollY };
  }, 100);

  document.addEventListener(
    "focusin",
    (e) => {
      log("focusin", elementPayload(e.target));
    },
    true,
  );

  document.addEventListener(
    "click",
    (e) => {
      const rect = e.target instanceof Element ? e.target.getBoundingClientRect() : undefined;
      log("click", {
        ...elementPayload(e.target),
        x: e.clientX,
        y: e.clientY,
        box: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined,
      });
    },
    true,
  );

  let mutationCount = 0;
  new MutationObserver((records) => {
    mutationCount += records.length;
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  setInterval(() => {
    if (mutationCount > 50) {
      log("mutation_burst", { count: mutationCount });
    }
    mutationCount = 0;
  }, 250);

  document.addEventListener("visibilitychange", () => {
    log("visibility_change", { state: document.visibilityState });
  });

  qaWindow.addEventListener("resize", () => {
    log("resize", { width: innerWidth, height: innerHeight, dpr: devicePixelRatio });
  });
})();
