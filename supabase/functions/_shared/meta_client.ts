// Meta Graph API client — shared, rate-limit-aware, ban-safe.
// Foundational module for every Meta-related edge function.
//
// Usage:
//   import { createMetaClient } from "../_shared/meta_client.ts";
//   const meta = createMetaClient({ accessToken, adAccountId: "act_123" });
//   const me = await meta.get<{ id: string; name: string }>("/me");
//
// No external dependencies — uses only native fetch, Headers, URLSearchParams, FormData.

// ─── Public constants ─────────────────────────────────────────────────────────
export const META_API_VERSION = "v23.0";
export const META_GRAPH_BASE = `https://graph.facebook.com/${META_API_VERSION}`;

// ─── Tuning constants (module-local) ──────────────────────────────────────────
const MAX_RETRIES = 3;
const BACKOFF_LADDER_MS = [10_000, 20_000, 40_000] as const;
const THROTTLE_BASE_MS = 10_000;
const THROTTLE_CAP_MS = 5 * 60_000;
const THROTTLE_EXP_CAP = 5; // cap doubling factor so base*2^n doesn't explode
const JITTER_PCT = 0.2;
const MAX_PAGES = 100;
const DEFAULT_MAX_USAGE_PCT = 75;
const DEFAULT_HALT_USAGE_PCT = 90;
const DEFAULT_TIMEOUT_MS = 60_000;
const ALLOWED_PAGINATION_HOST = "graph.facebook.com";

// ─── Public types ─────────────────────────────────────────────────────────────

export interface MetaClientOptions {
  accessToken: string;
  adAccountId: string;
  pageId?: string;
  maxUsagePct?: number;
  haltUsagePct?: number;
  timeoutMs?: number;
}

export interface UsageSnapshot {
  callCountPct: number;
  totalCpuTimePct: number;
  totalTimePct: number;
  estimatedTimeToRegainAccess: number | null;
  observedAt: Date;
}

export interface MetaClient {
  get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T>;
  post<T>(path: string, body: Record<string, unknown>): Promise<T>;
  postForm<T>(path: string, form: FormData): Promise<T>;
  paginate<T>(
    path: string,
    params?: Record<string, string | number | boolean>,
  ): AsyncGenerator<T[]>;
  getUsage(): UsageSnapshot | null;
  readonly adAccountId: string;
  readonly pageId?: string;
}

export class MetaApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly metaCode: number | null,
    public readonly metaSubcode: number | null,
    public readonly metaType: string | null,
    public readonly metaMessage: string,
    public readonly body: unknown,
    public readonly isTransient: boolean,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`Meta ${status} [${metaCode ?? "?"}/${metaSubcode ?? "?"}]: ${metaMessage}`);
    this.name = "MetaApiError";
  }
}

export class MetaUsageCeilingReached extends Error {
  constructor(
    public readonly snapshot: UsageSnapshot,
    public readonly halt_pct: number,
  ) {
    super(
      `Meta BUC usage reached halt ceiling (${halt_pct}%) — pausing. Snapshot: ${JSON.stringify(snapshot)}`,
    );
    this.name = "MetaUsageCeilingReached";
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createMetaClient(opts: MetaClientOptions): MetaClient {
  if (!opts.accessToken) {
    throw new Error("createMetaClient: accessToken is required");
  }
  if (!opts.adAccountId) {
    throw new Error("createMetaClient: adAccountId is required");
  }

  const accessToken = opts.accessToken;
  const adAccountId = opts.adAccountId.startsWith("act_")
    ? opts.adAccountId
    : `act_${opts.adAccountId}`;
  const pageId = opts.pageId;
  const maxUsagePct = opts.maxUsagePct ?? DEFAULT_MAX_USAGE_PCT;
  const haltUsagePct = opts.haltUsagePct ?? DEFAULT_HALT_USAGE_PCT;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Mutable client state (closed over).
  let usage: UsageSnapshot | null = null;
  let consecutiveThrottles = 0;

  // ── Internal helpers ────────────────────────────────────────────────────────

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function jitter(ms: number): number {
    // ±JITTER_PCT jitter per attempt.
    const factor = 1 + (Math.random() * JITTER_PCT * 2 - JITTER_PCT);
    return Math.max(0, Math.round(ms * factor));
  }

  function buildUrl(path: string, params?: Record<string, string | number | boolean>): string {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${META_GRAPH_BASE}${normalized}`);
    url.searchParams.set("access_token", accessToken);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  function parseUsageHeader(headers: Headers): UsageSnapshot | null {
    // Prefer x-business-use-case-usage; fall back to x-ad-account-usage.
    const buc = headers.get("x-business-use-case-usage");
    if (buc) {
      try {
        const parsed = JSON.parse(buc) as Record<string, unknown>;
        let maxCall = 0;
        let maxCpu = 0;
        let maxTotal = 0;
        let maxEta: number | null = null;
        for (const key of Object.keys(parsed)) {
          const entries = parsed[key];
          if (!Array.isArray(entries)) continue;
          for (const entry of entries as Array<Record<string, unknown>>) {
            const cc = Number(entry.call_count ?? 0);
            const cpu = Number(entry.total_cputime ?? 0);
            const tot = Number(entry.total_time ?? 0);
            const eta = entry.estimated_time_to_regain_access;
            if (Number.isFinite(cc) && cc > maxCall) maxCall = cc;
            if (Number.isFinite(cpu) && cpu > maxCpu) maxCpu = cpu;
            if (Number.isFinite(tot) && tot > maxTotal) maxTotal = tot;
            if (typeof eta === "number" && Number.isFinite(eta)) {
              if (maxEta === null || eta > maxEta) maxEta = eta;
            }
          }
        }
        return {
          callCountPct: maxCall,
          totalCpuTimePct: maxCpu,
          totalTimePct: maxTotal,
          estimatedTimeToRegainAccess: maxEta,
          observedAt: new Date(),
        };
      } catch {
        // fall through to ad-account header
      }
    }

    const adAcct = headers.get("x-ad-account-usage");
    if (adAcct) {
      try {
        const parsed = JSON.parse(adAcct) as Record<string, unknown>;
        // Shape is slightly different; fields may include acc_id_util_pct, reset_time_duration, ads_api_access_tier.
        // We interpret util_pct as the single usage dimension — map it into call_count for policy purposes.
        const util = Number(
          (parsed as Record<string, unknown>).acc_id_util_pct ??
            (parsed as Record<string, unknown>).util_pct ??
            0,
        );
        const reset = (parsed as Record<string, unknown>).reset_time_duration;
        const eta = typeof reset === "number" && Number.isFinite(reset) ? reset : null;
        return {
          callCountPct: Number.isFinite(util) ? util : 0,
          totalCpuTimePct: Number.isFinite(util) ? util : 0,
          totalTimePct: Number.isFinite(util) ? util : 0,
          estimatedTimeToRegainAccess: eta,
          observedAt: new Date(),
        };
      } catch {
        // ignore — no usable usage data
      }
    }

    return null;
  }

  function usageDimensions(snap: UsageSnapshot): Array<{ name: string; value: number }> {
    return [
      { name: "call_count", value: snap.callCountPct },
      { name: "total_cputime", value: snap.totalCpuTimePct },
      { name: "total_time", value: snap.totalTimePct },
    ];
  }

  async function preflightThrottleCheck(): Promise<void> {
    if (!usage) return;
    const dims = usageDimensions(usage);
    let maxDim = dims[0];
    for (const d of dims) if (d.value > maxDim.value) maxDim = d;

    if (maxDim.value >= haltUsagePct) {
      throw new MetaUsageCeilingReached(usage, haltUsagePct);
    }

    if (maxDim.value >= maxUsagePct) {
      // Exponential backoff capped at THROTTLE_CAP_MS, ±JITTER_PCT jitter.
      // The exponent itself is capped by THROTTLE_EXP_CAP so the base can't grow
      // unboundedly before hitting the time cap (prevents runaway counter
      // increments under sustained-but-stable high usage).
      const exp = Math.min(consecutiveThrottles, THROTTLE_EXP_CAP);
      const base = THROTTLE_BASE_MS * Math.pow(2, exp);
      const capped = Math.min(base, THROTTLE_CAP_MS);
      const wait = jitter(capped);
      console.warn(
        `[meta-client] throttle backoff ${Math.round(wait / 1000)}s (usage ${maxDim.value}% dim=${maxDim.name})`,
      );
      consecutiveThrottles += 1;
      await sleep(wait);
    }
  }

  function checkPostCallThrottleReset(): void {
    if (!usage) return;
    const dims = usageDimensions(usage);
    const maxDimValue = Math.max(...dims.map((d) => d.value));
    // Reset whenever usage is below halt on a successful response. This prevents
    // the counter from growing monotonically under sustained high-but-stable
    // usage (e.g. steady 78% usage above maxUsagePct but below haltUsagePct).
    // Without this reset, backoff ratchets up to THROTTLE_CAP_MS and sticks.
    if (maxDimValue < haltUsagePct) consecutiveThrottles = 0;
  }

  // Single HTTP attempt. Returns parsed JSON on 2xx, or throws classified error.
  async function singleAttempt<T>(
    method: "GET" | "POST",
    url: string,
    init: {
      body?: BodyInit | null;
      headers?: Record<string, string>;
    },
    methodLabelForLog: string,
    pathForLog: string,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let resp: Response;
    try {
      resp = await fetch(url, {
        method,
        headers: init.headers,
        body: init.body ?? null,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      // Network error / abort / malformed URL. Treat as transient.
      const isAbort =
        err instanceof DOMException && (err.name === "AbortError" || err.name === "TimeoutError");
      const msg =
        err instanceof Error ? err.message : typeof err === "string" ? err : "unknown fetch error";
      throw new MetaApiError(
        0,
        null,
        null,
        isAbort ? "timeout" : "network",
        isAbort ? `Request timed out after ${timeoutMs}ms` : `Network error: ${msg}`,
        null,
        true,
      );
    }
    clearTimeout(timer);

    // Parse usage from every response (including errors — Meta sends the header on errors too).
    const parsedUsage = parseUsageHeader(resp.headers);
    if (parsedUsage) usage = parsedUsage;

    // Read body once. Meta returns JSON for both success and error.
    const rawText = await resp.text();
    let parsedBody: unknown = null;
    if (rawText.length > 0) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        parsedBody = rawText;
      }
    }

    if (resp.status >= 200 && resp.status < 300) {
      const usageStr = usage
        ? `cc=${usage.callCountPct} cpu=${usage.totalCpuTimePct} tot=${usage.totalTimePct}`
        : "none";
      console.log(
        `[meta-client] ${methodLabelForLog} ${pathForLog} status=${resp.status} usage=${usageStr}`,
      );
      return parsedBody as T;
    }

    // Extract Meta error details if the body has the expected shape.
    let metaCode: number | null = null;
    let metaSubcode: number | null = null;
    let metaType: string | null = null;
    let metaMessage = `HTTP ${resp.status}`;
    let fbtraceId: string | null = null;
    if (parsedBody && typeof parsedBody === "object" && "error" in (parsedBody as object)) {
      const e = (parsedBody as { error?: Record<string, unknown> }).error ?? {};
      if (typeof e.code === "number") metaCode = e.code;
      if (typeof e.error_subcode === "number") metaSubcode = e.error_subcode;
      if (typeof e.type === "string") metaType = e.type;
      if (typeof e.message === "string" && e.message.length > 0) metaMessage = e.message;
      if (typeof e.fbtrace_id === "string") fbtraceId = e.fbtrace_id;
    }

    const isTransient = resp.status === 429 || (resp.status >= 500 && resp.status <= 599);

    // Honor Retry-After on 429 responses when present. Accept delta-seconds (integer)
    // or HTTP-date per RFC 7231. Non-parsing values are silently ignored.
    let retryAfterMs: number | null = null;
    if (resp.status === 429) {
      const ra = resp.headers.get("retry-after");
      if (ra) {
        const asInt = Number(ra);
        if (Number.isFinite(asInt) && asInt >= 0) {
          retryAfterMs = Math.round(asInt * 1000);
        } else {
          const asDate = Date.parse(ra);
          if (Number.isFinite(asDate)) {
            retryAfterMs = Math.max(0, asDate - Date.now());
          }
        }
      }
    }

    if (fbtraceId) {
      console.error(`[meta-client] error fbtrace=${fbtraceId} status=${resp.status}`);
    } else {
      console.error(`[meta-client] error status=${resp.status} msg=${metaMessage}`);
    }

    throw new MetaApiError(
      resp.status,
      metaCode,
      metaSubcode,
      metaType,
      metaMessage,
      parsedBody,
      isTransient,
      retryAfterMs,
    );
  }

  // Retry wrapper. Up to MAX_RETRIES retries (so MAX_RETRIES+1 attempts total) on transient errors.
  async function withRetry<T>(
    method: "GET" | "POST",
    url: string,
    init: { body?: BodyInit | null; headers?: Record<string, string> },
    methodLabelForLog: string,
    pathForLog: string,
  ): Promise<T> {
    await preflightThrottleCheck();

    // Warn once if this is a form body and we're about to potentially retry:
    // FormData with streaming Blob/ReadableStream parts is not reliably
    // re-readable after the first fetch consumes it. Callers passing in-memory
    // Blobs / string parts are safe; streaming bodies will silently send empty
    // on retry. Flag at call time so the reader can see it in logs.
    if (methodLabelForLog === "POSTFORM") {
      console.log(
        `[meta-client] note: POSTFORM to ${pathForLog} will retry the same FormData on transient failure — callers must pass in-memory parts, not streaming bodies`,
      );
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const out = await singleAttempt<T>(method, url, init, methodLabelForLog, pathForLog);
        checkPostCallThrottleReset();
        return out;
      } catch (err) {
        lastErr = err;
        if (err instanceof MetaApiError && err.isTransient && attempt < MAX_RETRIES) {
          // Prefer Meta's explicit Retry-After if present. Otherwise use the
          // exponential backoff ladder, jittered.
          const baseMs = err.retryAfterMs !== null
            ? err.retryAfterMs
            : BACKOFF_LADDER_MS[Math.min(attempt, BACKOFF_LADDER_MS.length - 1)];
          const wait = err.retryAfterMs !== null ? baseMs : jitter(baseMs);
          console.warn(
            `[meta-client] transient error (status=${err.status}${err.retryAfterMs !== null ? ` retry-after=${Math.round(baseMs / 1000)}s` : ""}) — retry ${attempt + 1}/${MAX_RETRIES} in ${Math.round(wait / 1000)}s`,
          );
          await sleep(wait);
          continue;
        }
        throw err;
      }
    }
    // Shouldn't reach here, but satisfy the type checker.
    throw lastErr instanceof Error ? lastErr : new Error("meta-client: exhausted retries");
  }

  // ── Public methods ──────────────────────────────────────────────────────────

  async function get<T>(
    path: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<T> {
    let url: string;
    try {
      url = buildUrl(path, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MetaApiError(0, null, null, "bad_url", `Malformed URL: ${msg}`, null, false);
    }
    return await withRetry<T>("GET", url, {}, "GET", path);
  }

  async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    let url: string;
    try {
      url = buildUrl(path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MetaApiError(0, null, null, "bad_url", `Malformed URL: ${msg}`, null, false);
    }
    return await withRetry<T>(
      "POST",
      url,
      {
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
      "POST",
      path,
    );
  }

  async function postForm<T>(path: string, form: FormData): Promise<T> {
    let url: string;
    try {
      url = buildUrl(path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MetaApiError(0, null, null, "bad_url", `Malformed URL: ${msg}`, null, false);
    }
    // Let fetch set the multipart boundary.
    return await withRetry<T>("POST", url, { body: form }, "POSTFORM", path);
  }

  async function* paginate<T>(
    path: string,
    params?: Record<string, string | number | boolean>,
  ): AsyncGenerator<T[]> {
    let nextUrl: string | null = buildUrl(path, params);
    let pathForLog = path;
    let pages = 0;

    while (nextUrl) {
      if (pages >= MAX_PAGES) {
        throw new MetaApiError(
          0,
          null,
          null,
          "pagination_cap",
          `paginate: exceeded max page safety cap (${MAX_PAGES}) for ${path}`,
          null,
          false,
        );
      }

      type PageEnvelope = { data?: T[]; paging?: { next?: string } };
      const page: PageEnvelope = await withRetry<PageEnvelope>(
        "GET",
        nextUrl,
        {},
        "GET",
        pathForLog,
      );

      const data = Array.isArray(page.data) ? page.data : ([] as T[]);
      yield data;

      pages += 1;
      const next = page.paging?.next;
      if (!next) {
        nextUrl = null;
      } else {
        // Meta's paging.next is a fully-qualified URL with its own access_token+params.
        // Validate the host before following — refuse to redirect off graph.facebook.com.
        let parsedNext: URL;
        try {
          parsedNext = new URL(next);
        } catch {
          throw new MetaApiError(
            0,
            null,
            null,
            "bad_pagination_next",
            `paginate: paging.next is not a valid URL for ${path}`,
            next,
            false,
          );
        }
        if (parsedNext.host !== ALLOWED_PAGINATION_HOST) {
          throw new MetaApiError(
            0,
            null,
            null,
            "bad_pagination_host",
            `paginate: paging.next host ${parsedNext.host} is not ${ALLOWED_PAGINATION_HOST}`,
            next,
            false,
          );
        }
        nextUrl = next;
        pathForLog = parsedNext.pathname;
      }
    }
  }

  function getUsage(): UsageSnapshot | null {
    return usage;
  }

  return {
    get,
    post,
    postForm,
    paginate,
    getUsage,
    adAccountId,
    pageId,
  };
}
