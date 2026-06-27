// admin-ads-render-template — Satori-powered renderer for ad_backlog
// rows whose template_kind is set (i.e. designs that need pixel-perfect
// text, exact gradients, and repeatable layout — things Gemini text-to-
// image can't deliver and that don't scale via Figma).
//
// Flow:
//   1. Auth (admin JWT + is_ads_authorized: allowlist or studio tier).
//   2. Read row, verify ad_format='static_image' and template_kind is set.
//   3. Build the layout for template_kind from row.template_data.
//   4. satori → SVG.
//   5. resvg-wasm → PNG (1080×1350, 4:5 Meta feed standard).
//   6. Upload PNG to ad-creatives bucket, stamp final_image_url.
//
// Brand: deep navy (#0D2557) + magenta (#C95BC4). Plus Jakarta Sans for
// body, JetBrains Mono for monospaced eyebrow + timestamps. Timeline bar
// uses semantic green→yellow→orange→red because the meaning matters
// more than brand consistency on that element.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import satori from "https://esm.sh/satori@0.10.13";
import { Resvg, initWasm } from "https://esm.sh/@resvg/resvg-wasm@2.6.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-render-template]";
const STORAGE_BUCKET = "ad-creatives";
const CANVAS_W = 1080;
const CANVAS_H = 1350;

// Plus Jakarta Sans + JetBrains Mono — STATIC weight TTFs hosted in our
// own ad-creatives bucket. The variable-font TTFs from the Google Fonts
// repo crash satori's bundled opentype.js parser at the `fvar` table
// (`undefined is not an object (evaluating 'names[p.parseUShort()]')`),
// so we instance them to a single weight locally with fontTools and
// host the static result. This keeps the renderer self-contained and
// reproducible.
const FONT_URLS = {
  jakartaExtraBold:
    "https://YOUR_PROJECT.supabase.co/storage/v1/object/public/ad-creatives/_fonts/PlusJakartaSans-ExtraBold.ttf",
  jakartaMedium:
    "https://YOUR_PROJECT.supabase.co/storage/v1/object/public/ad-creatives/_fonts/PlusJakartaSans-Medium.ttf",
  mono:
    "https://YOUR_PROJECT.supabase.co/storage/v1/object/public/ad-creatives/_fonts/JetBrainsMono-Medium.ttf",
};

// Module-scoped caches survive across invocations on the same warm
// instance, so we don't refetch fonts/wasm every render.
let cachedJakartaExtraBold: ArrayBuffer | null = null;
let cachedJakartaMedium: ArrayBuffer | null = null;
let cachedMono: ArrayBuffer | null = null;
let resvgInited = false;

async function loadFont(
  url: string,
  which: "jakartaExtraBold" | "jakartaMedium" | "mono",
): Promise<ArrayBuffer> {
  const cache: Record<typeof which, ArrayBuffer | null> = {
    jakartaExtraBold: cachedJakartaExtraBold,
    jakartaMedium: cachedJakartaMedium,
    mono: cachedMono,
  };
  if (cache[which]) return cache[which]!;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`font_fetch_failed: ${resp.status} ${url}`);
  const buf = await resp.arrayBuffer();
  if (which === "jakartaExtraBold") cachedJakartaExtraBold = buf;
  else if (which === "jakartaMedium") cachedJakartaMedium = buf;
  else cachedMono = buf;
  return buf;
}

async function ensureResvg() {
  if (resvgInited) return;
  // resvg-wasm bundles its own .wasm — fetch from esm.sh.
  const wasmResp = await fetch("https://esm.sh/@resvg/resvg-wasm@2.6.2/index_bg.wasm");
  if (!wasmResp.ok) throw new Error(`resvg_wasm_fetch_failed: ${wasmResp.status}`);
  const wasmBytes = await wasmResp.arrayBuffer();
  await initWasm(wasmBytes);
  resvgInited = true;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface AuthResult { actor_email: string }

async function authenticate(req: Request, supabase: SupabaseClient): Promise<AuthResult | Response> {
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return json(401, { success: false, error: "unauthorized" });
  }
  const jwt = authHeader.slice(7).trim();
  const { data: userData, error: uErr } = await supabase.auth.getUser(jwt);
  if (uErr || !userData?.user?.id) return json(401, { success: false, error: "unauthorized" });
  const email = userData.user.email?.toLowerCase() ?? "";
  if (!email) return json(401, { success: false, error: "unauthorized" });
  const { data: allowed } = await supabase
    .rpc("is_ads_authorized", { p_email: email });
  if (!allowed) return json(401, { success: false, error: "unauthorized_admin_ads" });
  return { actor_email: email };
}

// ─── POV Timeline template ──────────────────────────────────────────
//
// Inspired by ugly_baby.io's "3-MINUTE WEBSITE ROAST" Meta ad — a
// timeline of escalating beats with semantic color dots, ending in a
// pain peak ("Closed tab"). We use this to stage the prospect's journey
// to choosing a competitor (Pain angle) or to using FACEFWD (Outcome /
// Demo Reveal).

type Stage = "good" | "warning" | "alert" | "danger" | "fail";

interface TimelineRow {
  label: string;
  quote: string;
  stage: Stage;
}

interface PovTimelineData {
  eyebrow: string;
  headline: string;
  rows: TimelineRow[];
  tagline: string;
  domain: string;
  cta: string;
}

function stageColor(stage: Stage): string {
  switch (stage) {
    case "good": return "#22C55E";
    case "warning": return "#EAB308";
    case "alert": return "#F97316";
    case "danger": return "#EF4444";
    case "fail": return "#9CA3AF";
  }
}

// Tiny helper to construct satori-compatible element trees without JSX.
function el(type: string, style: Record<string, unknown>, children: unknown = undefined): unknown {
  const props: Record<string, unknown> = { style };
  if (children !== undefined) props.children = children;
  return { type, props };
}

function buildPovTimelineLayout(data: PovTimelineData): unknown {
  // Sizes tuned so 7 timeline rows + headline + footer always fit in
  // 1080x1350 with a ≥56px gap above the footer, even when several
  // quotes wrap to 2 lines. Anything bigger and the footer overlaps the
  // last row. Anything smaller and the design feels thin at thumbnail.
  const headerBlock = [
    el(
      "div",
      {
        fontFamily: "JBMono",
        fontSize: 26,
        color: "#9CA3AF",
        letterSpacing: "0.18em",
        textTransform: "uppercase",
        textAlign: "center",
        width: "100%",
        marginBottom: 22,
        display: "flex",
        justifyContent: "center",
      },
      data.eyebrow,
    ),
    el(
      "div",
      {
        fontFamily: "Jakarta",
        fontSize: 64,
        fontWeight: 800,
        color: "#FFFFFF",
        lineHeight: 1.04,
        letterSpacing: "-0.035em",
        textAlign: "center",
        width: "100%",
        marginBottom: 30,
        display: "flex",
        justifyContent: "center",
      },
      data.headline,
    ),
    // Gradient bar: semantic green → red, signals that the timeline
    // below moves from "everything's fine" to "you lost".
    el("div", {
      width: "100%",
      height: 8,
      borderRadius: 4,
      background:
        "linear-gradient(90deg, #22C55E 0%, #EAB308 35%, #F97316 65%, #EF4444 100%)",
      marginBottom: 32,
    }),
  ];

  const timelineRows = data.rows.map((row, i) => {
    const isLast = i === data.rows.length - 1;
    const color = stageColor(row.stage);

    // Left rail: dot, or for the fail row an inline-SVG X (the unicode
    // ✗ glyph isn't in PlusJakartaSans and renders as a tofu rectangle).
    const dot = row.stage === "fail"
      ? {
        type: "svg",
        props: {
          width: 22,
          height: 22,
          viewBox: "0 0 22 22",
          xmlns: "http://www.w3.org/2000/svg",
          children: [
            {
              type: "path",
              props: {
                d: "M4 4 L18 18 M18 4 L4 18",
                stroke: "#9CA3AF",
                strokeWidth: 2.6,
                strokeLinecap: "round",
              },
            },
          ],
        },
      }
      : el("div", {
        width: 22,
        height: 22,
        borderRadius: 11,
        background: color,
        marginTop: 8,
      });

    // alignSelf: stretch + a flex-1 connecting line lets the rail grow
    // to span the row's full height, so when each row stretches via
    // minHeight the rail follows along (rather than the line being a
    // short stub inside content height).
    const rail = el(
      "div",
      {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        width: 22,
        flexShrink: 0,
        alignSelf: "stretch",
      },
      [
        dot,
        !isLast
          ? el("div", {
            width: 2,
            flex: 1,
            background: "#1F2937",
            marginTop: 6,
          })
          : null,
      ].filter(Boolean),
    );

    const label = el(
      "div",
      {
        fontFamily: "JBMono",
        fontSize: 24,
        fontWeight: 500,
        color: row.stage === "fail" ? "#9CA3AF" : color,
        minWidth: 150,
        display: "flex",
        // Right-align so "Day 1" and "Day 12" have matching right edges
        // (uniform gap before the quote column starts).
        justifyContent: "flex-end",
      },
      row.label,
    );

    const quote = el(
      "div",
      {
        fontFamily: "Jakarta",
        fontSize: 30,
        fontWeight: 500,
        color: row.stage === "fail" ? "#9CA3AF" : "#FFFFFF",
        fontStyle: row.stage === "fail" ? "italic" : "normal",
        lineHeight: 1.26,
        flex: 1,
        display: "flex",
      },
      row.quote,
    );

    // flex:1 on every row + minHeight floor: rows grow to evenly
    // fill the timeline column regardless of count or quote length.
    // Without flex:1, rows pack at content height and leave dead air
    // at the bottom of the canvas; without minHeight, single-line
    // rows would collapse if total content shrinks below 96px each.
    return el(
      "div",
      {
        display: "flex",
        alignItems: "flex-start",
        gap: 22,
        minHeight: 96,
        flex: 1,
      },
      [rail, label, quote],
    );
  });

  // flex: 1 lets the timeline absorb whatever vertical space is left
  // between header and footer. Combined with minHeight on each row,
  // 5-7 rows fill the canvas evenly. Horizontal padding indents the
  // timeline from the canvas edge so the dots don't pin to the very
  // left — gives the whole timeline visual balance with the centered
  // header + footer.
  const timelineBlock = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      flex: 1,
      paddingLeft: 32,
      paddingRight: 32,
    },
    timelineRows,
  );

  const footerBlock = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      width: "100%",
    },
    [
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 32,
          fontWeight: 800,
          color: "#FFFFFF",
          marginBottom: 8,
          display: "flex",
        },
        data.tagline,
      ),
      el(
        "div",
        {
          fontFamily: "JBMono",
          fontSize: 24,
          fontWeight: 600,
          color: "#C95BC4",
          display: "flex",
        },
        data.domain,
      ),
      el(
        "div",
        {
          marginTop: 24,
          padding: "20px 40px",
          borderRadius: 999,
          background: "#FFFFFF",
          color: "#0D2557",
          fontFamily: "Jakarta",
          fontSize: 28,
          fontWeight: 800,
          display: "flex",
          alignItems: "center",
          gap: 8,
        },
        data.cta,
      ),
    ],
  );

  // Layout: header (fixed) → timeline (flex:1, fills middle) → footer
  // (fixed, anchored to bottom). The timeline's flex:1 + per-row
  // minHeight evenly distributes the rows so 7 short quotes don't
  // leave a void and 7 long quotes don't overflow into the footer.
  return el(
    "div",
    {
      width: CANVAS_W,
      height: CANVAS_H,
      background: "#000000",
      display: "flex",
      flexDirection: "column",
      padding: "60px 60px",
      fontFamily: "Jakarta",
    },
    [...headerBlock, timelineBlock, footerBlock],
  );
}

// ─── Stat Card template ─────────────────────────────────────────────
//
// Hero metric as the focal point. Use for Outcome ("3x more listing
// inquiries") and Demo Reveal ("100% AI"). Stats-as-hero is one of
// Meta's strongest static-ad patterns per the paid-ads skill.

interface StatCardData {
  eyebrow: string;          // small mono header ("REAL ESTATE, 60 DAYS")
  hero_stat: string;        // the giant number ("3x", "$124K", "100%")
  hero_label: string;       // line directly under stat ("more listing inquiries")
  supporting?: string;      // optional 2nd line, mono ("0 videos filmed.")
  tagline: string;
  domain: string;
  cta: string;
}

function buildStatCardLayout(data: StatCardData): unknown {
  const hero = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      width: "100%",
    },
    [
      // Hero stat — gradient text via background-clip won't work in
      // satori, so use solid bright magenta which pops on black.
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 360,
          fontWeight: 800,
          color: "#C95BC4",
          letterSpacing: "-0.05em",
          lineHeight: 0.9,
          textAlign: "center",
          display: "flex",
        },
        data.hero_stat,
      ),
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 56,
          fontWeight: 800,
          color: "#FFFFFF",
          textAlign: "center",
          marginTop: 36,
          letterSpacing: "-0.025em",
          maxWidth: 920,
          display: "flex",
        },
        data.hero_label,
      ),
      data.supporting
        ? el(
          "div",
          {
            fontFamily: "JBMono",
            fontSize: 30,
            fontWeight: 500,
            color: "#9CA3AF",
            textAlign: "center",
            marginTop: 22,
            display: "flex",
          },
          data.supporting,
        )
        : null,
    ].filter(Boolean),
  );

  const header = el(
    "div",
    {
      fontFamily: "JBMono",
      fontSize: 28,
      color: "#9CA3AF",
      letterSpacing: "0.18em",
      textTransform: "uppercase",
      textAlign: "center",
      width: "100%",
      display: "flex",
      justifyContent: "center",
    },
    data.eyebrow,
  );

  const footer = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      width: "100%",
    },
    [
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 36,
          fontWeight: 800,
          color: "#FFFFFF",
          marginBottom: 10,
          display: "flex",
        },
        data.tagline,
      ),
      el(
        "div",
        {
          fontFamily: "JBMono",
          fontSize: 26,
          fontWeight: 600,
          color: "#C95BC4",
          display: "flex",
        },
        data.domain,
      ),
      el(
        "div",
        {
          marginTop: 32,
          padding: "24px 48px",
          borderRadius: 999,
          background: "#FFFFFF",
          color: "#0D2557",
          fontFamily: "Jakarta",
          fontSize: 32,
          fontWeight: 800,
          display: "flex",
          alignItems: "center",
          gap: 8,
        },
        data.cta,
      ),
    ],
  );

  return el(
    "div",
    {
      width: CANVAS_W,
      height: CANVAS_H,
      background: "#000000",
      display: "flex",
      flexDirection: "column",
      padding: "60px 60px",
      fontFamily: "Jakarta",
    },
    [
      header,
      el("div", { flex: 1, minHeight: 40, display: "flex" }),
      hero,
      el("div", { flex: 1, minHeight: 56, display: "flex" }),
      footer,
    ],
  );
}

// ─── Quote Card template ────────────────────────────────────────────
//
// Single big testimonial. Use for Social Proof angle. Real customer
// quote with attribution + role, anchored by giant magenta opening
// quote mark as a visual element.

interface QuoteCardData {
  eyebrow: string;
  quote: string;
  attribution_name: string;
  attribution_role: string;
  attribution_handle?: string;  // optional "@handle"
  tagline: string;
  domain: string;
  cta: string;
}

function buildQuoteCardLayout(data: QuoteCardData): unknown {
  const header = el(
    "div",
    {
      fontFamily: "JBMono",
      fontSize: 28,
      color: "#9CA3AF",
      letterSpacing: "0.18em",
      textTransform: "uppercase",
      textAlign: "center",
      width: "100%",
      display: "flex",
      justifyContent: "center",
    },
    data.eyebrow,
  );

  // Giant magenta opening-quote glyph as a visual anchor.
  const quoteMark = el(
    "div",
    {
      fontFamily: "Jakarta",
      fontSize: 280,
      fontWeight: 800,
      color: "#C95BC4",
      lineHeight: 0.5,
      marginBottom: 12,
      display: "flex",
    },
    "“",
  );

  const quoteText = el(
    "div",
    {
      fontFamily: "Jakarta",
      fontSize: 56,
      fontWeight: 800,
      color: "#FFFFFF",
      lineHeight: 1.16,
      letterSpacing: "-0.03em",
      maxWidth: 940,
      display: "flex",
    },
    data.quote,
  );

  const attribution = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      marginTop: 48,
    },
    [
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 36,
          fontWeight: 800,
          color: "#FFFFFF",
          display: "flex",
        },
        data.attribution_name,
      ),
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 28,
          fontWeight: 500,
          color: "#9CA3AF",
          marginTop: 6,
          display: "flex",
        },
        data.attribution_role,
      ),
      data.attribution_handle
        ? el(
          "div",
          {
            fontFamily: "JBMono",
            fontSize: 22,
            fontWeight: 500,
            color: "#C95BC4",
            marginTop: 8,
            display: "flex",
          },
          data.attribution_handle,
        )
        : null,
    ].filter(Boolean),
  );

  const middle = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "flex-start",
      width: "100%",
    },
    [quoteMark, quoteText, attribution],
  );

  const footer = el(
    "div",
    {
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      width: "100%",
    },
    [
      el(
        "div",
        {
          fontFamily: "Jakarta",
          fontSize: 36,
          fontWeight: 800,
          color: "#FFFFFF",
          marginBottom: 10,
          display: "flex",
        },
        data.tagline,
      ),
      el(
        "div",
        {
          fontFamily: "JBMono",
          fontSize: 26,
          fontWeight: 600,
          color: "#C95BC4",
          display: "flex",
        },
        data.domain,
      ),
      el(
        "div",
        {
          marginTop: 32,
          padding: "24px 48px",
          borderRadius: 999,
          background: "#FFFFFF",
          color: "#0D2557",
          fontFamily: "Jakarta",
          fontSize: 32,
          fontWeight: 800,
          display: "flex",
          alignItems: "center",
          gap: 8,
        },
        data.cta,
      ),
    ],
  );

  return el(
    "div",
    {
      width: CANVAS_W,
      height: CANVAS_H,
      background: "#000000",
      display: "flex",
      flexDirection: "column",
      padding: "60px 60px",
      fontFamily: "Jakarta",
    },
    [
      header,
      el("div", { flex: 1, minHeight: 32, display: "flex" }),
      middle,
      el("div", { flex: 1, minHeight: 56, display: "flex" }),
      footer,
    ],
  );
}

// ─── Server ─────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // 1. Auth.
  const authOut = await authenticate(req, supabase);
  if (authOut instanceof Response) return authOut;
  const { actor_email } = authOut;

  // 2. Body.
  let body: { ad_backlog_id?: number } = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  if (typeof body.ad_backlog_id !== "number" || !Number.isFinite(body.ad_backlog_id)) {
    return json(400, { success: false, error: "ad_backlog_id required (number)" });
  }
  const adBacklogId = body.ad_backlog_id;

  // 3. Read row.
  const { data: row, error: readErr } = await supabase
    .from("ad_backlog")
    .select("id, ad_format, template_kind, template_data, status")
    .eq("id", adBacklogId)
    .maybeSingle();
  if (readErr) return json(500, { success: false, error: `backlog_read_failed: ${readErr.message}` });
  if (!row) return json(404, { success: false, error: "ad_backlog row not found" });
  if (row.ad_format !== "static_image") {
    return json(400, { success: false, error: `ad_format must be 'static_image' (got '${row.ad_format ?? "null"}')` });
  }
  if (row.status === "live") return json(409, { success: false, error: "already_launched" });
  if (!row.template_kind) {
    return json(400, {
      success: false,
      error: "template_kind not set on row — use admin-ads-generate-static-image for Gemini-based generation instead",
    });
  }

  // 4. Build layout per template_kind.
  let layout: unknown;
  try {
    if (row.template_kind === "pov_timeline") {
      const data = row.template_data as PovTimelineData | null;
      if (!data?.headline || !Array.isArray(data?.rows) || data.rows.length === 0) {
        return json(400, { success: false, error: "invalid pov_timeline data — needs headline + rows[]" });
      }
      layout = buildPovTimelineLayout(data);
    } else if (row.template_kind === "stat_card") {
      const data = row.template_data as StatCardData | null;
      if (!data?.hero_stat || !data?.hero_label) {
        return json(400, { success: false, error: "invalid stat_card data — needs hero_stat + hero_label" });
      }
      layout = buildStatCardLayout(data);
    } else if (row.template_kind === "quote_card") {
      const data = row.template_data as QuoteCardData | null;
      if (!data?.quote || !data?.attribution_name) {
        return json(400, { success: false, error: "invalid quote_card data — needs quote + attribution_name" });
      }
      layout = buildQuoteCardLayout(data);
    } else {
      return json(400, { success: false, error: `unknown template_kind: ${row.template_kind}` });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `layout_build_failed: ${msg}` });
  }

  // 5. Render: satori → SVG → resvg → PNG.
  let pngBytes: Uint8Array;
  try {
    const [fontJakartaXBold, fontJakartaMed, fontMono] = await Promise.all([
      loadFont(FONT_URLS.jakartaExtraBold, "jakartaExtraBold"),
      loadFont(FONT_URLS.jakartaMedium, "jakartaMedium"),
      loadFont(FONT_URLS.mono, "mono"),
    ]);

    const svg = await satori(layout as never, {
      width: CANVAS_W,
      height: CANVAS_H,
      fonts: [
        // Order matters: register both weights so satori picks the right
        // one based on each element's fontWeight (800 for the headline,
        // 500/600 for body / footer / CTA).
        { name: "Jakarta", data: fontJakartaXBold, weight: 800, style: "normal" },
        { name: "Jakarta", data: fontJakartaMed, weight: 500, style: "normal" },
        { name: "JBMono", data: fontMono, weight: 500, style: "normal" },
      ],
    });

    await ensureResvg();
    const resvg = new Resvg(svg, {
      fitTo: { mode: "width", value: CANVAS_W },
    });
    pngBytes = resvg.render().asPng();
    console.log(`${LOG} rendered template_kind=${row.template_kind} bytes=${pngBytes.length}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} render failed:`, msg);
    return json(500, { success: false, error: `render_failed: ${msg}` });
  }

  // 6. Upload to bucket + stamp row.
  const path = `static/${adBacklogId}/${Date.now()}-template-${row.template_kind}.png`;
  const { error: uploadErr } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(path, pngBytes, { contentType: "image/png", upsert: false });
  if (uploadErr) {
    console.error(`${LOG} storage upload failed:`, uploadErr.message);
    return json(500, { success: false, error: `storage_upload_failed: ${uploadErr.message}` });
  }
  const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(path);
  const imageUrl = pub.publicUrl;

  const { error: updErr } = await supabase
    .from("ad_backlog")
    .update({ final_image_url: imageUrl, generation_error: null })
    .eq("id", adBacklogId);
  if (updErr) {
    console.error(`${LOG} backlog update failed:`, updErr.message);
    return json(200, {
      success: true,
      ad_backlog_id: adBacklogId,
      image_url: imageUrl,
      warning: `backlog_update_failed: ${updErr.message}`,
      actor_email,
    });
  }

  console.log(`${LOG} SUCCESS ad_backlog_id=${adBacklogId} actor=${actor_email}`);
  return json(200, {
    success: true,
    ad_backlog_id: adBacklogId,
    image_url: imageUrl,
    template_kind: row.template_kind,
    actor_email,
  });
});
