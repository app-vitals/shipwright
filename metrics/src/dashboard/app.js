/**
 * app.js — Shipwright Metrics Dashboard
 * Single JS file: data fetching, KPI updates, chart rendering, date picker.
 * Fetches /metrics/summary, /metrics/trends, and /metrics/features (3 endpoints).
 */
(() => {
  const REFRESH_INTERVAL = 60;

  let currentRange = "today";
  // Selected account (null = no param; "all" = explicit every account). Set once at boot from the server-resolved
  // marker, else `?account=` / `?accountId=`, else the navbar selector's
  // cookie; a change reloads the page, so it never varies within a page view.
  let currentAccount = null;
  let trendsChart = null;
  let lastTrendsRows = [];
  let modalChart = null;
  let mergedPrsBarChart = null;
  let mergedPrsTrendChart = null;
  let lastMergedPrsTrend = [];
  let coverageTrendChart = null;
  let lastCoverageTrend = [];

  // ─── Theme ───────────────────────────────────────────────────────────────

  // Must match THEME_STORAGE_KEY in dashboard-page.ts (the <head> boot script).
  const THEME_STORAGE_KEY = "shipwright-theme";

  /** A saved choice wins; otherwise the system preference; otherwise light. */
  function resolveTheme(stored, prefersDark) {
    if (stored === "dark" || stored === "light") return stored;
    return prefersDark ? "dark" : "light";
  }

  function nextTheme(current) {
    return current === "dark" ? "light" : "dark";
  }

  function readStoredTheme() {
    try {
      return localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      return null; // storage blocked (private mode, sandboxed frame)
    }
  }

  // A canvas cannot resolve CSS custom properties, so chart colours are read
  // from the computed style of <html> when a chart is drawn or re-themed.
  function themeColor(name) {
    return getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
  }

  /** Re-colour a live chart's legend, ticks and grid for the current theme. */
  function applyChartTheme(chart) {
    if (!chart) return;
    const legend = chart.options?.plugins?.legend?.labels;
    if (legend) legend.color = themeColor("--text");
    for (const scale of Object.values(chart.options?.scales ?? {})) {
      if (scale?.ticks) scale.ticks.color = themeColor("--text-dim");
      if (scale?.grid) scale.grid.color = themeColor("--surface-raised");
    }
    chart.update("none");
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const btn = document.getElementById("theme-toggle");
    if (btn) btn.setAttribute("aria-pressed", String(theme === "dark"));
    for (const chart of [
      trendsChart,
      modalChart,
      mergedPrsBarChart,
      mergedPrsTrendChart,
      coverageTrendChart,
    ]) {
      applyChartTheme(chart);
    }
  }

  function initThemeToggle() {
    const root = document.documentElement;
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    // When the shared toolbar ships its own site-wide toggle, it owns the
    // theme (same storage key, same data-theme attribute). The dashboard then
    // drops its own button and only re-colours its charts on each change.
    if (document.getElementById("vos-theme-toggle")) {
      const own = document.getElementById("theme-toggle");
      if (own) own.hidden = true;
      document.addEventListener("vos-theme-change", (e) => {
        applyTheme(e.detail?.theme === "dark" ? "dark" : "light");
      });
      applyTheme(root.getAttribute("data-theme") === "dark" ? "dark" : "light");
      return;
    }
    applyTheme(
      root.getAttribute("data-theme") ??
        resolveTheme(readStoredTheme(), Boolean(mq?.matches)),
    );
    const btn = document.getElementById("theme-toggle");
    if (btn) {
      btn.addEventListener("click", () => {
        const theme = nextTheme(root.getAttribute("data-theme"));
        try {
          localStorage.setItem(THEME_STORAGE_KEY, theme);
        } catch {
          // storage blocked: the choice still applies for this page view
        }
        applyTheme(theme);
      });
    }
    // With no saved choice, keep following the system setting as it changes.
    mq?.addEventListener?.("change", (e) => {
      if (readStoredTheme() === null) applyTheme(resolveTheme(null, e.matches));
    });
  }

  // Fixed origin taxonomy + colors, shared by the bar and trend charts so
  // legend/tooltip semantics stay identical across both (unknown is grey).
  const ORIGIN_KEYS = [
    "shipwright",
    "ci",
    "dependency_bot",
    "human",
    "unknown",
  ];
  const ORIGIN_COLORS = {
    shipwright: "#00ccaa",
    ci: "#4488ff",
    dependency_bot: "#cc8844",
    human: "#cc44aa",
    unknown: "#888888",
  };

  function originLabel(origin) {
    if (origin === "ci") return "CI";
    return origin
      .split("_")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }

  // ─── Date range helpers ───────────────────────────────────────────────────

  /** "", "all" and missing mean every account (no param is sent). */
  function normalizeAccountId(raw) {
    const v = typeof raw === "string" ? raw.trim() : "";
    return v === "" || v.toLowerCase() === "all" ? null : v;
  }

  /**
   * The account a page URL / cookie names. `?accountId=` (legacy alias) and
   * `?account=` (the navbar selector's param) beat the persisted
   * `shipwright_account` cookie; `accountId` wins when both are present, the
   * same precedence the server uses. null = all accounts.
   */
  function accountSearch(search, cookieHeader) {
    const params = new URLSearchParams(search);
    const explicit = params.get("accountId") ?? params.get("account");
    if (explicit !== null) return normalizeAccountId(explicit);
    const m = /(?:^|;\s*)shipwright_account=([^;]*)/.exec(cookieHeader || "");
    if (!m) return null;
    try {
      return normalizeAccountId(decodeURIComponent(m[1]));
    } catch {
      return null;
    }
  }

  /**
   * Explicit "every account" selection. Sent as `accountId=all` so the API
   * does not fall back to the `shipwright_account` cookie (which it does when
   * no param is present). Only the navbar selector's marker produces it.
   */
  const ALL_ACCOUNTS = "all";

  /**
   * The account to scope `/metrics/*` calls to, from the server-rendered
   * `#dashboard-account` marker value. No marker (null: pinned owners,
   * members, public, or a failed account list) sends no param; a marker that
   * resolves to all sends the explicit {@link ALL_ACCOUNTS}.
   */
  function bootAccount(markerValue) {
    if (markerValue === null || markerValue === undefined) return null;
    return normalizeAccountId(markerValue) ?? ALL_ACCOUNTS;
  }

  function accountParam(accountId) {
    if (accountId === ALL_ACCOUNTS) return `accountId=${ALL_ACCOUNTS}`;
    const id = normalizeAccountId(accountId);
    return id ? `accountId=${encodeURIComponent(id)}` : "";
  }

  function buildQuery(range, accountId) {
    const base =
      typeof range === "string"
        ? `preset=${range}`
        : `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
    const acct = accountParam(accountId);
    return acct ? `${base}&${acct}` : base;
  }

  /**
   * Href for one export button: the group's route under the metrics base with
   * the selected range and account (same params the reads use). A custom
   * range is not offered by the picker, but is handled like buildQuery does.
   */
  function buildExportHref(metricsBase, group, range, accountId) {
    return `${metricsBase}/export/${group}?${buildQuery(range, accountId)}`;
  }

  // Point every export button at the current range and account.
  function updateExportLinks() {
    for (const a of document.querySelectorAll("a.export-btn[data-export]")) {
      a.setAttribute(
        "href",
        buildExportHref(
          getApiBase(),
          a.getAttribute("data-export"),
          currentRange,
          currentAccount,
        ),
      );
    }
  }

  function groupByForRange(range) {
    if (range === "today") return "hour";
    if (range === "90d") return "week";
    return "day"; // 7d, 30d, custom
  }

  // /metrics/merged-prs only accepts day|week (no hour bucket) — map "today"
  // down to "day" rather than changing groupByForRange, which /metrics/trends
  // still relies on for its hourly bucket.
  function mergedPrsGroupByForRange(range) {
    const gb = groupByForRange(range);
    return gb === "hour" ? "day" : gb;
  }

  function rangeFromButton(btn) {
    const r = btn.dataset.range;
    if (r === "today" || r === "7d" || r === "30d" || r === "90d") return r;
    return "today";
  }

  // ─── Loading / Error ──────────────────────────────────────────────────────

  function setLoading(loading) {
    for (const card of document.querySelectorAll(".kpi-card")) {
      card.classList.toggle("kpi-card--loading", loading);
    }
    const chart = document.querySelector(".chart-container");
    if (chart) chart.classList.toggle("chart--loading", loading);
  }

  function showError(message) {
    let toast = document.getElementById("error-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "error-toast";
      toast.setAttribute("role", "alert");
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove("visible"), 5000);
  }

  // ─── Freshness / Countdown ────────────────────────────────────────────────

  function updateFreshness(
    generatedAt,
    elId = "freshness-indicator",
    prefix = "",
  ) {
    const el = document.getElementById(elId);
    if (!el || !generatedAt) return;
    const ageSec = Math.round(
      (Date.now() - new Date(generatedAt).getTime()) / 1000,
    );
    el.textContent = `${prefix}${
      ageSec < 60 ? `${ageSec}s ago` : `${Math.round(ageSec / 60)}m ago`
    }`;
    el.title = String(generatedAt);
  }

  // ─── Fetch ────────────────────────────────────────────────────────────────

  function getApiBase() {
    return `${window.__METRICS_BASE__ || ""}/metrics`;
  }

  /**
   * Issues every `{ url, parse, onError? }` entry at once and resolves to the
   * results in entry order. Pure and DOM-free: takes an injectable `fetchImpl`
   * so it's unit-testable without browser globals.
   *
   * Per-entry error handling: if `onError` is provided, a rejection from
   * either `fetchImpl(url)` or `parse(response)` is passed to it and its
   * return value becomes that entry's result (e.g. fall back to null).
   * Without `onError`, a rejection rejects the batch (Promise.all semantics);
   * sibling requests are not cancelled here — abort them via the signal that
   * `fetchImpl` closes over.
   */
  function fetchConcurrent(entries, fetchImpl) {
    return Promise.all(
      entries.map(async ({ url, parse, onError }) => {
        try {
          const response = await fetchImpl(url);
          return await parse(response);
        } catch (err) {
          if (!onError) throw err;
          return onError(err);
        }
      }),
    );
  }

  /**
   * Generation-numbered load supervisor. Pure and DOM-free: `runLoad`,
   * `render`, `onError` and `createAbortController` are injected.
   *
   * `start(...args)` begins a new load: it aborts the previous load's signal,
   * bumps the generation and calls `runLoad(signal, ...args)`. Only the
   * latest generation may render or report an error; an older generation that
   * resolves (or rejects) late is discarded with `{ status: "superseded" }`.
   * Resolves `{ status: "rendered" | "error" | "superseded" }`.
   */
  function createLoadSupervisor({
    runLoad,
    render,
    onError,
    createAbortController = () => new AbortController(),
  }) {
    let generation = 0;
    let controller = null;
    let inFlight = false;

    async function start(...args) {
      if (controller) controller.abort();
      const gen = ++generation;
      const ctl = createAbortController();
      controller = ctl;
      inFlight = true;
      try {
        const data = await runLoad(ctl.signal, ...args);
        if (gen !== generation) return { status: "superseded" };
        render(data);
        return { status: "rendered" };
      } catch (err) {
        if (gen !== generation) return { status: "superseded" };
        onError(err);
        return { status: "error" };
      } finally {
        if (gen === generation) {
          inFlight = false;
          controller = null;
        }
      }
    }

    return { start, isInFlight: () => inFlight };
  }

  /**
   * Staged-loading supervisor for the below-the-fold sections. Pure and
   * DOM-free: `fetchSection(key, signal, ...args)`, `render(key, data)`,
   * `onError(key, err)` and `onState(key, state)` are injected.
   *
   * Each section key gets its own `createLoadSupervisor`, so every section has
   * an independent generation + abort signal: a response for a superseded
   * range is discarded, and a failure (or a throwing render) is reported only
   * for that key — it never touches another section.
   *
   * - `ensureLoaded(key, ...args)` loads a section the first time it is asked
   *   for; later calls are no-ops.
   * - `reloadLoaded(...args)` refetches only sections already requested
   *   (refresh / range change); never-seen sections stay untouched.
   * - `retry(key, ...args)` refetches a section regardless (error recovery).
   * States passed to `onState`: "loading" | "loaded" | "error".
   */
  function createSectionLoader({
    fetchSection,
    render,
    onError,
    onState = () => {},
    createAbortController,
  }) {
    const supervisors = new Map();
    const requested = new Set();

    function supervisorFor(key) {
      let sup = supervisors.get(key);
      if (!sup) {
        sup = createLoadSupervisor({
          runLoad: (signal, ...args) => {
            onState(key, "loading");
            return fetchSection(key, signal, ...args);
          },
          render: (data) => {
            // Mark loaded first so the section is laid out (not a
            // placeholder) by the time its renderer sizes charts.
            onState(key, "loaded");
            render(key, data);
          },
          onError: (err) => {
            onState(key, "error");
            onError(key, err);
          },
          ...(createAbortController ? { createAbortController } : {}),
        });
        supervisors.set(key, sup);
      }
      return sup;
    }

    function start(key, args) {
      requested.add(key);
      return supervisorFor(key).start(...args);
    }

    return {
      ensureLoaded: (key, ...args) =>
        requested.has(key) ? undefined : start(key, args),
      reloadLoaded: (...args) =>
        Promise.all([...requested].map((key) => start(key, args))),
      retry: (key, ...args) => start(key, args),
      isRequested: (key) => requested.has(key),
    };
  }

  /**
   * Refresh timer + countdown + visibility policy on top of a load supervisor.
   * Pure and DOM-free: timer, ticker and visibility inputs are injected.
   *
   * - `loadNow()` (range change, initial load, tab visible) starts one fresh
   *   load that supersedes any in-flight one; the timer and countdown are
   *   (re)armed when it settles. No-op while hidden.
   * - `tick()` (the refresh timer firing) is skipped while a load is in
   *   flight or the tab is hidden.
   * - `onVisibilityChange()` stops timer + countdown when hidden and starts
   *   exactly one fresh load when visible.
   *
   * `getArgs()` supplies the load arguments (e.g. the live current range) for
   * loads the scheduler starts on its own — timer ticks and tab-visible.
   */
  function createRefreshScheduler({
    supervisor,
    intervalSec,
    getVisibility,
    setTimer,
    clearTimer,
    setTicker,
    clearTicker,
    onCountdown,
    getArgs = () => [],
  }) {
    let timer = null;
    let ticker = null;
    let countdown = intervalSec;

    const isHidden = () => getVisibility() === "hidden";

    function stopTimers() {
      if (timer !== null) clearTimer(timer);
      if (ticker !== null) clearTicker(ticker);
      timer = null;
      ticker = null;
    }

    function countdownTick() {
      onCountdown(countdown);
      countdown = Math.max(0, countdown - 1);
    }

    function schedule() {
      stopTimers();
      if (isHidden()) return;
      countdown = intervalSec;
      countdownTick();
      ticker = setTicker(countdownTick, 1000);
      timer = setTimer(tick, intervalSec * 1000);
    }

    async function loadNow(...args) {
      if (isHidden()) return { status: "skipped" };
      stopTimers();
      const result = await supervisor.start(...args);
      if (result.status !== "superseded") schedule();
      return result;
    }

    function tick() {
      timer = null;
      if (isHidden() || supervisor.isInFlight()) return;
      loadNow(...getArgs());
    }

    function onVisibilityChange() {
      if (isHidden()) stopTimers();
      else loadNow(...getArgs());
    }

    return { loadNow, tick, onVisibilityChange, schedule, stop: stopTimers };
  }

  // Parses a metrics response, treating an API error body as a failure so the
  // caller can show a per-section error instead of an empty-looking panel.
  async function parseMetricsResponse(response) {
    const body = await response.json();
    if (body?.error) throw new Error(String(body.error));
    if (response.ok === false) {
      throw new Error(`HTTP ${response.status}`);
    }
    return body;
  }

  // The tab the server rendered (`window.__ACTIVE_TAB__`); the Operations
  // summary and trends are requested only there.
  function activeTab() {
    return (
      (typeof window !== "undefined" && window.__ACTIVE_TAB__) || "operations"
    );
  }

  function buildCoreUrls(apiBase, range, accountId, tab = "operations") {
    if (tab !== "operations") return [];
    const q = buildQuery(range, accountId);
    return [
      `${apiBase}/summary?${q}`,
      `${apiBase}/trends?${q}&groupBy=${groupByForRange(range)}`,
    ];
  }

  // Summary KPIs and trends: the only data fetched on page load and on every
  // refresh. Every other section is staged (see SECTION_REGISTRY below).
  async function fetchAll(range, signal) {
    const fetchImpl = (url) => fetch(url, { signal });
    const entry = (url) => ({ url, parse: (r) => r.json() });
    const urls = buildCoreUrls(
      getApiBase(),
      range,
      currentAccount,
      activeTab(),
    );
    if (urls.length === 0) return { summary: null, trends: null };
    const [summary, trends] = await fetchConcurrent(urls.map(entry), fetchImpl);
    return { summary, trends };
  }

  // ─── Staged section loading ───────────────────────────────────────────────
  //
  // Every section below the fold loads the first time it is within one
  // viewport height of visible. Each entry: `elId` is the section element
  // (carries data-section / data-state and the placeholder + error UI),
  // `triggerIds` are the elements observed (defaults to elId), `path(q, range)`
  // is the endpoint and `render(res)` fills the section. A section whose
  // element isn't on the page (e.g. coverage on the public dashboard) is
  // never requested.

  // One viewport height of lookahead above and below.
  const LOOKAHEAD = "100% 0px";

  const SECTION_REGISTRY = {
    features: {
      elId: "features-section",
      path: (q) => `/features?${q}`,
      render: (res) => updateFeatures(res.data?.features ?? []),
    },
    mergedPrs: {
      elId: "merged-prs-section",
      // The Pipeline Quality "commits per PR" stats derive from this feed
      // where both sections share a page (the public dashboard, switch on).
      triggerIds: ["merged-prs-section", "pipeline-quality-section"],
      path: (q, range) =>
        `/merged-prs?${q}&groupBy=${mergedPrsGroupByForRange(range)}`,
      render: (res) => {
        updateMergedPrs(res);
        updatePRCommits(
          res.data
            ? computeFleetWeightedAvgCommits(res.data.repos ?? [])
            : null,
        );
      },
    },
    // Quality tab: Pipeline Quality's commits per PR, from the same feed. Not
    // used where the Merged PRs section is on the page (it feeds both).
    pipelineCommits: {
      elId: "pipeline-quality-section",
      path: (q, range) =>
        `/merged-prs?${q}&groupBy=${mergedPrsGroupByForRange(range)}`,
      render: (res) =>
        updatePRCommits(
          res.data
            ? computeFleetWeightedAvgCommits(res.data.repos ?? [])
            : null,
        ),
    },
    // Quality tab: Pipeline Quality's CI fix attempts and simplify figures,
    // from the existing summary route, requested when the section comes into
    // view. Where the summary already loads on start (Operations layout, the
    // public page) it is not registered.
    qualitySummary: {
      elId: "pipeline-quality-section",
      // No lookahead: requested only once the section is actually in view.
      rootMargin: "0px",
      path: (q) => `/summary?${q}`,
      render: (res) => updateQuality(res.data ?? {}),
    },
    // Quality tab: the trends chart (quality series only), from the existing
    // trends route, requested when the section comes into view.
    qualityTrends: {
      elId: "trends-section",
      rootMargin: "0px",
      path: (q, range) => `/trends?${q}&groupBy=${groupByForRange(range)}`,
      render: (res) => drawChart(res.data?.rows ?? [], true),
    },
    // Quality tab only (authenticated route): the perfect-PR section.
    perfectPr: {
      elId: "perfect-pr-section",
      path: (q) => `/quality/perfect-pr?${q}`,
      render: (res) => updatePerfectPr(res),
    },
    // Quality tab only (authenticated route): blocked work.
    blockedWork: {
      elId: "blocked-work-section",
      path: (q) => buildBlockedWorkPath(q, blockedWorkKind),
      render: (res) => updateBlockedWork(res),
    },
    // Quality tab only (authenticated route): the six stage cards.
    stages: {
      elId: "stages-section",
      path: (q) => `/quality/stages?${q}`,
      render: (res) => updateStages(res),
    },
    // Quality tab only (authenticated route): the reviewers table.
    reviewers: {
      elId: "reviewers-section",
      path: (q) => `/quality/reviewers?${q}`,
      render: (res) => updateReviewers(res.data?.reviewers ?? []),
    },
    // Quality tab only (authenticated route): the adherence section. A 502
    // from the route rejects the load, which shows the section's own error.
    adherence: {
      elId: "adherence-section",
      path: (q) => `/quality/adherence?${q}`,
      render: (res) => updateAdherence(res.data),
    },
    // Quality tab only: back to the plan (authenticated route).
    plan: {
      elId: "plan-section",
      path: (q) => `/quality/plan?${q}`,
      render: (res) => updatePlan(res),
    },
    coverage: {
      elId: "coverage-section",
      path: (q) => `/coverage?${q}`,
      render: (res) => updateCoverage(res),
    },
    readiness: {
      elId: "readiness-section",
      // The level-change window follows the date range, so a range switch
      // refetches with the matching window.
      path: (_q, range, accountId) => {
        const acct = accountParam(accountId);
        const win = `changeWindowDays=${readinessWindowDays(range)}`;
        return acct ? `/readiness?${win}&${acct}` : `/readiness?${win}`;
      },
      render: (res) => updateReadiness(res),
    },
    systemCrons: {
      elId: "system-crons-section",
      path: (q) => `/system-crons?${q}`,
      render: (res) => updateSystemCrons(res),
    },
  };

  // Sections whose data the Operations layout (and the public page) already
  // gets from the start-up summary and trends reads.
  const QUALITY_TAB_ONLY = new Set(["qualitySummary", "qualityTrends"]);

  function sectionEl(key) {
    return document.getElementById(SECTION_REGISTRY[key].elId);
  }

  function setSectionState(key, state) {
    const el = sectionEl(key);
    if (!el) return;
    // A background refresh of a loaded section keeps showing its content; only
    // the first load (or a retry after an error) shows the placeholder.
    if (state === "loading" && el.dataset.state === "loaded") return;
    el.dataset.state = state;
    const error = el.querySelector("[data-section-error]");
    if (error) error.hidden = state !== "error";
    el.setAttribute("aria-busy", state === "loading" ? "true" : "false");
  }

  function buildSectionPath(key, range, accountId) {
    return SECTION_REGISTRY[key].path(
      buildQuery(range, accountId),
      range,
      accountId,
    );
  }

  function fetchSection(key, signal, range) {
    const url = `${getApiBase()}${buildSectionPath(key, range, currentAccount)}`;
    return fetch(url, { signal }).then(parseMetricsResponse);
  }

  const sectionLoader = createSectionLoader({
    fetchSection,
    render: (key, res) => SECTION_REGISTRY[key].render(res),
    onState: setSectionState,
    onError: (key, err) => {
      console.error("%s section failed to load:", key, err);
    },
  });

  function loadSection(key) {
    return sectionLoader.ensureLoaded(key, currentRange);
  }

  function initSections() {
    const keys = Object.keys(SECTION_REGISTRY).filter(
      (key) =>
        sectionEl(key) &&
        (key !== "pipelineCommits" || !sectionEl("mergedPrs")) &&
        (!QUALITY_TAB_ONLY.has(key) || activeTab() === "quality"),
    );
    // Observed element -> the keys it triggers, grouped by lookahead margin.
    const groups = new Map();
    for (const key of keys) {
      const {
        elId,
        triggerIds = [elId],
        rootMargin = LOOKAHEAD,
      } = SECTION_REGISTRY[key];
      if (!groups.has(rootMargin)) groups.set(rootMargin, new Map());
      const byTrigger = groups.get(rootMargin);
      for (const id of triggerIds) {
        const el = document.getElementById(id);
        if (!el) continue;
        if (!byTrigger.has(el)) byTrigger.set(el, []);
        byTrigger.get(el).push(key);
      }
      // Retry is a native <button>: Enter/Space and Tab work without extra
      // key handling.
      const retry = sectionEl(key).querySelector("[data-section-retry]");
      if (retry) {
        retry.addEventListener("click", () =>
          sectionLoader.retry(key, currentRange),
        );
      }
    }
    if (typeof IntersectionObserver === "undefined") {
      for (const key of keys) loadSection(key);
      return;
    }
    for (const [rootMargin, byTrigger] of groups) {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            observer.unobserve(e.target);
            for (const key of byTrigger.get(e.target)) loadSection(key);
          }
        },
        { rootMargin },
      );
      for (const el of byTrigger.keys()) observer.observe(el);
    }
  }

  // ─── Formatters ───────────────────────────────────────────────────────────

  function fmtPct(v) {
    return v !== null && v !== undefined ? `${Math.round(v)}%` : "--%";
  }

  function fmtNum(v, decimals = 1) {
    if (v === null || v === undefined) return "--";
    return Number(v).toFixed(decimals);
  }

  function fmtInt(v) {
    if (v === null || v === undefined) return "--";
    return String(Math.round(Number(v)));
  }

  function fmtHours(v) {
    return v != null ? `${fmtNum(v)}h` : "--";
  }

  // Speed and waiting row text from the summary. Merge-to-deployed shows no
  // value (not zero) when no task has both timestamps.
  function buildSpeedRow(data) {
    const n = Number(data.mergeToDeployedTasks) || 0;
    const hasM2d =
      n > 0 &&
      data.avgMergeToDeployedHours !== null &&
      data.avgMergeToDeployedHours !== undefined;
    return {
      cycleTime: fmtHours(data.avgCycleTimeHours),
      mergeToDeployed: hasM2d ? fmtHours(data.avgMergeToDeployedHours) : "--",
      mergeToDeployedMeta:
        n > 0
          ? `based on ${n} ${n === 1 ? "task" : "tasks"}`
          : "no tasks with both timestamps",
      waiting: fmtInt(data.waitingOnPersonCount),
    };
  }

  // ─── Update KPI Cards ────────────────────────────────────────────────────

  function updateKPIs(data) {
    const $ = (id) => document.getElementById(id);

    // The operator and public headlines carry different tiles; skip absent ones.
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    set("kpi-tasks", fmtInt(data.tasksCompleted));
    set("kpi-shipwright-prs", fmtInt(data.shipwrightPrsMerged));
    // Public tiles
    set("kpi-ci-rate", fmtPct(data.ciFirstPassRate));
    set("kpi-review-rate", fmtPct(data.cleanFirstReviewRate));
    set(
      "kpi-ci-meta",
      `${fmtInt(data.ciFirstPass)} of ${fmtInt(data.ciGatesTotal)} tasks with a CI result`,
    );
    set(
      "kpi-review-meta",
      `${fmtInt(data.cleanFirstReviewClean)} of ${fmtInt(data.cleanFirstReviewTotal)} reviewed merged PRs`,
    );
    // Operations tiles. The 7-day figure is independent of the range.
    set(
      "kpi-merged-7d",
      `${fmtInt(data.shipwrightPrsMerged7d)} in the last 7 days`,
    );
    set("kpi-cron-created", fmtInt(data.cronTasksCreated));
    set("kpi-cron-meta", `${fmtInt(data.cronTasksShipped)} shipped a PR`);
    set(
      "kpi-share",
      data.shipwrightShare === null || data.shipwrightShare === undefined
        ? "--"
        : fmtPct(data.shipwrightShare),
    );
    set(
      "kpi-share-meta",
      `${fmtInt(data.shipwrightPrsMerged)} of ${fmtInt(data.mergedPrsTotal)} merged PRs`,
    );
    const speed = buildSpeedRow(data);
    set("kpi-cycle-time", speed.cycleTime);
    set("kpi-merge-to-deployed", speed.mergeToDeployed);
    set("kpi-merge-to-deployed-meta", speed.mergeToDeployedMeta);
    set("kpi-waiting", speed.waiting);
    $("task-count-badge").textContent = `${fmtInt(data.tasksCompleted)} tasks`;
  }

  // ─── Update Quality Panels ───────────────────────────────────────────────

  function updateQuality(data) {
    const $ = (id) => document.getElementById(id);

    // The section is absent on Operations; only the Quality tab and the
    // public page with its switch on render it.
    if (!$("pipeline-quality-section")) return;

    // CI fix attempts
    $("ci-fix-avg").textContent = fmtNum(data.avgFixAttempts);

    // Simplify
    $("simplify-total").textContent = fmtInt(data.simplifyTotalFixes);
    const cats = [
      ["dry", data.simplifyTotalDry],
      ["dead", data.simplifyTotalDeadCode],
      ["naming", data.simplifyTotalNaming],
      ["complexity", data.simplifyTotalComplexity],
      ["consistency", data.simplifyTotalConsistency],
    ];
    const maxCat = Math.max(...cats.map(([, v]) => Number(v) || 0), 0.01);
    for (const [key, val] of cats) {
      const n = Number(val) || 0;
      $(`val-${key}`).textContent = fmtInt(val);
      $(`bar-${key}`).style.width = `${Math.round((n / maxCat) * 100)}%`;
    }
  }

  // ─── Update PR Commits Panel ──────────────────────────────────────────────

  function updatePRCommits(fleetStats) {
    const $ = (id) => document.getElementById(id);
    if (!$("pr-commits-total")) return; // section not on this page

    if (!fleetStats || fleetStats.avgCommitCount === null) {
      $("pr-commits-total").textContent = "--";
      const phases = [
        "docs-refresh",
        "review-patch",
        "ci-fix",
        "implementation",
      ];
      for (const phase of phases) {
        const val = $(`val-pr-commits-${phase}`);
        if (val) val.textContent = "--";
        const bar = $(`bar-pr-commits-${phase}`);
        if (bar) bar.style.width = "0%";
      }
      return;
    }

    $("pr-commits-total").textContent = fmtNum(fleetStats.avgCommitCount);
    const breakdown = fleetStats.commitBreakdown || {};
    const phaseMap = [
      ["docs-refresh", "docsRefresh"],
      ["review-patch", "reviewPatch"],
      ["ci-fix", "ciFix"],
      ["implementation", "implementation"],
    ];

    const breakdownValues = [
      breakdown.docsRefresh || 0,
      breakdown.reviewPatch || 0,
      breakdown.ciFix || 0,
      breakdown.implementation || 0,
    ];
    const maxBreakdown = Math.max(...breakdownValues, 0.01);

    for (const [idKey, breakdownKey] of phaseMap) {
      const val = breakdown[breakdownKey] || 0;
      $(`val-pr-commits-${idKey}`).textContent = fmtNum(val);
      $(`bar-pr-commits-${idKey}`).style.width =
        `${Math.round((val / maxBreakdown) * 100)}%`;
    }
  }

  // ─── Update Efficiency ───────────────────────────────────────────────────

  function updateEfficiency(data) {
    const $ = (id) => document.getElementById(id);
    $("eff-avg-hours").textContent = fmtHours(data.avgCycleTimeHours);
    $("eff-est-hours").textContent =
      data.avgEstimatedHours !== null
        ? `${fmtNum(data.avgEstimatedHours)}h`
        : "--";
  }

  // ─── Table paging ────────────────────────────────────────────────────────
  // Long tables show PAGE_SIZE rows, then reveal PAGE_SIZE more per "Show more"
  // activation with a "shown of total" count. Client-side over rows already
  // in the response; row order is whatever the caller supplies.

  const PAGE_SIZE = 25;

  function pageTableRows(tbody, items, buildRow) {
    const table = tbody.closest("table");
    let pager = table?.nextElementSibling;
    if (pager && !pager.classList.contains("table-pager")) pager = null;
    if (!pager && table && items.length > PAGE_SIZE) {
      pager = document.createElement("div");
      pager.className = "table-pager";
      const count = document.createElement("span");
      count.className = "table-pager-count";
      count.setAttribute("aria-live", "polite");
      count.tabIndex = -1;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "table-pager-more";
      btn.textContent = "Show more";
      pager.append(count, btn);
      table.insertAdjacentElement("afterend", pager);
    }
    if (pager) pager.hidden = items.length <= PAGE_SIZE;
    let shown = 0;
    const renderUpTo = (limit) => {
      const end = Math.min(limit, items.length);
      for (; shown < end; shown++) tbody.appendChild(buildRow(items[shown]));
      if (!pager || items.length <= PAGE_SIZE) return;
      pager.querySelector(".table-pager-count").textContent =
        `${shown} of ${items.length}`;
      pager.querySelector(".table-pager-more").hidden = shown >= items.length;
    };
    if (pager) {
      // Replace the button so a re-render never stacks listeners.
      const old = pager.querySelector(".table-pager-more");
      const btn = old.cloneNode(true);
      old.replaceWith(btn);
      btn.addEventListener("click", () => {
        renderUpTo(shown + PAGE_SIZE);
        // The button hides after the last page; keep keyboard focus on the count.
        if (btn.hidden) pager.querySelector(".table-pager-count").focus();
      });
    }
    renderUpTo(PAGE_SIZE);
  }

  // ─── Update Feature Breakdown ────────────────────────────────────────────

  const NOT_AVAILABLE = "not available";

  // Text for one stage number. A missing number (null value, or no source at
  // all) reads "not available"; a ratio shows numerator/denominator and an
  // average or hours figure shows its unit. Never throws, so one bad number
  // leaves the rest of the card intact.
  function fmtStageNumber(n) {
    if (!n || n.value == null) return NOT_AVAILABLE;
    switch (n.unit) {
      case "share": {
        const pct = `${Math.round(Number(n.value) * 100)}%`;
        return n.numerator != null && n.denominator != null
          ? `${fmtInt(n.numerator)}/${fmtInt(n.denominator)} (${pct})`
          : pct;
      }
      case "hours":
        return fmtHours(n.value);
      case "average":
        return fmtNum(n.value);
      default:
        return fmtInt(n.value);
    }
  }

  function stageNumberAt(stages, key) {
    let cur = stages;
    for (const part of key.split(".")) {
      if (cur == null) return undefined;
      // nosemgrep: javascript.lang.security.audit.prototype-pollution.prototype-pollution-loop.prototype-pollution-loop -- read-only walk: nothing is assigned through cur, and the keys come from data-stage-value attributes the dashboard renders from constants
      cur = cur[part];
    }
    return cur;
  }

  function updateStages(res) {
    if (!res || res.error || !res.stages) {
      throw new Error(String(res?.error ?? "no data"));
    }
    for (const el of document.querySelectorAll("[data-stage-value]")) {
      const n = stageNumberAt(res.stages, el.dataset.stageValue);
      el.textContent = fmtStageNumber(n);
      if (n?.note) el.title = n.note;
      else el.removeAttribute("title");
    }
  }

  // One array of cell texts per reviewer row. A null findingsPerPass or ratio
  // (a reviewer that returned nothing) and ranWhenConfigured read "not
  // available"; share upheld is shown as survived/returned.
  function buildReviewerRows(reviewers) {
    return (reviewers ?? []).map((r) => [
      r.reviewerType,
      r.findingsPerPass == null ? NOT_AVAILABLE : fmtNum(r.findingsPerPass),
      r.shareUpheld?.ratio == null
        ? NOT_AVAILABLE
        : `${fmtInt(r.shareUpheld.survived)}/${fmtInt(r.shareUpheld.returned)}`,
      fmtInt(r.caughtAlone),
      fmtInt(r.alsoRaised),
      r.ranWhenConfigured?.available
        ? fmtInt(r.ranWhenConfigured.value)
        : NOT_AVAILABLE,
    ]);
  }

  const ADHERENCE_COMMANDS = ["dev-task", "review", "patch"];

  // One model per command, always in the fixed order. The rate is
  // adherentRuns/runs; a command with no runs reads "not available". Rows are
  // step, title, proof, followed, skipped (with its reason split), unmeasured. No reasons text (not
  // recorded) and no run-list link (no run list exists to link to).
  // Skipped count with its split: "3 (2 with reason, 1 no reason: 1 gave none,
  // 0 nothing recorded)". An older admin service sends no split, so the bare
  // count shows; one without the no-reason split stops at "no reason".
  function fmtSkipped(s) {
    const n = fmtInt(s.skipped);
    if (
      s.skippedWithReason == null ||
      s.skippedNoReason == null ||
      !s.skipped
    ) {
      return n;
    }
    const noReasonSplit =
      s.skippedNoReason &&
      s.skippedNoReasonGiven != null &&
      s.skippedNotRecorded != null
        ? `: ${fmtInt(s.skippedNoReasonGiven)} gave none, ${fmtInt(s.skippedNotRecorded)} nothing recorded`
        : "";
    return `${n} (${fmtInt(s.skippedWithReason)} with reason, ${fmtInt(s.skippedNoReason)} no reason${noReasonSplit})`;
  }

  function buildAdherenceModel(data) {
    return ADHERENCE_COMMANDS.map((command) => {
      const c = (data?.commands ?? []).find((x) => x.command === command);
      const runs = c?.runs ?? 0;
      return {
        command,
        rate:
          runs === 0
            ? NOT_AVAILABLE
            : fmtPlanRate({ pass: c.adherentRuns ?? 0, known: runs }),
        truncated: c?.truncated === true,
        notJudged: c?.notJudgedRuns ?? 0,
        rows:
          runs === 0
            ? []
            : (c.steps ?? []).map((s) => [
                String(s.stepNumber),
                s.title,
                s.proofKind,
                fmtInt(s.followed),
                fmtSkipped(s),
                fmtInt(s.unmeasured),
              ]),
      };
    });
  }

  function updateAdherence(data) {
    for (const m of buildAdherenceModel(data)) {
      const rate = document.getElementById(`adherence-${m.command}-rate`);
      const tbody = document.getElementById(`adherence-${m.command}-tbody`);
      const empty = document.getElementById(`adherence-${m.command}-empty`);
      const table = document.getElementById(`adherence-${m.command}-table`);
      const note = document.getElementById(`adherence-${m.command}-truncated`);
      if (!tbody) continue;
      if (rate) rate.textContent = m.rate;
      if (note) note.style.display = m.truncated ? "" : "none";
      const notJudged = document.getElementById(
        `adherence-${m.command}-notjudged`,
      );
      if (notJudged) {
        notJudged.textContent =
          m.notJudged > 0
            ? `${fmtInt(m.notJudged)} ${m.notJudged === 1 ? "run" : "runs"} not judged: run did not finish, or the reviewer list at the time is not known`
            : "";
        notJudged.style.display = m.notJudged > 0 ? "" : "none";
      }
      if (table) table.style.display = m.rows.length === 0 ? "none" : "";
      if (empty) empty.style.display = m.rows.length === 0 ? "" : "none";
      tbody.innerHTML = "";
      for (const cells of m.rows) {
        const tr = document.createElement("tr");
        for (const text of cells) {
          const td = document.createElement("td");
          td.textContent = text;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
    }
  }

  function updateReviewers(reviewers) {
    const tbody = document.getElementById("reviewers-tbody");
    const emptyMsg = document.getElementById("reviewers-empty");
    const content = document.getElementById("reviewers-content");
    if (!tbody) return;
    tbody.innerHTML = "";
    const rows = buildReviewerRows(reviewers);
    if (content) content.style.display = rows.length === 0 ? "none" : "";
    if (emptyMsg) emptyMsg.style.display = rows.length === 0 ? "" : "none";
    for (const cells of rows) {
      const tr = document.createElement("tr");
      cells.forEach((text, i) => {
        const td = document.createElement("td");
        td.textContent = text;
        if (i === 0) td.className = "features-prefix";
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
  }

  function updateFeatures(features) {
    const tbody = document.getElementById("features-tbody");
    const emptyMsg = document.getElementById("features-empty");
    const table = document.querySelector(".features-table");
    if (!tbody) return;

    tbody.innerHTML = "";

    if (!features || features.length === 0) {
      if (table) table.style.display = "none";
      if (emptyMsg) emptyMsg.style.display = "";
      return;
    }

    if (table) table.style.display = "";
    if (emptyMsg) emptyMsg.style.display = "none";

    pageTableRows(tbody, features, (f) => {
      const tr = document.createElement("tr");
      const cells = [
        { text: f.prefix, cls: "features-prefix" },
        { text: fmtInt(f.tasksCompleted) },
        {
          text:
            f.avgActualH !== null && f.avgActualH !== undefined
              ? `${fmtNum(f.avgActualH)}h`
              : "--",
        },
        {
          text:
            f.ciFirstPassRate !== null && f.ciFirstPassRate !== undefined
              ? fmtPct(f.ciFirstPassRate)
              : "--",
        },
        {
          text:
            f.cleanFirstReviewRate !== null &&
            f.cleanFirstReviewRate !== undefined
              ? `${fmtPct(f.cleanFirstReviewRate)} (${fmtInt(f.cleanFirstReviewClean)} of ${fmtInt(f.cleanFirstReviewTotal)})`
              : "--",
        },
      ];
      for (const { text, cls } of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        if (cls) td.className = cls;
        tr.appendChild(td);
      }
      return tr;
    });
  }

  // ─── Update Merged PRs by Repo ───────────────────────────────────────────

  function destroyMergedPrsCharts() {
    if (mergedPrsBarChart) {
      mergedPrsBarChart.destroy();
      mergedPrsBarChart = window.mergedPrsBarChart = null;
    }
    if (mergedPrsTrendChart) {
      mergedPrsTrendChart.destroy();
      mergedPrsTrendChart = window.mergedPrsTrendChart = null;
    }
  }

  function populateMergedPrsRepoSelect(repos) {
    const picker = document.getElementById("merged-prs-repo-picker");
    const select = document.getElementById("merged-prs-repo-select");
    if (!picker || !select) return;

    if (!repos || repos.length <= 1) {
      picker.style.display = "none";
      select.innerHTML = "";
      return;
    }

    const previousValue = select.value;
    select.innerHTML = "";
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "All repos";
    select.appendChild(allOption);
    for (const r of repos) {
      const opt = document.createElement("option");
      opt.value = r.repo;
      opt.textContent = r.repo;
      select.appendChild(opt);
    }
    select.value = repos.some((r) => r.repo === previousValue)
      ? previousValue
      : "";
    picker.style.display = "";
  }

  function updateMergedPrs(res) {
    const contentEl = document.getElementById("merged-prs-content");
    const emptyEl = document.getElementById("merged-prs-empty");
    if (!contentEl) return;

    const data = res && !res.error ? res.data : null;
    const repos = data?.repos ?? [];
    const trend = data?.trend ?? [];
    lastMergedPrsTrend = trend;

    if (!data || repos.length === 0) {
      contentEl.style.display = "none";
      if (emptyEl) emptyEl.style.display = "";
      destroyMergedPrsCharts();
      return;
    }

    contentEl.style.display = "";
    if (emptyEl) emptyEl.style.display = "none";

    populateMergedPrsRepoSelect(repos);
    drawMergedPrsBarChart(repos);
    const select = document.getElementById("merged-prs-repo-select");
    drawMergedPrsTrendChart(trend, select ? select.value : "");
  }

  function initMergedPrsRepoSelect() {
    const select = document.getElementById("merged-prs-repo-select");
    if (!select) return;
    select.addEventListener("change", () => {
      drawMergedPrsTrendChart(lastMergedPrsTrend, select.value);
    });
  }

  // ─── Chart.js Trends Chart ───────────────────────────────────────────────

  function makeDataset(label, data, color) {
    return {
      label,
      data,
      borderColor: color,
      backgroundColor: `${color}14`,
      pointBackgroundColor: color,
      borderWidth: 2,
      pointRadius: 3,
      tension: 0.3,
    };
  }

  // Bar-shaped dataset (solid fill, no border/point styling) — distinct from
  // makeDataset's line shape, reused by the Merged PRs stacked bar chart.
  function makeBarDataset(label, data, color) {
    return {
      label,
      data,
      backgroundColor: color,
    };
  }

  function drawMergedPrsBarChart(repos) {
    const canvas = document.getElementById("merged-prs-bar-chart");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");

    if (mergedPrsBarChart) {
      mergedPrsBarChart.destroy();
      mergedPrsBarChart = window.mergedPrsBarChart = null;
    }

    const labels = repos.map((r) => r.repo);
    const totals = repos.map((r) => r.total);
    const datasets = ORIGIN_KEYS.map((origin) =>
      makeBarDataset(
        originLabel(origin),
        repos.map((r) => r.byOrigin?.[origin] ?? 0),
        ORIGIN_COLORS[origin],
      ),
    );

    try {
      mergedPrsBarChart = window.mergedPrsBarChart = new Chart(ctx, {
        type: "bar",
        data: { labels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              labels: {
                color: themeColor("--text"),
                font: { family: "'JetBrains Mono', monospace", size: 11 },
                boxWidth: 12,
              },
            },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  const count = ctx.raw ?? 0;
                  const total = totals[ctx.dataIndex] || 0;
                  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                  return `${ctx.dataset.label}: ${count} (${pct}% of repo total)`;
                },
              },
            },
          },
          scales: {
            x: {
              stacked: true,
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
                maxRotation: 45,
              },
              grid: { color: themeColor("--surface-raised") },
            },
            y: {
              stacked: true,
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
              },
              grid: { color: themeColor("--surface-raised") },
            },
          },
        },
      });
    } catch (_err) {
      showError("Failed to render merged PRs chart");
    }
  }

  function drawMergedPrsTrendChart(trendRows, repoFilter) {
    const canvas = document.getElementById("merged-prs-trend-chart");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");

    if (mergedPrsTrendChart) {
      mergedPrsTrendChart.destroy();
      mergedPrsTrendChart = window.mergedPrsTrendChart = null;
    }

    const rows = repoFilter
      ? (trendRows || []).filter((r) => r.repo === repoFilter)
      : trendRows || [];
    const periods = [...new Set(rows.map((r) => r.period))].sort();

    if (periods.length === 0) {
      ctx.font = "14px var(--mono)";
      ctx.fillStyle = themeColor("--text-dim");
      ctx.textAlign = "center";
      ctx.fillText(
        "No data for this period",
        canvas.width / 2,
        canvas.height / 2,
      );
      return;
    }

    const datasets = ORIGIN_KEYS.map((origin) => {
      const values = periods.map((period) =>
        rows
          .filter((r) => r.period === period)
          .reduce((sum, r) => sum + (r.byOrigin?.[origin] ?? 0), 0),
      );
      return makeDataset(originLabel(origin), values, ORIGIN_COLORS[origin]);
    });

    try {
      mergedPrsTrendChart = window.mergedPrsTrendChart = new Chart(ctx, {
        type: "line",
        data: { labels: periods, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              labels: {
                color: themeColor("--text"),
                font: { family: "'JetBrains Mono', monospace", size: 11 },
                boxWidth: 12,
              },
            },
          },
          scales: {
            x: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
                maxRotation: 45,
              },
              grid: { color: themeColor("--surface-raised") },
            },
            y: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
              },
              grid: { color: themeColor("--surface-raised") },
            },
          },
        },
      });
    } catch (_err) {
      showError("Failed to render merged PRs trend chart");
    }
  }

  // ─── Coverage by Repo (CVT-3.2) ──────────────────────────────────────────

  const COVERAGE_COLORS = [
    "#4f46e5",
    "#00ccaa",
    "#cc8844",
    "#cc44aa",
    "#4488ff",
    "#888888",
  ];

  // Signed percentage-point change; null (single snapshot) renders an em dash.
  function fmtCoverageDelta(delta) {
    if (delta === null || delta === undefined) return { text: "—", cls: "" };
    const n = Number(delta);
    const fixed = n.toFixed(1);
    if (Number(fixed) === 0) return { text: "0.0 pp", cls: "" };
    return n > 0
      ? { text: `+${fixed} pp`, cls: "good" }
      : { text: `${fixed} pp`, cls: "critical" };
  }

  // One dataset per repo (or only the picked repo), one point per snapshot.
  // Labels are the sorted distinct snapshot timestamps; a repo without a
  // snapshot at a label gets null there (spanGaps joins its line).
  function buildCoverageTrend(trendRows, repoFilter) {
    const rows = repoFilter
      ? (trendRows || []).filter((r) => r.repo === repoFilter)
      : trendRows || [];
    const times = [...new Set(rows.map((r) => r.measuredAt))].sort();
    const repos = [...new Set(rows.map((r) => r.repo))].sort();
    const datasets = repos.map((repo, i) => {
      const byTime = new Map(
        rows
          .filter((r) => r.repo === repo)
          .map((r) => [r.measuredAt, r.linesPct]),
      );
      return {
        ...makeDataset(
          repo,
          times.map((t) => (byTime.has(t) ? byTime.get(t) : null)),
          COVERAGE_COLORS[i % COVERAGE_COLORS.length],
        ),
        spanGaps: true,
      };
    });
    return {
      labels: times.map((t) => t.slice(0, 16).replace("T", " ")),
      datasets,
    };
  }

  function destroyCoverageChart() {
    if (coverageTrendChart) {
      coverageTrendChart.destroy();
      coverageTrendChart = window.coverageTrendChart = null;
    }
  }

  function populateCoverageRepoSelect(repos) {
    const picker = document.getElementById("coverage-repo-picker");
    const select = document.getElementById("coverage-repo-select");
    if (!picker || !select) return;
    if (!repos || repos.length <= 1) {
      picker.style.display = "none";
      select.innerHTML = "";
      return;
    }
    const previousValue = select.value;
    select.innerHTML = "";
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "All repos";
    select.appendChild(allOption);
    for (const r of repos) {
      const opt = document.createElement("option");
      opt.value = r.repo;
      opt.textContent = r.repo;
      select.appendChild(opt);
    }
    select.value = repos.some((r) => r.repo === previousValue)
      ? previousValue
      : "";
    picker.style.display = "";
  }

  function renderCoverageTable(repos) {
    const tbody = document.getElementById("coverage-tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    pageTableRows(tbody, repos, (r) => {
      const tr = document.createElement("tr");
      tr.dataset.repo = r.repo;
      if (r.stale) tr.classList.add("coverage-row-stale");
      const cells = [r.repo, `${fmtNum(r.linesPct)}%`];
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      const delta = fmtCoverageDelta(r.deltaVsPrevious);
      const deltaTd = document.createElement("td");
      deltaTd.textContent = delta.text;
      if (delta.cls) deltaTd.classList.add(`stat-value`, delta.cls);
      tr.appendChild(deltaTd);
      const dateTd = document.createElement("td");
      dateTd.textContent = String(r.measuredAt).slice(0, 10);
      if (r.stale) {
        const badge = document.createElement("span");
        badge.className = "coverage-stale-badge";
        badge.textContent = "stale";
        badge.title = "Last measured more than 14 days ago";
        dateTd.appendChild(badge);
      }
      tr.appendChild(dateTd);
      return tr;
    });
  }

  function drawCoverageTrendChart(trendRows, repoFilter) {
    const canvas = document.getElementById("coverage-trend-chart");
    if (!canvas) return;
    destroyCoverageChart();
    const { labels, datasets } = buildCoverageTrend(trendRows, repoFilter);
    // The repo table is range-independent but the trend is not: a range with
    // no snapshots (e.g. "today" before any CI run) would otherwise leave a
    // blank canvas, so swap it for an explicit message.
    const hasTrend = datasets.length > 0;
    const trendEmptyEl = document.getElementById("coverage-trend-empty");
    if (canvas.parentElement) {
      canvas.parentElement.style.display = hasTrend ? "" : "none";
    }
    if (trendEmptyEl) trendEmptyEl.style.display = hasTrend ? "none" : "";
    if (!hasTrend) return;
    const tickStyle = {
      color: themeColor("--text-dim"),
      font: { family: "'JetBrains Mono', monospace", size: 10 },
    };
    try {
      coverageTrendChart = window.coverageTrendChart = new Chart(
        canvas.getContext("2d"),
        {
          type: "line",
          data: { labels, datasets },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: {
                labels: {
                  color: themeColor("--text"),
                  font: { family: "'JetBrains Mono', monospace", size: 11 },
                  boxWidth: 12,
                },
              },
            },
            scales: {
              x: {
                ticks: { ...tickStyle, maxRotation: 45 },
                grid: { color: themeColor("--surface-raised") },
              },
              y: {
                ticks: tickStyle,
                grid: { color: themeColor("--surface-raised") },
              },
            },
          },
        },
      );
    } catch (_err) {
      showError("Failed to render coverage trend chart");
    }
  }

  function updateCoverage(res) {
    const contentEl = document.getElementById("coverage-content");
    const emptyEl = document.getElementById("coverage-empty");
    if (!contentEl) return;

    const data = res && !res.error ? res.data : null;
    const repos = data?.repos ?? [];
    lastCoverageTrend = data?.trend ?? [];

    if (!data || repos.length === 0) {
      contentEl.style.display = "none";
      if (emptyEl) emptyEl.style.display = "";
      destroyCoverageChart();
      return;
    }

    contentEl.style.display = "";
    if (emptyEl) emptyEl.style.display = "none";
    renderCoverageTable(repos);
    populateCoverageRepoSelect(repos);
    const select = document.getElementById("coverage-repo-select");
    drawCoverageTrendChart(lastCoverageTrend, select ? select.value : "");
  }

  function initCoverageRepoSelect() {
    const select = document.getElementById("coverage-repo-select");
    if (!select) return;
    select.addEventListener("change", () => {
      drawCoverageTrendChart(lastCoverageTrend, select.value);
    });
  }

  // ─── Readiness by Repo (RDY-5.1, RDY-15.3) ───────────────────────────────

  const READINESS_DOCS_URL = "https://shipwrightharness.com/docs/system-crons/";
  const READINESS_MAX_LEVEL = 5;

  // The level-change window follows the page's date range (1, 7, 30 or 90
  // days); a custom range falls back to the API default of 30.
  function readinessWindowDays(range) {
    if (range === "today") return 1;
    if (range === "7d") return 7;
    if (range === "30d") return 30;
    if (range === "90d") return 90;
    return 30;
  }

  function readinessDocsHref(cron, level) {
    const n = Math.min(Math.max(level, 1), READINESS_MAX_LEVEL);
    return `${READINESS_DOCS_URL}#${cron}-level-${n}`;
  }

  function readinessAdminHref(adminBase, path) {
    return `${String(adminBase ?? "").replace(/\/+$/, "")}${path}`;
  }

  // Exactly one status per owning cron, derived from the summary's inputs:
  // { status, label, href } where href is null for text-only statuses.
  function deriveCronStatus(c, opts = {}) {
    const base = opts.adminBase || "";
    const sessionHref = c.session
      ? readinessAdminHref(
          base,
          `/admin/sessions/${encodeURIComponent(c.session)}`,
        )
      : null;
    if (c.cronOff) {
      if (!opts.isAdmin) {
        return {
          status: "cron-off",
          label: `${c.cron} is not enabled for this repo; ask an admin`,
          href: null,
        };
      }
      return {
        status: "cron-off",
        label:
          c.cronOff === "out_of_scope"
            ? `Add this repo to ${c.cron}`
            : `Enable ${c.cron}`,
        href: base
          ? readinessAdminHref(
              base,
              `/admin/settings/system-crons?cron=${encodeURIComponent(c.cron)}`,
            )
          : null,
      };
    }
    if (!c.failingAtNextLevel) {
      return {
        status: "passing",
        label: "Passing",
        href: readinessDocsHref(c.cron, c.level + 1),
      };
    }
    if ((c.waitingTasks ?? 0) > 0) {
      return { status: "waiting", label: "Waiting on you", href: sessionHref };
    }
    if ((c.openTasks ?? 0) > 0) {
      return { status: "in-progress", label: "In progress", href: sessionHref };
    }
    return {
      status: "not-started",
      label: "Not started",
      href: readinessDocsHref(c.cron, c.level + 1),
    };
  }

  function fmtLevelChange(change) {
    if (change === null || change === undefined) return null;
    if (change > 0) return { dir: "up", text: `+${change}` };
    if (change < 0) return { dir: "down", text: String(change) };
    return { dir: "flat", text: "0" };
  }

  // One row per listed repo, highest level first. A fresh repo with no owning
  // cron enabled for it is not listed; a stale repo (no cron data) is.
  function buildReadinessRows(repos, opts = {}) {
    return (repos || [])
      .filter((r) => r.stale === true || r.anyOwnerRunning === true)
      .map((r) => ({
        repo: r.repo,
        level: r.level,
        barPct: Math.round((r.level / READINESS_MAX_LEVEL) * 100),
        stale: r.stale === true,
        rescorePending: r.rescorePending === true,
        catalogueVersion: r.catalogueVersion ?? null,
        arrow: fmtLevelChange(r.levelChange),
        failingChecks: r.failingChecks || [],
        crons: (r.crons || []).map((c) => ({
          cron: c.cron,
          level: c.level,
          status: deriveCronStatus(c, opts),
        })),
      }))
      .sort((a, b) => b.level - a.level || a.repo.localeCompare(b.repo));
  }

  // The checks blocking a repo's next level (level + 1), or every failing
  // check when `showAll` is set (RDY-15.4).
  function filterReadinessBlockers(failingChecks, repoLevel, showAll) {
    const checks = failingChecks || [];
    if (showAll) return checks.slice();
    return checks.filter((c) => c.level === repoLevel + 1);
  }

  // Popover content for a cron-by-level cell from the catalogue (RDY-15.4).
  // A Level 0 cell describes Level 1, the level it is working towards. Null
  // when the catalogue or the matching description is unavailable. The docs
  // link uses the catalogue anchor when it has the `<cron>-level-<n>` format.
  function buildLevelPopoverContent(catalogue, cron, level) {
    const owner = (catalogue?.owners ?? []).find((o) => o.id === cron);
    const n = Math.min(Math.max(level, 1), READINESS_MAX_LEVEL);
    const entry = (owner?.levels ?? []).find((l) => l.level === n);
    if (!entry || !entry.description) return null;
    const anchor =
      entry.docsAnchor === `${cron}-level-${n}`
        ? `${READINESS_DOCS_URL}#${entry.docsAnchor}`
        : readinessDocsHref(cron, n);
    return {
      cron,
      level: n,
      description: entry.description,
      href: anchor,
    };
  }

  // One shared popover for the section: a button trigger opens it, Escape or
  // an outside click closes it and returns focus to the trigger.
  let readinessPopover = null;
  let readinessPopoverTrigger = null;

  function closeReadinessPopover(restoreFocus) {
    if (!readinessPopover || readinessPopover.hidden) return;
    readinessPopover.hidden = true;
    const trigger = readinessPopoverTrigger;
    readinessPopoverTrigger = null;
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger.focus();
    }
  }

  function ensureReadinessPopover() {
    if (readinessPopover) return readinessPopover;
    const pop = document.createElement("div");
    pop.id = "readiness-popover";
    pop.className = "readiness-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Level description");
    pop.hidden = true;
    document.body.appendChild(pop);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeReadinessPopover(true);
    });
    document.addEventListener("click", (e) => {
      if (!readinessPopover || readinessPopover.hidden) return;
      if (readinessPopover.contains(e.target)) return;
      if (readinessPopoverTrigger?.contains(e.target)) return;
      closeReadinessPopover(false);
    });
    readinessPopover = pop;
    return pop;
  }

  function openReadinessPopover(trigger, content) {
    const pop = ensureReadinessPopover();
    closeReadinessPopover(false);
    pop.innerHTML = "";
    const title = document.createElement("p");
    title.className = "readiness-popover-title";
    title.textContent = `${content.cron} · Level ${content.level}`;
    const text = document.createElement("p");
    text.className = "readiness-popover-text";
    text.textContent = content.description;
    const link = document.createElement("a");
    link.className = "readiness-popover-link";
    link.href = content.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Learn more";
    pop.append(title, text, link);
    const rect = trigger.getBoundingClientRect();
    pop.style.top = `${rect.bottom + window.scrollY + 4}px`;
    pop.style.left = `${Math.max(8, rect.left + window.scrollX)}px`;
    pop.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    readinessPopoverTrigger = trigger;
  }

  let readinessCatalogue = null;
  let readinessCataloguePromise = null;

  // Loaded once per page; a failure leaves the cells without popovers and is
  // retried on the next section load.
  function loadReadinessCatalogue() {
    if (readinessCatalogue) return Promise.resolve(readinessCatalogue);
    if (!readinessCataloguePromise) {
      readinessCataloguePromise = fetch(`${getApiBase()}/readiness/catalogue`)
        .then(parseMetricsResponse)
        .then((res) => {
          readinessCatalogue = res?.data ?? null;
          return readinessCatalogue;
        })
        .catch((err) => {
          console.error("readiness catalogue failed to load:", err);
          return null;
        })
        .finally(() => {
          readinessCataloguePromise = null;
        });
    }
    return readinessCataloguePromise;
  }

  // Turns each cron-by-level cell into a popover trigger; idempotent.
  function attachLevelPopovers(root, catalogue) {
    if (!root || !catalogue) return;
    for (const cell of root.querySelectorAll(".readiness-cron-level")) {
      if (cell.querySelector("button")) continue;
      const cron = cell.dataset.cron;
      const level = Number(cell.dataset.level);
      const content = buildLevelPopoverContent(catalogue, cron, level);
      if (!content) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "readiness-level-trigger";
      btn.setAttribute("aria-haspopup", "dialog");
      btn.setAttribute("aria-expanded", "false");
      btn.setAttribute("aria-label", `${cron} Level ${level}: what this means`);
      btn.textContent = cell.textContent;
      btn.addEventListener("click", () => {
        if (readinessPopoverTrigger === btn) closeReadinessPopover(true);
        else openReadinessPopover(btn, content);
      });
      cell.textContent = "";
      cell.appendChild(btn);
    }
  }

  // Collapsed-by-default table of failing checks for one repo (RDY-15.4).
  function renderReadinessDetailTable(row) {
    const details = document.createElement("details");
    details.className = "readiness-detail";
    const summary = document.createElement("summary");
    summary.textContent = "Details";
    details.appendChild(summary);
    const body = document.createElement("div");
    details.appendChild(body);

    let showAll = false;
    function paint() {
      body.innerHTML = "";
      if (row.failingChecks.length === 0) {
        const ok = document.createElement("p");
        ok.className = "readiness-detail-empty";
        ok.textContent = "All checks passing";
        body.appendChild(ok);
        return;
      }
      const checks = filterReadinessBlockers(
        row.failingChecks,
        row.level,
        showAll,
      );
      const table = document.createElement("table");
      table.className = "readiness-detail-table";
      const head = document.createElement("tr");
      for (const text of ["What's holding this repo back", "Reason"]) {
        const th = document.createElement("th");
        th.scope = "col";
        th.textContent = text;
        head.appendChild(th);
      }
      const thead = document.createElement("thead");
      thead.appendChild(head);
      const tbody = document.createElement("tbody");
      for (const c of checks) {
        const tr = document.createElement("tr");
        tr.dataset.check = c.id;
        const title = document.createElement("td");
        title.textContent = c.title;
        const reason = document.createElement("td");
        reason.className = "readiness-detail-reason";
        reason.textContent = c.reason || "No reason recorded";
        tr.append(title, reason);
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      if (checks.length === 0) {
        const none = document.createElement("p");
        none.className = "readiness-detail-empty";
        none.textContent = "No checks are blocking the next level.";
        body.appendChild(none);
      } else {
        body.appendChild(table);
      }
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "readiness-show-all";
      toggle.setAttribute("aria-pressed", String(showAll));
      toggle.textContent = showAll ? "Show next level only" : "Show all";
      toggle.addEventListener("click", () => {
        showAll = !showAll;
        paint();
        body.querySelector(".readiness-show-all")?.focus();
      });
      body.appendChild(toggle);
    }
    paint();
    return details;
  }

  function statusNode(status) {
    const node = document.createElement(status.href ? "a" : "span");
    node.className = `readiness-status readiness-status--${status.status}`;
    node.dataset.status = status.status;
    node.textContent = status.label;
    if (status.href) node.href = status.href;
    return node;
  }

  function renderReadinessRow(row, windowDays) {
    const item = document.createElement("div");
    item.className = "readiness-repo";
    item.dataset.repo = row.repo;
    if (row.stale) item.classList.add("readiness-repo--stale");

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "readiness-repo-toggle";
    toggle.setAttribute("aria-expanded", "false");
    const name = document.createElement("span");
    name.className = "readiness-repo-name";
    name.textContent = row.repo;
    const bar = document.createElement("span");
    bar.className = "readiness-bar";
    bar.setAttribute("role", "meter");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(READINESS_MAX_LEVEL));
    bar.setAttribute("aria-valuenow", String(row.level));
    bar.setAttribute(
      "aria-label",
      `Level ${row.level} of ${READINESS_MAX_LEVEL}`,
    );
    const fill = document.createElement("span");
    fill.className = "readiness-bar-fill";
    fill.style.width = `${row.barPct}%`;
    bar.appendChild(fill);
    const level = document.createElement("span");
    level.className = "readiness-level";
    level.textContent = `L${row.level}`;
    toggle.append(name, bar, level);
    if (row.arrow) {
      const arrow = document.createElement("span");
      arrow.className = `readiness-arrow readiness-arrow--${row.arrow.dir}`;
      arrow.dataset.dir = row.arrow.dir;
      const glyph = { up: "▲", down: "▼", flat: "▬" }[row.arrow.dir];
      arrow.textContent = `${glyph} ${row.arrow.text}`;
      arrow.title = `Level change over the last ${windowDays} ${windowDays === 1 ? "day" : "days"}`;
      toggle.appendChild(arrow);
    }
    if (row.rescorePending) {
      const badge = document.createElement("span");
      badge.className = "coverage-stale-badge readiness-rescore-badge";
      badge.textContent = "rescore pending";
      badge.title = `Last scored under catalogue v${row.catalogueVersion ?? "?"}; not counted until it is re-scored`;
      toggle.appendChild(badge);
    } else if (row.stale) {
      const badge = document.createElement("span");
      badge.className = "coverage-stale-badge";
      badge.textContent = "stale";
      badge.title = "Last scored more than 7 days ago";
      toggle.appendChild(badge);
    }
    item.appendChild(toggle);

    const detail = document.createElement("div");
    detail.className = "readiness-crons";
    detail.hidden = true;
    if (row.crons.length === 0) {
      const none = document.createElement("p");
      none.className = "readiness-crons-empty";
      none.textContent =
        "Not scored recently, so no per-cron status is available.";
      detail.appendChild(none);
    }
    for (const c of row.crons) {
      const line = document.createElement("div");
      line.className = "readiness-cron-row";
      line.dataset.cron = c.cron;
      const cronName = document.createElement("span");
      cronName.className = "readiness-cron-name";
      cronName.textContent = c.cron;
      const cronLevel = document.createElement("span");
      cronLevel.className = "readiness-cron-level";
      cronLevel.dataset.cron = c.cron;
      cronLevel.dataset.level = String(c.level);
      cronLevel.textContent = `L${c.level}`;
      line.append(cronName, cronLevel, statusNode(c.status));
      detail.appendChild(line);
    }
    detail.appendChild(renderReadinessDetailTable(row));
    item.appendChild(detail);

    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", open ? "false" : "true");
      detail.hidden = open;
    });
    return item;
  }

  // Weekly trend chips: weeks holding an older-catalogue snapshot are labeled
  // with their catalogue version(s) so a catalogue bump reads as a change, not
  // a regression.
  function buildReadinessTrendChips(trend) {
    return (trend || [])
      .filter((t) => t.repoCount > 0)
      .map((t) => ({
        week: String(t.weekStart).slice(0, 10),
        pct: t.percentAtOrAboveFloor,
        repoCount: t.repoCount,
        catalogueChange: t.catalogueChange === true,
        versions: t.catalogueVersions || [],
      }));
  }

  function renderReadinessTrend(trend) {
    const el = document.getElementById("readiness-trend");
    if (!el) return;
    el.innerHTML = "";
    const chips = buildReadinessTrendChips(trend);
    el.style.display = chips.length === 0 ? "none" : "";
    for (const c of chips) {
      const chip = document.createElement("span");
      chip.className = "readiness-trend-point";
      chip.dataset.week = c.week;
      const pct = c.pct === null ? "n/a" : `${c.pct}%`;
      chip.textContent = `${c.week} ${pct}`;
      if (c.catalogueChange) {
        chip.classList.add("readiness-trend-point--catalogue-change");
        const label = document.createElement("em");
        label.className = "readiness-catalogue-change";
        label.textContent = ` catalogue change (v${c.versions.join(", v")})`;
        chip.appendChild(label);
      }
      el.appendChild(chip);
    }
  }

  function updateReadiness(res) {
    const contentEl = document.getElementById("readiness-content");
    const emptyEl = document.getElementById("readiness-empty");
    const listEl = document.getElementById("readiness-list");
    if (!contentEl || !listEl) return;
    const data = res && !res.error ? res.data : null;
    const rows = buildReadinessRows(data?.repos ?? [], {
      adminBase: window.__ADMIN_BASE__ || "",
      isAdmin: window.__IS_ADMIN__ === true,
    });
    listEl.innerHTML = "";
    renderReadinessTrend(data?.trend);
    if (rows.length === 0) {
      contentEl.style.display = "none";
      if (emptyEl) emptyEl.style.display = "";
      return;
    }
    contentEl.style.display = "";
    if (emptyEl) emptyEl.style.display = "none";
    const windowDays = data?.changeWindowDays ?? 30;
    for (const row of rows)
      listEl.appendChild(renderReadinessRow(row, windowDays));
    // Popovers are an enhancement: the section is complete without them.
    attachLevelPopovers(listEl, readinessCatalogue);
    loadReadinessCatalogue().then((catalogue) => {
      attachLevelPopovers(listEl, catalogue);
    });
  }

  // The quality series of the trends chart (the throughput series belong to
  // Operations): CI first pass, clean first review and simplify fixes.
  function buildQualityTrendSeries(rows) {
    if (!rows || rows.length === 0) return [];
    return [
      {
        label: "CI first pass",
        values: rows.map((r) => r.ciFirstPassCount || 0),
        color: "#00cc88",
      },
      {
        label: "Clean first review",
        values: rows.map((r) => r.cleanFirstReviewClean || 0),
        color: "#4488ff",
      },
      {
        label: "Simplify fixes",
        values: rows.map((r) => r.simplifyFixes || 0),
        color: "#00ccaa",
      },
    ];
  }

  function drawChart(rows, qualityOnly = false) {
    const canvas = document.getElementById("trends-chart");
    if (!canvas) return;

    const ctx = canvas.getContext("2d");

    if (trendsChart) {
      trendsChart.destroy();
      trendsChart = window.trendsChart = null;
    }

    if (!rows || rows.length === 0) {
      ctx.font = "14px var(--mono)";
      ctx.fillStyle = themeColor("--text-dim");
      ctx.textAlign = "center";
      ctx.fillText(
        "No data for this period",
        canvas.width / 2,
        canvas.height / 2,
      );
      return;
    }

    try {
      trendsChart = window.trendsChart = new Chart(ctx, {
        type: "line",
        data: {
          labels: rows.map((r) => r.period),
          datasets: qualityOnly
            ? buildQualityTrendSeries(rows).map((s) =>
                makeDataset(s.label, s.values, s.color),
              )
            : [
                makeDataset(
                  "Tasks",
                  rows.map((r) => r.tasksCompleted),
                  "#00ccaa",
                ),
                makeDataset(
                  "Tasks with a CI result",
                  rows.map((r) => r.ciGates),
                  "#4488ff",
                ),
                makeDataset(
                  "CI Pass",
                  rows.map((r) => r.ciFirstPass || 0),
                  "#00cc88",
                ),
              ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              labels: {
                color: themeColor("--text"),
                font: { family: "'JetBrains Mono', monospace", size: 11 },
                boxWidth: 12,
              },
            },
          },
          scales: {
            x: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
                maxRotation: 45,
              },
              grid: { color: themeColor("--surface-raised") },
            },
            y: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
              },
              grid: { color: themeColor("--surface-raised") },
            },
          },
        },
      });
    } catch (_err) {
      showError("Failed to render chart");
    }
  }

  // ─── Metric Registry ─────────────────────────────────────────────────────

  const METRIC_REGISTRY = {
    "tasks-completed": {
      label: "Tasks Completed",
      series: (r) => r.tasksCompleted,
      fmt: fmtInt,
    },
    "ci-first-pass": {
      label: "CI First-Pass Rate",
      numerator: (r) => r.ciFirstPassCount,
      denominator: (r) => r.ciGates,
      fmt: fmtPct,
    },
    "shipwright-prs-merged": {
      label: "Shipwright PRs Merged",
      series: (r) => r.shipwrightPrsMerged,
      fmt: fmtInt,
    },
    "clean-first-review": {
      label: "Clean first review",
      numerator: (r) => r.cleanFirstReviewClean,
      denominator: (r) => r.cleanFirstReviewTotal,
      fmt: fmtPct,
    },
    "ci-gates": {
      label: "Tasks with a CI result",
      series: (r) => r.ciGates,
      fmt: fmtInt,
    },
    "ci-first-pass-count": {
      label: "CI First-Pass Tasks",
      series: (r) => r.ciFirstPassCount,
      fmt: fmtInt,
    },
    "avg-fix-attempts": {
      label: "Avg Fix Attempts",
      series: (r) => r.avgFixAttempts,
      fmt: fmtNum,
    },
    "simplify-total": {
      label: "Simplify Fixes",
      series: (r) => r.simplifyFixes,
      fmt: fmtNum,
    },
    "simplify-dry": {
      label: "Simplify: DRY",
      series: (r) => r.simplifyTotalDry,
      fmt: fmtNum,
    },
    "simplify-dead": {
      label: "Simplify: Dead Code",
      series: (r) => r.simplifyTotalDeadCode,
      fmt: fmtNum,
    },
    "simplify-naming": {
      label: "Simplify: Naming",
      series: (r) => r.simplifyTotalNaming,
      fmt: fmtNum,
    },
    "simplify-complexity": {
      label: "Simplify: Complexity",
      series: (r) => r.simplifyTotalComplexity,
      fmt: fmtNum,
    },
    "simplify-consistency": {
      label: "Simplify: Consistency",
      series: (r) => r.simplifyTotalConsistency,
      fmt: fmtNum,
    },
    "cycle-time": {
      label: "Cycle time (start to merge)",
      series: (r) => r.avgCycleTimeHours,
      fmt: fmtHours,
    },
    "avg-estimated-hours": {
      label: "Avg Estimated Hours",
      series: (r) => r.avgEstimatedHours,
      fmt: fmtHours,
    },
  };

  // ─── Metric Modal ─────────────────────────────────────────────────────────

  function getSeriesData(metricKey) {
    const entry = METRIC_REGISTRY[metricKey];
    if (!entry) return { labels: [], data: [] };
    const rows = lastTrendsRows;
    const labels = rows.map((r) => r.period ?? r.date ?? "");
    let data;
    if (entry.numerator && entry.denominator) {
      data = rows.map((r) => {
        const denom = entry.denominator(r);
        return denom > 0
          ? Math.round((entry.numerator(r) / denom) * 10000) / 100
          : null;
      });
    } else {
      data = rows.map((r) => entry.series(r));
    }
    return { labels, data };
  }

  function openMetricModal(metricKey) {
    const entry = METRIC_REGISTRY[metricKey];
    if (!entry) return;
    const modal = document.getElementById("metric-modal");
    const titleEl = document.getElementById("metric-modal-title");
    if (!modal || !titleEl) return;
    titleEl.textContent = entry.label;
    modal.removeAttribute("hidden");

    // Destroy previous modal chart if any
    if (modalChart) {
      modalChart.destroy();
      modalChart = null;
    }
    const canvas = document.getElementById("metric-chart");
    if (!canvas) return;
    const { labels, data } = getSeriesData(metricKey);
    try {
      modalChart = new Chart(canvas.getContext("2d"), {
        type: "line",
        data: {
          labels,
          datasets: [makeDataset(entry.label, data, themeColor("--accent"))],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
          },
          scales: {
            x: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
                maxRotation: 45,
              },
              grid: { color: themeColor("--surface-raised") },
            },
            y: {
              ticks: {
                color: themeColor("--text-dim"),
                font: { family: "'JetBrains Mono', monospace", size: 10 },
              },
              grid: { color: themeColor("--surface-raised") },
            },
          },
        },
      });
    } catch (_err) {
      showError("Failed to render metric chart");
    }
  }

  function closeMetricModal() {
    const modal = document.getElementById("metric-modal");
    if (modal) modal.setAttribute("hidden", "");
    if (modalChart) {
      modalChart.destroy();
      modalChart = null;
    }
  }

  function initMetricClicks() {
    document.addEventListener("click", (e) => {
      const el = e.target.closest("[data-metric]");
      if (el) {
        openMetricModal(el.dataset.metric);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeMetricModal();
    });

    // Direct listeners on backdrop and close button — sole close path
    // (direct dispatch handles Chart.js pointer-event retargeting reliably)
    const backdrop = document.querySelector(".metric-modal-backdrop");
    const closeBtn = document.querySelector(".metric-modal-close");
    if (backdrop) backdrop.addEventListener("click", closeMetricModal);
    if (closeBtn) closeBtn.addEventListener("click", closeMetricModal);
  }

  // ─── System crons (SCM-8.4) ──────────────────────────────────────────────

  /**
   * Maps a FilteredCount.filter (task-store GET /tasks params, plus the
   * metrics-side `bucket` / `sourceNot` derivation rules) to an admin tasks
   * list URL. Pure.
   *
   * Params the admin /admin/tasks route honors today: `source`, `status`
   * (plus `repo`, `org`, `session`, `hitl`, `kind`, `owner`, `view`).
   * Params it does NOT yet honor: `originKind`, `originRef`, `createdFrom`,
   * `createdTo`, `sourceNot` and `bucket`. They are still forwarded verbatim so
   * the URL fully describes the row set and starts narrowing as soon as the
   * admin list reads them; until then the list shows the wider
   * source/status-filtered set. `view=table` (the default board hides closed
   * tasks, which shipped rows are) and `owner=all` (skip the Mine default)
   * are added so the list is not silently narrowed.
   */
  function buildAdminTasksHref(adminBase, filter, accountId) {
    const params = new URLSearchParams({ view: "table", owner: "all" });
    for (const [k, v] of Object.entries(filter ?? {})) params.set(k, v);
    // The admin list scopes with `account` (its account-selector param).
    const account = normalizeAccountId(accountId);
    if (account) params.set("account", account);
    return `${String(adminBase ?? "").replace(/\/+$/, "")}/admin/tasks?${params.toString()}`;
  }

  function fmtAsOfMeta(meta) {
    const n = meta?.repoCount ?? 0;
    return `${n} ${n === 1 ? "repo" : "repos"}`;
  }

  function countLink(label, fc, cls, field) {
    const a = document.createElement("a");
    a.className = cls;
    a.dataset.field = field;
    a.textContent = fmtInt(fc?.count);
    a.href = buildAdminTasksHref(
      window.__ADMIN_BASE__ || "",
      fc?.filter,
      currentAccount,
    );
    a.title = `${label}: ${fmtInt(fc?.count)}`;
    return a;
  }

  // Outcome segments, in bar order. Colour comes from palette classes in
  // styles.css; the label and count are always rendered as text too.
  const OUTCOME_SEGMENTS = [
    ["shipped", "Shipped"],
    ["inFlight", "In flight"],
    ["stuck", "Stuck"],
    ["failed", "Failed"],
    ["noOp", "No-op"],
    ["pending", "Pending"],
  ];

  /** Pure: one segment per outcome with its count and share (0-100) of the cron's tasks. */
  function buildOutcomeSegments(buckets) {
    const counts = OUTCOME_SEGMENTS.map(([key]) => buckets?.[key]?.count ?? 0);
    const total = counts.reduce((a, n) => a + n, 0);
    return OUTCOME_SEGMENTS.map(([key, label], i) => ({
      key,
      label,
      count: counts[i],
      pct: total > 0 ? (counts[i] / total) * 100 : 0,
      filter: buckets?.[key]?.filter,
    }));
  }

  /** Pure: the repo-health line naming repos with merged PRs and no coverage. */
  function buildNoCoverageLine(repos) {
    if (!Array.isArray(repos) || repos.length === 0) return "";
    return `No coverage reported for repos with merged PRs in range: ${repos.join(", ")}`;
  }

  function updateNoCoverage(data) {
    const el = document.getElementById("no-coverage-line");
    if (!el) return;
    const text = buildNoCoverageLine(data?.noCoverageRepos);
    el.textContent = text;
    el.style.display = text ? "" : "none";
  }

  function renderOutcomeBar(buckets) {
    const segs = buildOutcomeSegments(buckets);
    const wrap = document.createElement("div");
    wrap.className = "outcome-cell";
    const bar = document.createElement("div");
    bar.className = "outcome-bar";
    bar.setAttribute("role", "img");
    bar.setAttribute(
      "aria-label",
      segs.map((s) => `${s.label} ${s.count}`).join(", "),
    );
    for (const s of segs) {
      if (s.count === 0) continue;
      const seg = document.createElement("span");
      seg.className = `outcome-seg outcome-seg-${s.key}`;
      seg.dataset.segment = s.key;
      seg.style.width = `${s.pct}%`;
      seg.title = `${s.label}: ${s.count}`;
      bar.appendChild(seg);
    }
    wrap.appendChild(bar);
    const legend = document.createElement("ul");
    legend.className = "outcome-legend";
    for (const s of segs) {
      const li = document.createElement("li");
      li.dataset.segment = s.key;
      const swatch = document.createElement("span");
      swatch.className = `outcome-swatch outcome-seg-${s.key}`;
      swatch.setAttribute("aria-hidden", "true");
      li.appendChild(swatch);
      li.appendChild(document.createTextNode(`${s.label} ${s.count}`));
      legend.appendChild(li);
    }
    wrap.appendChild(legend);
    return wrap;
  }

  function renderSystemCronsTable(crons) {
    const tbody = document.getElementById("system-crons-tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    // Crons are per account; label each row with its account only when the
    // rows span more than one (a single account would just be noise).
    const multiAccount =
      new Set(crons.map((c) => c.accountId).filter(Boolean)).size > 1;
    pageTableRows(tbody, crons, (c) => {
      const tr = document.createElement("tr");
      tr.dataset.cron = c.id;
      if (c.accountId) tr.dataset.account = c.accountId;
      const nameTd = document.createElement("td");
      nameTd.textContent = c.name || c.id;
      if (!c.enabled) nameTd.title = "disabled";
      if (multiAccount && c.accountId) {
        const acct = document.createElement("span");
        acct.className = "stat-label";
        acct.dataset.field = "account";
        acct.textContent = ` (${c.accountId})`;
        nameTd.appendChild(acct);
      }
      tr.appendChild(nameTd);

      for (const [label, fc, field] of [
        ["Fired", c.fires, "fired"],
        ["Tasks created", c.tasksCreated, "tasksCreated"],
      ]) {
        const td = document.createElement("td");
        td.appendChild(countLink(label, fc, "stat-value", field));
        tr.appendChild(td);
      }

      const lead = document.createElement("td");
      lead.appendChild(
        countLink("Shipped", c.buckets.shipped, "stat-value good", "shipped"),
      );
      tr.appendChild(lead);
      for (const key of ["stuck", "failed"]) {
        const td = document.createElement("td");
        const cls = c.buckets[key].count > 0 ? "stat-value warn" : "stat-value";
        td.appendChild(countLink(key, c.buckets[key], cls, key));
        tr.appendChild(td);
      }

      const fo = document.createElement("td");
      fo.appendChild(
        countLink(
          "Follow-ons created",
          c.followOn.created,
          "stat-value",
          "followOnCreated",
        ),
      );
      fo.appendChild(document.createTextNode(" / "));
      fo.appendChild(
        countLink(
          "Follow-ons shipped",
          c.followOn.shipped,
          "stat-value",
          "followOnShipped",
        ),
      );
      tr.appendChild(fo);

      const other = document.createElement("td");
      other.className = "stat-label";
      [
        ["noOp", "no-op"],
        ["inFlight", "in flight"],
        ["pending", "pending"],
      ].forEach(([key, label], i) => {
        if (i > 0) other.appendChild(document.createTextNode(" \u00b7 "));
        other.appendChild(document.createTextNode(`${label} `));
        other.appendChild(countLink(label, c.buckets[key], "stat-label", key));
      });
      tr.appendChild(other);

      const outcome = document.createElement("td");
      outcome.className = "outcome-col";
      outcome.appendChild(renderOutcomeBar(c.buckets));
      tr.appendChild(outcome);
      return tr;
    });
  }

  function updateSystemCrons(res) {
    const contentEl = document.getElementById("system-crons-content");
    const emptyEl = document.getElementById("system-crons-empty");
    const metaEl = document.getElementById("system-crons-meta");
    if (!contentEl || !emptyEl) return;
    if (!res || res.error || !Array.isArray(res.crons)) {
      if (res?.error) console.error("System crons error:", res.error);
      contentEl.style.display = "none";
      emptyEl.style.display = "none";
      if (metaEl) metaEl.textContent = "";
      return;
    }
    const empty = res.crons.length === 0;
    contentEl.style.display = empty ? "none" : "";
    emptyEl.style.display = empty ? "" : "none";
    if (metaEl) {
      metaEl.textContent = `${fmtAsOfMeta(res.meta)} \u00b7 as of `;
      const asOf = document.createElement("span");
      asOf.id = "system-crons-asof";
      metaEl.appendChild(asOf);
      updateFreshness(res.meta?.generatedAt, "system-crons-asof");
    }
    renderSystemCronsTable(res.crons);
  }

  // ─── Back to the plan (Quality tab) ───────────────────────────────────────

  // A rate always shows its numerator and denominator; the percentage is an
  // addition, never a replacement. No known verdicts reads "0/0".
  function fmtPlanRate(rate) {
    const pass = rate?.pass ?? 0;
    const known = rate?.known ?? 0;
    if (known === 0) return `${pass}/${known}`;
    return `${pass}/${known} (${Math.round((pass / known) * 100)}%)`;
  }

  // Row models for the by-complexity and by-model tables. `none` labels the
  // group of tasks that carry no value for the key.
  function buildPlanOutcomeRows(groups, none) {
    return (groups ?? []).map((g) => ({
      label: g.key == null ? none : String(g.key),
      cells: [
        String(g.tasks ?? 0),
        fmtPlanRate(g.commits),
        fmtPlanRate(g.ci),
        fmtPlanRate(g.review),
        fmtPlanRate(g.overall),
      ],
    }));
  }

  // Edited after planning as edited out of the plan's tasks; a missing share
  // (no summary, or its call failed) reads "not available".
  function fmtEditedShare(share) {
    if (!share) return "not available";
    return `${share.edited ?? 0}/${share.tasks ?? 0}`;
  }

  // Row models for the plans table. A plan with no stamp is labelled
  // "unstamped" and its missing stamp fields read "--".
  function buildPlanRows(plans) {
    return (plans ?? []).map((p) => {
      const stamped = p.stamped !== false;
      return {
        unstamped: !stamped,
        label: p.session || p.planDocumentId,
        cells: [
          p.pluginVersion || "--",
          p.model || "--",
          p.ranBy || "--",
          String(p.tasks ?? 0),
          fmtPlanRate(p.perfect),
          fmtEditedShare(p.editedAfterPlanning),
        ],
      };
    });
  }

  function fillPlanTable(tbodyId, rows) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    tbody.innerHTML = "";
    for (const row of rows) {
      const tr = document.createElement("tr");
      if (row.unstamped) tr.dataset.unstamped = "true";
      const head = document.createElement("td");
      head.textContent = row.label;
      if (row.unstamped) {
        const badge = document.createElement("span");
        badge.className = "stat-label";
        badge.dataset.field = "unstamped";
        badge.textContent = " (unstamped)";
        head.appendChild(badge);
      }
      tr.appendChild(head);
      for (const text of row.cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  function updatePlan(res) {
    if (!res || res.error) {
      // Surfaces through the section's error state ("not available").
      throw new Error(String(res?.error ?? "no data"));
    }
    fillPlanTable(
      "plan-complexity-tbody",
      buildPlanOutcomeRows(res.byComplexity, "None set"),
    );
    fillPlanTable(
      "plan-entry-point-tbody",
      buildPlanOutcomeRows(res.byEntryPoint, "Unknown"),
    );
    fillPlanTable(
      "plan-model-tbody",
      buildPlanOutcomeRows(res.byModel, "None set"),
    );
    const plans = buildPlanRows(res.plans);
    fillPlanTable("plan-plans-tbody", plans);
    const empty = document.getElementById("plan-plans-empty");
    if (empty) empty.style.display = plans.length === 0 ? "" : "none";
  }

  // ─── Perfect PR ──────────────────────────────────────────────────────────

  const PERFECT_PR_PARTS = [
    ["commits", "Commits"],
    ["ci", "CI"],
    ["review", "Review"],
  ];

  // Pure: every figure as text. Rates show numerator and denominator (the
  // percentage is an addition); unknown is its own column, never in the rate.
  function buildPerfectPrFigures(data) {
    const h = data?.headline;
    return {
      headline: fmtPlanRate({ pass: h?.perfect, known: h?.final }),
      parts: PERFECT_PR_PARTS.map(([key, label]) => {
        const p = data?.parts?.[key];
        return {
          key,
          label,
          rate: fmtPlanRate({
            pass: p?.pass ?? 0,
            known: (p?.pass ?? 0) + (p?.miss ?? 0),
          }),
          unknown: String(p?.unknown ?? 0),
        };
      }),
      blank: String(data?.blank ?? 0),
      closedWithoutMerge: String(data?.closedWithoutMerge ?? 0),
      strict: fmtPlanRate({
        pass: data?.strict?.perfect,
        known: data?.strict?.known,
      }),
      strictNote:
        "Not yet known: PRs whose 30 days have not elapsed are left out; strict counts known-perfect out of PRs with a known 30-day outcome.",
    };
  }

  const PP_CHART = { width: 640, height: 260, l: 40, r: 76, t: 18, b: 34 };

  // Pure: weekly line-chart geometry shared by Perfect PR and Blocked work.
  // `defs` are [key, label, class, dashed, marker]; each week carries `week`
  // and one value per key.
  function buildWeeklyLines(weeks, defs) {
    const { width, height, l, r, t, b } = PP_CHART;
    const plotW = width - l - r;
    const plotH = height - t - b;
    const max = Math.max(
      1,
      ...weeks.flatMap((w) => defs.map(([key]) => w[key])),
    );
    const xAt = (i) =>
      weeks.length === 1 ? l + plotW / 2 : l + (plotW * i) / (weeks.length - 1);
    const yAt = (v) => t + plotH - (v / max) * plotH;
    const series = defs.map(([key, label, cls, dashed, marker]) => {
      const points = weeks.map((w, i) => ({
        week: w.week,
        value: w[key],
        x: xAt(i),
        y: yAt(w[key]),
      }));
      return {
        key,
        label,
        cls,
        dashed,
        marker,
        points,
        path: points
          .map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
          .join(" "),
      };
    });
    return {
      width,
      height,
      plot: { l, t, w: plotW, h: plotH },
      max,
      series,
    };
  }

  // Pure: the weekly trend chart as geometry. Two series that differ by dash
  // and marker shape (and carry direct end labels), so colour is never the
  // only cue; release markers only for releases inside the plotted weeks.
  function buildPerfectPrTrend(trend) {
    const weeks = trend?.weeks ?? [];
    if (weeks.length === 0)
      return { empty: true, series: [], releases: [], rows: [] };
    const lines = buildWeeklyLines(weeks, [
      ["perfect", "Perfect", "pp-series-perfect", false, "circle"],
      ["missed", "Missed", "pp-series-missed", true, "square"],
    ]);
    const { l, w: plotW } = lines.plot;
    const t0 = Date.parse(weeks[0].week);
    const t1 = Date.parse(weeks[weeks.length - 1].week);
    const releases = [];
    for (const rel of trend?.releases ?? []) {
      const at = Date.parse(rel.firstSeenAt);
      if (!(at >= t0)) continue;
      const frac = t1 > t0 ? Math.min(1, (at - t0) / (t1 - t0)) : 0.5;
      releases.push({ version: rel.version, x: l + plotW * frac });
    }
    return {
      empty: false,
      ...lines,
      releases,
      rows: weeks.map((w) => [
        w.week,
        String(w.perfect),
        String(w.missed),
        String(w.final),
        String(w.blank),
        String(w.closedWithoutMerge),
      ]),
      ariaLabel: `Perfect and missed PRs per week over ${weeks.length} ${weeks.length === 1 ? "week" : "weeks"}; the weekly data table lists every value`,
    };
  }

  function svgEl(name, attrs, text) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [k, v] of Object.entries(attrs ?? {}))
      el.setAttribute(k, String(v));
    if (text != null) el.textContent = text;
    return el;
  }

  function renderWeeklyLines(container, model) {
    container.innerHTML = "";
    if (model.empty) return;
    const { l, t, w, h } = model.plot;
    const svg = svgEl("svg", {
      viewBox: `0 0 ${model.width} ${model.height}`,
      class: "pp-chart",
      role: "img",
      "aria-label": model.ariaLabel,
    });
    svg.appendChild(
      svgEl("line", {
        class: "pp-axis",
        x1: l,
        y1: t + h,
        x2: l + w,
        y2: t + h,
      }),
    );
    svg.appendChild(
      svgEl("line", { class: "pp-axis", x1: l, y1: t, x2: l, y2: t + h }),
    );
    svg.appendChild(
      svgEl(
        "text",
        { class: "pp-tick", x: l - 6, y: t + 4, "text-anchor": "end" },
        String(model.max),
      ),
    );
    svg.appendChild(
      svgEl(
        "text",
        { class: "pp-tick", x: l - 6, y: t + h, "text-anchor": "end" },
        "0",
      ),
    );
    const first = model.series[0].points;
    for (const i of new Set([0, first.length - 1])) {
      svg.appendChild(
        svgEl(
          "text",
          {
            class: "pp-tick",
            x: first[i].x,
            y: t + h + 16,
            "text-anchor": i === 0 && first.length > 1 ? "start" : "middle",
          },
          first[i].week,
        ),
      );
    }
    for (const rel of model.releases) {
      const g = svgEl("g", {
        class: "pp-release",
        "data-release": rel.version,
      });
      g.appendChild(svgEl("line", { x1: rel.x, y1: t, x2: rel.x, y2: t + h }));
      g.appendChild(svgEl("text", { x: rel.x + 3, y: t + 10 }, rel.version));
      svg.appendChild(g);
    }
    let labelY = null;
    for (const s of model.series) {
      const g = svgEl("g", { class: s.cls, "data-series": s.key });
      g.appendChild(svgEl("path", { class: "pp-line", d: s.path }));
      for (const p of s.points) {
        const m =
          s.marker === "square"
            ? svgEl("rect", {
                class: "pp-point",
                x: p.x - 3.5,
                y: p.y - 3.5,
                width: 7,
                height: 7,
              })
            : svgEl("circle", { class: "pp-point", cx: p.x, cy: p.y, r: 4 });
        m.appendChild(
          svgEl("title", {}, `${s.label}, week of ${p.week}: ${p.value}`),
        );
        g.appendChild(m);
      }
      const end = s.points[s.points.length - 1];
      // Keep the end labels apart where the series finish close together.
      let y = end.y + 4;
      if (labelY !== null && Math.abs(y - labelY) < 13)
        y = y >= labelY ? labelY + 13 : labelY - 13;
      labelY = y;
      g.appendChild(
        svgEl("text", { class: "pp-label", x: end.x + 10, y }, s.label),
      );
      svg.appendChild(g);
    }
    container.appendChild(svg);
  }

  function fillRows(tbodyId, rows) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    tbody.innerHTML = "";
    for (const cells of rows) {
      const tr = document.createElement("tr");
      cells.forEach((text, i) => {
        const td = document.createElement("td");
        td.textContent = text;
        if (i === 0) td.className = "features-prefix";
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
  }

  function updatePerfectPr(res) {
    if (!res || res.error || !res.headline) {
      // Surfaces through the section's error state ("not available").
      throw new Error(String(res?.error ?? "no data"));
    }
    const f = buildPerfectPrFigures(res);
    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    set("perfect-pr-headline", f.headline);
    set("perfect-pr-blank", f.blank);
    set("perfect-pr-closed", f.closedWithoutMerge);
    set("perfect-pr-strict", f.strict);
    set("perfect-pr-strict-note", f.strictNote);
    fillRows(
      "perfect-pr-parts-tbody",
      f.parts.map((p) => [p.label, p.rate, p.unknown]),
    );
    const trend = buildPerfectPrTrend(res.trend);
    const chart = document.getElementById("perfect-pr-trend");
    if (chart) renderWeeklyLines(chart, trend);
    fillRows("perfect-pr-trend-tbody", trend.rows);
    const empty = document.getElementById("perfect-pr-trend-empty");
    if (empty) empty.style.display = trend.empty ? "" : "none";
    const data = document.getElementById("perfect-pr-trend-data");
    if (data) data.style.display = trend.empty ? "none" : "";
  }

  // ─── Blocked work ────────────────────────────────────────────────────────

  // The section's two controls. The kind filter is a query parameter of the
  // read; the measure only reorders figures already in the response.
  let blockedWorkKind = ""; // "" (both) | "task" | "pull_request"
  let blockedWorkMeasure = "blocks"; // "blocks" | "time"
  let blockedWorkLoaded = null; // { data, kind } of the last good read
  const blockedWorkOpen = new Set(); // expanded categories

  function buildBlockedWorkPath(q, kind) {
    return `/quality/blocks?${q}${kind ? `&subjectKind=${kind}` : ""}`;
  }

  function fmtDurationMs(ms) {
    const minutes = (Number(ms) || 0) / 60_000;
    if (minutes < 60) return `${Math.round(minutes)}m`;
    const hours = minutes / 60;
    return hours < 48 ? `${fmtNum(hours)}h` : `${fmtNum(hours / 24)}d`;
  }

  const BW_CHART = { width: 640, labelW: 150, barW: 310, row: 28, bar: 18 };

  // Pure: one horizontal bar per category, longest first, each labelled with
  // its figure and its share of the total as numerator/denominator.
  function buildBlockedWorkBars(categories, measure) {
    const time = measure === "time";
    const key = time ? "totalDurationMs" : "episodes";
    const fmt = time ? fmtDurationMs : String;
    const sorted = [...categories].sort(
      (a, b) => b[key] - a[key] || a.category.localeCompare(b.category),
    );
    const share = (c, of, format) => {
      const total = categories.reduce((n, g) => n + g[of], 0);
      const text = `${format(c[of])}/${format(total)}`;
      return total > 0
        ? `${text} (${Math.round((c[of] / total) * 100)}%)`
        : text;
    };
    const { width, labelW, barW, row, bar } = BW_CHART;
    const max = Math.max(1, ...sorted.map((c) => c[key]));
    return {
      width,
      height: sorted.length * row,
      items: sorted.map((c, i) => ({
        category: c.category,
        label: share(c, key, fmt),
        x: labelW,
        y: i * row + (row - bar) / 2,
        w: (c[key] / max) * barW,
        h: bar,
      })),
      rows: sorted.map((c) => [
        c.category,
        share(c, "episodes", String),
        share(c, "totalDurationMs", fmtDurationMs),
      ]),
      ariaLabel: `${time ? "Time blocked" : "Number of blocks"} by category, largest first; the category data table lists every value`,
    };
  }

  function blockedWorkCells(g, resolver) {
    return [
      String(g.episodes),
      String(g.open),
      fmtDurationMs(g.medianDurationMs),
      fmtDurationMs(g.p90DurationMs),
      fmtDurationMs(g.totalDurationMs),
      resolver,
    ];
  }

  // Pure: how the reasons arrived. A null value means the task store does not
  // report it, which reads as not available rather than as zeros.
  function buildBlockedWorkSources(sources) {
    if (!sources) {
      return {
        rows: [],
        methods: [],
        note: "Not available: the task store does not report how reasons arrived.",
      };
    }
    const text = (s) => fmtPlanRate({ pass: s.count, known: s.total });
    const left = sources.notRecorded;
    return {
      rows: [
        ["Sent by the writer", text(sources.sent)],
        ["Parsed from the text", text(sources.parsed)],
        ["Missing", text(sources.missing)],
      ],
      methods: sources.missingByMethod.map((m) => [m.method, text(m)]),
      note:
        left === 0
          ? ""
          : `${left} ${left === 1 ? "block has no recorded source and is" : "blocks have no recorded source and are"} left out of these shares.`,
    };
  }

  // Pure: every figure of the section as text and chart geometry.
  function buildBlockedWorkModel(data, measure = "blocks", kind = "") {
    const h = data.headline;
    const categories = data.categories ?? [];
    const weeks = (data.trend ?? []).map((w) => ({
      week: w.weekStart,
      blocks: w.blocks,
      unnamed: w.unnamed,
    }));
    const waiting = data.waitingOnDependency ?? 0;
    return {
      empty: h.blocks === 0,
      headline: {
        blocks: String(h.blocks),
        openNow: String(h.openNow),
        named: `${fmtPlanRate({ pass: h.named.count, known: h.named.total })} named`,
      },
      trend: {
        empty: weeks.length === 0,
        ...buildWeeklyLines(weeks, [
          ["blocks", "All blocks", "bw-series-all", false, "circle"],
          ["unnamed", "Unnamed", "bw-series-unnamed", true, "square"],
        ]),
        releases: [],
        rows: weeks.map((w) => [
          w.week,
          String(w.blocks),
          fmtPlanRate({ pass: w.unnamed, known: w.blocks }),
        ]),
        ariaLabel: `All and unnamed blocks started per week over ${weeks.length} ${weeks.length === 1 ? "week" : "weeks"}; the weekly data table lists every value`,
      },
      bars: buildBlockedWorkBars(categories, measure),
      categories: [...categories]
        .sort(
          (a, b) =>
            b.episodes - a.episodes || a.category.localeCompare(b.category),
        )
        .map((c) => ({
          category: c.category,
          cells: blockedWorkCells(c, ""),
          codes: c.codes.map((code) => ({
            code: code.code,
            cells: blockedWorkCells(code, code.resolver ?? NOT_AVAILABLE),
          })),
        })),
      unnamed: (data.unnamedTexts ?? []).map((u) => [u.text, String(u.count)]),
      sources: buildBlockedWorkSources(data.reasonSources),
      // Only tasks wait, so a PR-records-only view has no waiting line.
      waiting:
        kind === "pull_request"
          ? ""
          : `${waiting} ${waiting === 1 ? "task is" : "tasks are"} waiting on an earlier task.`,
    };
  }

  function renderBlockedWorkBars(container, model) {
    container.innerHTML = "";
    if (model.items.length === 0) return;
    const svg = svgEl("svg", {
      viewBox: `0 0 ${model.width} ${model.height}`,
      class: "pp-chart",
      role: "img",
      "aria-label": model.ariaLabel,
    });
    for (const item of model.items) {
      const textY = item.y + item.h / 2 + 4;
      const g = svgEl("g", { "data-category": item.category });
      g.appendChild(
        svgEl(
          "text",
          {
            class: "pp-tick",
            x: item.x - 8,
            y: textY,
            "text-anchor": "end",
          },
          item.category,
        ),
      );
      const rect = svgEl("rect", {
        class: "bw-bar",
        x: item.x,
        y: item.y,
        width: item.w,
        height: item.h,
      });
      rect.appendChild(svgEl("title", {}, `${item.category}: ${item.label}`));
      g.appendChild(rect);
      g.appendChild(
        svgEl(
          "text",
          { class: "pp-tick", x: item.x + item.w + 8, y: textY },
          item.label,
        ),
      );
      svg.appendChild(g);
    }
    container.appendChild(svg);
  }

  // Category rows, each followed by its (collapsed) reason-code rows. All
  // server strings go in through textContent.
  function fillBlockedCategories(categories) {
    const tbody = document.getElementById("blocked-work-categories-tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    const row = (first, cells) => {
      const tr = document.createElement("tr");
      const head = document.createElement("td");
      head.className = "features-prefix";
      head.append(first);
      tr.appendChild(head);
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
      return tr;
    };
    for (const c of categories) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bw-expand";
      const codeRows = [];
      const show = (open) => {
        btn.setAttribute("aria-expanded", String(open));
        btn.textContent = `${open ? "\u25be" : "\u25b8"} ${c.category}`;
        for (const tr of codeRows) tr.hidden = !open;
      };
      btn.addEventListener("click", () => {
        const open = !blockedWorkOpen.has(c.category);
        if (open) blockedWorkOpen.add(c.category);
        else blockedWorkOpen.delete(c.category);
        show(open);
      });
      row(btn, c.cells);
      for (const code of c.codes) {
        const tr = row(code.code, code.cells);
        tr.className = "bw-code-row";
        codeRows.push(tr);
      }
      show(blockedWorkOpen.has(c.category));
    }
  }

  function renderBlockedWork() {
    if (!blockedWorkLoaded) return;
    const m = buildBlockedWorkModel(
      blockedWorkLoaded.data,
      blockedWorkMeasure,
      blockedWorkLoaded.kind,
    );
    const $ = (id) => document.getElementById(id);
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    set("blocked-work-blocks", m.headline.blocks);
    set("blocked-work-open", m.headline.openNow);
    set("blocked-work-named", m.headline.named);
    set("blocked-work-waiting", m.waiting);
    const waiting = $("blocked-work-waiting-line");
    if (waiting) waiting.style.display = m.waiting ? "" : "none";
    const empty = $("blocked-work-empty");
    if (empty) empty.style.display = m.empty ? "" : "none";
    const body = $("blocked-work-data");
    if (body) body.style.display = m.empty ? "none" : "";
    const trend = $("blocked-work-trend");
    if (trend) renderWeeklyLines(trend, m.trend);
    fillRows("blocked-work-trend-tbody", m.trend.rows);
    const bars = $("blocked-work-bars");
    if (bars) renderBlockedWorkBars(bars, m.bars);
    fillRows("blocked-work-bars-tbody", m.bars.rows);
    fillBlockedCategories(m.categories);
    set("blocked-work-sources-note", m.sources.note);
    const note = $("blocked-work-sources-note");
    if (note) note.style.display = m.sources.note ? "" : "none";
    for (const [id, rows] of [
      ["blocked-work-sources", m.sources.rows],
      ["blocked-work-methods", m.sources.methods],
    ]) {
      const table = $(id);
      if (table) table.style.display = rows.length ? "" : "none";
      fillRows(`${id}-tbody`, rows);
    }
    fillRows("blocked-work-unnamed-tbody", m.unnamed);
    const none = $("blocked-work-unnamed-empty");
    if (none) none.style.display = m.unnamed.length === 0 ? "" : "none";
  }

  function updateBlockedWork(res) {
    if (!res?.data?.headline) {
      // Surfaces through the section's error state ("not available").
      throw new Error(String(res?.error ?? "no data"));
    }
    blockedWorkLoaded = { data: res.data, kind: blockedWorkKind };
    renderBlockedWork();
  }

  function initBlockedWorkControls() {
    const bind = (id, choose) => {
      const group = document.getElementById(id);
      group?.addEventListener("click", (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        for (const b of group.querySelectorAll("button"))
          b.setAttribute("aria-pressed", String(b === btn));
        choose(btn.dataset);
      });
    };
    bind("blocked-work-kind", ({ kind }) => {
      blockedWorkKind = kind;
      // Supersedes any read in flight.
      sectionLoader.retry("blockedWork", currentRange);
    });
    bind("blocked-work-measure", ({ measure }) => {
      blockedWorkMeasure = measure;
      renderBlockedWork();
    });
  }

  // ─── Main Refresh ─────────────────────────────────────────────────────────

  function renderDashboard(data) {
    const { summary, trends } = data;
    if (!summary || !trends) return; // Quality tab: no Operations render
    const firstError = summary.error || trends.error;
    if (firstError) {
      showError(`Metrics error: ${firstError}`);
    } else {
      updateKPIs(summary.data);
      updateNoCoverage(summary.data);
      updateQuality(summary.data);
      updateEfficiency(summary.data);
      drawChart(trends.data?.rows ?? []);
      lastTrendsRows = trends.data?.rows ?? [];
      updateFreshness(summary.meta?.generatedAt);
    }
  }

  const loadSupervisor = createLoadSupervisor({
    runLoad: (signal, range) => {
      setLoading(true);
      // Sections already loaded refetch alongside the core read; each is
      // supervised on its own, so they neither block nor fail the core load.
      sectionLoader.reloadLoaded(range);
      return fetchAll(range, signal);
    },
    render: (data) => {
      setLoading(false);
      renderDashboard(data);
    },
    onError: (err) => {
      setLoading(false);
      showError(`Failed to load metrics: ${err.message}`);
    },
  });

  const refreshScheduler = createRefreshScheduler({
    supervisor: loadSupervisor,
    intervalSec: REFRESH_INTERVAL,
    getVisibility: () => document.visibilityState,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
    setTicker: (fn, ms) => setInterval(fn, ms),
    clearTicker: (id) => clearInterval(id),
    onCountdown: (n) => {
      const el = document.getElementById("refresh-countdown");
      if (el) el.textContent = `${n}s`;
    },
    getArgs: () => [currentRange],
  });

  // Start a fresh load of the current range, superseding any in-flight one.
  function refresh() {
    updateExportLinks();
    return refreshScheduler.loadNow(currentRange);
  }

  // ─── Date Range Picker ────────────────────────────────────────────────────

  // Keep the range in the page URL (reload-safe) and in the tab links.
  function persistRangeInUrl(range) {
    if (typeof history === "undefined" || !history.replaceState) return;
    const url = new URL(window.location.href);
    url.searchParams.set("range", range);
    history.replaceState(null, "", url);
    for (const a of document.querySelectorAll(".tab-bar a")) {
      const href = new URL(a.getAttribute("href"), window.location.href);
      href.searchParams.set("range", range);
      a.setAttribute("href", href.pathname + href.search);
    }
  }

  function initDateRangePicker() {
    const picker = document.querySelector(".date-range-picker");
    if (!picker) return;
    picker.addEventListener("click", (e) => {
      const btn = e.target.closest(".date-btn");
      if (!btn) return;
      for (const b of picker.querySelectorAll(".date-btn"))
        b.classList.remove("active");
      btn.classList.add("active");
      currentRange = rangeFromButton(btn);
      persistRangeInUrl(currentRange);
      refresh();
    });
  }

  // ─── Commits-per-PR aggregation (CPP-1.4) ───────────────────────────────────

  /**
   * Compute fleet-wide weighted-average commits-per-PR, weighting each repo by
   * its shipwright origin count (byOrigin.shipwright). Skips repos with zero
   * shipwright PRs or null avgCommitCount, returning null if no qualifying repos.
   *
   * @param {Array} repos - Array of repo objects from /metrics/merged-prs
   * @returns {Object} { avgCommitCount, commitBreakdown } or both null
   */
  function computeFleetWeightedAvgCommits(repos) {
    if (!repos || repos.length === 0) {
      return { avgCommitCount: null, commitBreakdown: null };
    }

    // Filter to repos with qualifying data: shipwright PRs + non-null avgCommitCount
    const qualifying = repos.filter(
      (r) =>
        (r.byOrigin?.shipwright ?? 0) > 0 &&
        r.avgCommitCount !== null &&
        r.avgCommitCount !== undefined,
    );

    if (qualifying.length === 0) {
      return { avgCommitCount: null, commitBreakdown: null };
    }

    // Compute weights (shipwright PR counts)
    let totalWeight = 0;
    qualifying.forEach((r) => {
      totalWeight += r.byOrigin?.shipwright ?? 0;
    });

    if (totalWeight === 0) {
      return { avgCommitCount: null, commitBreakdown: null };
    }

    // Weighted average of avgCommitCount
    let weightedAvgCommits = 0;
    qualifying.forEach((r) => {
      const weight = r.byOrigin?.shipwright ?? 0;
      weightedAvgCommits += r.avgCommitCount * weight;
    });
    weightedAvgCommits = weightedAvgCommits / totalWeight;

    // Weighted average of commitBreakdown fields
    const phases = ["docsRefresh", "reviewPatch", "ciFix", "implementation"];
    const weightedBreakdown = {};
    phases.forEach((phase) => {
      let weighted = 0;
      qualifying.forEach((r) => {
        const weight = r.byOrigin?.shipwright ?? 0;
        weighted += (r.commitBreakdown?.[phase] ?? 0) * weight;
      });
      weightedBreakdown[phase] = weighted / totalWeight;
    });

    return {
      avgCommitCount: weightedAvgCommits,
      commitBreakdown: weightedBreakdown,
    };
  }

  // ─── Boot ─────────────────────────────────────────────────────────────────

  // Guarded so this file can be `import`-ed under bun:test (no DOM globals)
  // purely to reach the pure fetchConcurrent helper below — see the test-only
  // export block at the bottom of this IIFE.
  if (typeof window !== "undefined") {
    document.addEventListener("DOMContentLoaded", () => {
      const activeBtn = document.querySelector(".date-btn.active");
      if (activeBtn) currentRange = rangeFromButton(activeBtn);
      // Only platform admins get the navbar selector (and the server-rendered
      // `#dashboard-account` marker); pinned owners, members and the public
      // have no client-side choice.
      const accountMarker = document.getElementById("dashboard-account");
      currentAccount = bootAccount(
        accountMarker ? accountMarker.getAttribute("data-account") : null,
      );
      initThemeToggle();
      initDateRangePicker();
      if (activeTab() === "operations") initMetricClicks();
      initMergedPrsRepoSelect();
      initCoverageRepoSelect();
      initBlockedWorkControls();
      initSections();
      document.addEventListener("visibilitychange", () =>
        refreshScheduler.onVisibilityChange(),
      );
      // A tab opened in the background loads once it first becomes visible.
      refresh();
    });
  } else {
    // Test-only escape hatch: app.js is loaded as a plain (non-module)
    // browser <script>, so it can't use `export`. Under bun:test there's no
    // `window`, so instead of booting the dashboard we expose the pure,
    // DOM-free fetchConcurrent helper on globalThis for
    // app.unit.test.js to import and exercise directly.
    globalThis.__dashboardAppTestExports = {
      fetchConcurrent,
      createLoadSupervisor,
      createRefreshScheduler,
      createSectionLoader,
      computeFleetWeightedAvgCommits,
      buildCoverageTrend,
      fmtCoverageDelta,
      buildReadinessRows,
      buildReadinessTrendChips,
      deriveCronStatus,
      filterReadinessBlockers,
      buildLevelPopoverContent,
      readinessWindowDays,
      buildAdminTasksHref,
      buildOutcomeSegments,
      buildNoCoverageLine,
      buildSpeedRow,
      normalizeAccountId,
      accountSearch,
      bootAccount,
      buildQuery,
      buildExportHref,
      buildCoreUrls,
      buildSectionPath,
      buildQualityTrendSeries,
      buildReviewerRows,
      buildAdherenceModel,
      buildPerfectPrFigures,
      buildPerfectPrTrend,
      buildBlockedWorkModel,
      buildBlockedWorkPath,
      fmtDurationMs,
      fmtStageNumber,
      fmtPlanRate,
      buildPlanOutcomeRows,
      buildPlanRows,
      fmtEditedShare,
      fmtAsOfMeta,
      resolveTheme,
      nextTheme,
      METRIC_REGISTRY,
    };
  }
})();
