// admin-ads-generate-variations — pick a "winning" ad in the backlog,
// ask Claude (paid-ads skill principles inlined as a system prompt) for
// N hook/script/headline variations that preserve the source's ICP,
// angle, and ad format, then insert them as planned ad_backlog rows.
//
// Two parallel paths inside the same function:
//   - Video rows (ad_format='video'): variations vary lipsync_script,
//     headline_text, meta_primary_text, cta_text. The source's twin_id /
//     avatar_id / scene_image_id flow through unchanged so the admin
//     can render with the same persona without re-picking a scene.
//   - Static-image rows: if template_kind is set, variations vary
//     template_data (eyebrow / headline / rows / tagline / cta) for
//     the same template_kind. If template_kind is null (Gemini path),
//     variations vary creative_spec (image prompt) + headline_overlay.
//     final_image_url is left null so the new rows regenerate fresh.
//
// Output rows are inserted with source='variant' and brief includes a
// pointer back to the source ad's id + title.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-generate-variations]";
const MAX_COUNT = 10;
const MIN_COUNT = 1;
// Opus 4.7 to match meta-generate-recommendations — same use case
// (Claude reasoning over ad data), worth the small cost bump for
// noticeably sharper hooks. Note: Opus 4.7 deprecates `temperature`
// so we don't pass it. If swapped to an older model, add it back.
const ANTHROPIC_MODEL = "claude-opus-4-7";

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

// ─── Paid-ads skill principles (system prompt) ──────────────────────
//
// Distilled from /Users/jonathanrubenstein/.claude/skills/paid-ads/
// SKILL.md into the rules that actually drive variation quality on
// Meta. Inlined because edge functions can't read user-local files.

const PAID_ADS_SYSTEM_PROMPT = `You are an expert performance marketer
generating Meta ad variations for FaceForward.ai — an AI digital-twin
SaaS where professionals upload one selfie and get unlimited short-form
videos for IG / TikTok / FB. Customers are realtors, therapists,
executive coaches, and recruiters.

Your job: take ONE proven ad (the "source") and produce exactly N
variations that preserve its winning ingredients while testing new
dimensions. The creative testing hierarchy, in order of impact:

  1. Concept/angle (highest leverage) — PRESERVE the source's angle.
     If source is Pain, all variations are Pain. If Outcome, all
     variations are Outcome. Same for Social Proof, Curiosity, Demo
     Reveal. Do not drift across angles.
  2. Hook / first 3 seconds — VARY AGGRESSIVELY. This is what gets
     people to stop scrolling.
  3. Body / script — vary the wording and beats while keeping the
     overall arc (problem → solution → outcome).
  4. CTA — vary the verb but preserve destination intent.

Format constraints by source:
- Video lipsync_script: tier matches source word count.
    10-14s tier: 22-32 words.
    17-24s tier: 40-55 words.
    26-37s tier: 60-85 words.
    41-54s tier: 95-125 words.
    Stay within ±5 of the source's word count.
- Headline overlay: ≤8 words, sentence case, hook-style.
- meta_primary_text (social caption): 1-3 short lines, no emoji
  unless the source uses them, ends in a soft CTA.
- All copy MUST stay in the source's ICP voice. Realtor copy talks
  about listings / DMs / reels / closings. Therapist copy talks about
  showing up / clients / boundaries. Don't generalize.

Hard rules:
- No medical / financial / income-claim language. No "guaranteed
  results", no "cure", no "make $X". These get accounts banned.
- Don't reuse the source's exact hook line. Each variation must have
  a hook that differs from both source and other variations.
- Output JSON only. No prose, no markdown fences, no commentary.`;

// ─── Source-ad shape we read + send to Claude ───────────────────────

interface SourceRow {
  id: number;
  external_ref: string | null;
  title: string;
  brief: string | null;
  target_audience: string | null;
  ad_format: "video" | "static_image";
  template_kind: string | null;
  template_data: Record<string, unknown> | null;
  twin_id: string | null;
  avatar_id: string | null;
  scene_image_id: string | null;
  scene_image_url: string | null;
  aspect_ratio: string | null;
  lipsync_script: string | null;
  headline_text: string | null;
  headline_overlay: string | null;
  headline_duration_seconds: number | null;
  headline_style_id: string | null;
  cta_text: string | null;
  creative_spec: string | null;
  meta_primary_text: string | null;
  meta_destination_url: string | null;
  meta_link_description: string | null;
}

function buildUserPrompt(source: SourceRow, count: number): string {
  if (source.ad_format === "video") {
    return `SOURCE AD (video):
- ID: ${source.id}
- Title: ${source.title}
- Target audience: ${source.target_audience ?? "(unspecified)"}
- Brief / angle: ${source.brief ?? "(unspecified)"}
- Lipsync script: ${source.lipsync_script ?? "(none)"}
- Headline overlay: ${source.headline_text ?? "(none)"}
- CTA: ${source.cta_text ?? "(none)"}
- Meta primary text: ${source.meta_primary_text ?? "(none)"}

PRODUCE EXACTLY ${count} VARIATIONS. Output JSON only:
{
  "variations": [
    {
      "title": "short label ≤60 chars",
      "lipsync_script": "full script, word count within ±5 of source",
      "headline_text": "short overlay ≤8 words",
      "meta_primary_text": "1-3 line social caption",
      "cta_text": "button text e.g. 'Start free →'",
      "rationale": "one-line why this variation tests something new"
    }
  ]
}`;
  }

  // static_image with template_kind
  if (source.template_kind) {
    return `SOURCE AD (static_image, template_kind=${source.template_kind}):
- ID: ${source.id}
- Title: ${source.title}
- Target audience: ${source.target_audience ?? "(unspecified)"}
- Brief / angle: ${source.brief ?? "(unspecified)"}
- Template data:
${JSON.stringify(source.template_data, null, 2)}
- Meta primary text: ${source.meta_primary_text ?? "(none)"}

The renderer matches templates on template_kind. Each variation MUST
return template_data in the exact same shape as source (same keys,
same nested structure). For pov_timeline, that means
{ eyebrow, headline, rows: [{label, quote, stage}], tagline, domain, cta }.
For stat_card: { eyebrow, hero_stat, hero_label, supporting?, tagline, domain, cta }.
For quote_card: { eyebrow, quote, attribution_name, attribution_role, attribution_handle?, tagline, domain, cta }.

Stage values for pov_timeline rows: good, warning, alert, danger, fail.
Keep domain = "${(source.template_data?.domain as string) ?? "facefwd.ai"}".

PRODUCE EXACTLY ${count} VARIATIONS. Output JSON only:
{
  "variations": [
    {
      "title": "short label ≤60 chars",
      "template_data": { /* same shape as source */ },
      "meta_primary_text": "1-3 line social caption",
      "rationale": "one-line why this variation tests something new"
    }
  ]
}`;
  }

  // static_image without template_kind (Gemini text-to-image path)
  return `SOURCE AD (static_image, Gemini text-to-image):
- ID: ${source.id}
- Title: ${source.title}
- Target audience: ${source.target_audience ?? "(unspecified)"}
- Brief / angle: ${source.brief ?? "(unspecified)"}
- Image prompt (creative_spec): ${source.creative_spec ?? "(none)"}
- Headline overlay: ${source.headline_overlay ?? source.headline_text ?? "(none)"}
- CTA: ${source.cta_text ?? "(none)"}
- Meta primary text: ${source.meta_primary_text ?? "(none)"}

PRODUCE EXACTLY ${count} VARIATIONS. Output JSON only:
{
  "variations": [
    {
      "title": "short label ≤60 chars",
      "creative_spec": "fresh image prompt, same angle, scroll-stopping",
      "headline_overlay": "short overlay text ≤8 words",
      "meta_primary_text": "1-3 line social caption",
      "cta_text": "button text",
      "rationale": "one-line why this variation tests something new"
    }
  ]
}`;
}

// ─── Claude call ────────────────────────────────────────────────────

interface ClaudeMessage { role: "user"; content: string }

async function callClaude(system: string, userPrompt: string): Promise<string> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not configured");

  const body = {
    model: ANTHROPIC_MODEL,
    max_tokens: 4096,
    system,
    messages: [{ role: "user", content: userPrompt }] as ClaudeMessage[],
  };

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`anthropic_${resp.status}: ${txt.slice(0, 500)}`);
  }
  const data = await resp.json();
  const text = data?.content?.[0]?.text;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("anthropic_empty_response");
  }
  return text;
}

// Strip optional ```json fences, find the outermost { ... }, parse.
// Claude is told JSON-only but occasionally wraps in fences anyway.
function parseClaudeJson(raw: string): { variations: unknown[] } {
  let s = raw.trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  }
  const firstBrace = s.indexOf("{");
  const lastBrace = s.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("claude_response_no_json");
  }
  const slice = s.slice(firstBrace, lastBrace + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch (err) {
    throw new Error(`claude_response_not_json: ${err instanceof Error ? err.message : String(err)}`);
  }
  const vars = (parsed as { variations?: unknown[] })?.variations;
  if (!Array.isArray(vars)) throw new Error("claude_response_missing_variations_array");
  return { variations: vars };
}

// ─── Insert variations as new ad_backlog rows ───────────────────────

interface NewRowBase {
  title: string;
  brief: string;
  target_audience: string | null;
  ad_format: "video" | "static_image";
  aspect_ratio: string | null;
  twin_id: string | null;
  avatar_id: string | null;
  scene_image_id: string | null;
  scene_image_url: string | null;
  template_kind: string | null;
  template_data: Record<string, unknown> | null;
  source: "variant";
  generation_status: "planned";
  status: "planned";
  cta_text: string | null;
  lipsync_script: string | null;
  headline_text: string | null;
  headline_overlay: string | null;
  headline_duration_seconds: number | null;
  headline_style_id: string | null;
  creative_spec: string | null;
  meta_primary_text: string | null;
  meta_destination_url: string | null;
  meta_link_description: string | null;
  generation_error: null;
  final_video_url: null;
  final_image_url: null;
}

function buildVariationRow(
  source: SourceRow,
  variation: Record<string, unknown>,
): NewRowBase {
  const baseTitle = typeof variation.title === "string" && variation.title.trim().length > 0
    ? variation.title.trim().slice(0, 200)
    : `Variation of ${source.title}`;
  const rationale = typeof variation.rationale === "string" ? variation.rationale.trim() : "";
  const brief = `Variation of ad #${source.id} (${source.title}). ${rationale}`.trim();

  const base: NewRowBase = {
    title: baseTitle,
    brief,
    target_audience: source.target_audience,
    ad_format: source.ad_format,
    aspect_ratio: source.aspect_ratio,
    twin_id: source.twin_id,
    avatar_id: source.avatar_id,
    scene_image_id: source.scene_image_id,
    scene_image_url: source.scene_image_url,
    template_kind: source.template_kind,
    template_data: null,
    source: "variant",
    generation_status: "planned",
    status: "planned",
    cta_text: source.cta_text,
    lipsync_script: null,
    headline_text: source.headline_text,
    headline_overlay: source.headline_overlay,
    headline_duration_seconds: source.headline_duration_seconds,
    headline_style_id: source.headline_style_id,
    creative_spec: source.creative_spec,
    meta_primary_text: null,
    meta_destination_url: source.meta_destination_url,
    meta_link_description: source.meta_link_description,
    generation_error: null,
    final_video_url: null,
    final_image_url: null,
  };

  if (source.ad_format === "video") {
    if (typeof variation.lipsync_script === "string") base.lipsync_script = variation.lipsync_script;
    if (typeof variation.headline_text === "string") base.headline_text = variation.headline_text;
    if (typeof variation.meta_primary_text === "string") base.meta_primary_text = variation.meta_primary_text;
    if (typeof variation.cta_text === "string") base.cta_text = variation.cta_text;
    return base;
  }

  // static_image
  if (source.template_kind) {
    if (variation.template_data && typeof variation.template_data === "object") {
      base.template_data = variation.template_data as Record<string, unknown>;
    } else {
      base.template_data = source.template_data;
    }
    if (typeof variation.meta_primary_text === "string") base.meta_primary_text = variation.meta_primary_text;
    return base;
  }

  // Gemini text-to-image static
  if (typeof variation.creative_spec === "string") base.creative_spec = variation.creative_spec;
  if (typeof variation.headline_overlay === "string") base.headline_overlay = variation.headline_overlay;
  if (typeof variation.meta_primary_text === "string") base.meta_primary_text = variation.meta_primary_text;
  if (typeof variation.cta_text === "string") base.cta_text = variation.cta_text;
  return base;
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

  const authOut = await authenticate(req, supabase);
  if (authOut instanceof Response) return authOut;
  const { actor_email } = authOut;

  let body: { source_ad_backlog_id?: number; count?: number } = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }

  const sourceId = body.source_ad_backlog_id;
  const count = body.count;
  if (typeof sourceId !== "number" || !Number.isFinite(sourceId)) {
    return json(400, { success: false, error: "source_ad_backlog_id required (number)" });
  }
  if (typeof count !== "number" || !Number.isFinite(count) || count < MIN_COUNT || count > MAX_COUNT) {
    return json(400, { success: false, error: `count must be ${MIN_COUNT}-${MAX_COUNT}` });
  }

  const { data: row, error: readErr } = await supabase
    .from("ad_backlog")
    .select(
      "id, external_ref, title, brief, target_audience, ad_format, template_kind, template_data, twin_id, avatar_id, scene_image_id, scene_image_url, aspect_ratio, lipsync_script, headline_text, headline_overlay, headline_duration_seconds, headline_style_id, cta_text, creative_spec, meta_primary_text, meta_destination_url, meta_link_description",
    )
    .eq("id", sourceId)
    .maybeSingle();
  if (readErr) return json(500, { success: false, error: `source_read_failed: ${readErr.message}` });
  if (!row) return json(404, { success: false, error: "source ad not found" });

  const source = row as SourceRow;

  const userPrompt = buildUserPrompt(source, count);
  let claudeText: string;
  try {
    claudeText = await callClaude(PAID_ADS_SYSTEM_PROMPT, userPrompt);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} claude_call_failed:`, msg);
    return json(502, { success: false, error: `claude_call_failed: ${msg}` });
  }

  let variations: unknown[];
  try {
    ({ variations } = parseClaudeJson(claudeText));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} parse_failed:`, msg, "raw:", claudeText.slice(0, 800));
    return json(502, { success: false, error: `parse_failed: ${msg}` });
  }

  if (variations.length === 0) {
    return json(502, { success: false, error: "claude_returned_zero_variations" });
  }

  // Trim to requested count if Claude over-shoots; warn if under.
  const trimmed = variations.slice(0, count);
  const toInsert = trimmed
    .filter((v) => v && typeof v === "object")
    .map((v) => buildVariationRow(source, v as Record<string, unknown>));

  if (toInsert.length === 0) {
    return json(502, { success: false, error: "no_valid_variation_objects" });
  }

  const { data: inserted, error: insertErr } = await supabase
    .from("ad_backlog")
    .insert(toInsert)
    .select("id, title");
  if (insertErr) {
    console.error(`${LOG} insert_failed:`, insertErr.message);
    return json(500, { success: false, error: `insert_failed: ${insertErr.message}` });
  }

  console.log(
    `${LOG} SUCCESS source=${source.id} requested=${count} returned=${variations.length} inserted=${inserted?.length ?? 0} actor=${actor_email}`,
  );
  return json(200, {
    success: true,
    source_ad_backlog_id: source.id,
    requested_count: count,
    returned_count: variations.length,
    inserted_count: inserted?.length ?? 0,
    inserted: inserted ?? [],
    actor_email,
  });
});
