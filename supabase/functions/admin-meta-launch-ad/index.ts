// admin-meta-launch-ad — Phase 3c of the FaceFWD Meta Ads pipeline.
//
// Takes a completed ad_backlog row + a chosen Meta Ad Set and launches a new
// ad on Meta in PAUSED state. Status is HARDCODED to "PAUSED" at the call
// site — never read from the request payload.
//
// Flow:
//   1. Auth (admin JWT + email allowlist OR x-cron-secret for testing).
//   2. Read & validate the ad_backlog row (generation_status='completed',
//      status='planned', non-null https final_video_url).
//   3. Upload video to Meta via `/act_{id}/advideos` with {file_url,name}.
//   4. Poll `/{video_id}?fields=status` until video_status='ready' (max 5min).
//   5. Create ad creative via `/act_{id}/adcreatives`.
//   6. Create ad via `/act_{id}/ads` with status="PAUSED" (hardcoded).
//   7. Update ad_backlog: status='live', launched_ad_id, launched_at.
//   8. Write single meta_actions_log row for the whole operation.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createMetaClient, MetaApiError, MetaUsageCeilingReached } from "../_shared/meta_client.ts";
import { resolveMetaCredentials } from "../_shared/meta-credentials.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name, x-cron-secret",
};

const LOG = "[admin-meta-launch-ad]";

const VIDEO_POLL_INTERVAL_MS = 5_000;
const VIDEO_POLL_MAX_ATTEMPTS = 60; // 5 minutes
const ALLOWED_CTA = [
  "LEARN_MORE",
  "SIGN_UP",
  "GET_STARTED",
  "DOWNLOAD",
  "APPLY_NOW",
  "SUBSCRIBE",
  "SHOP_NOW",
  "BOOK_TRAVEL",
  "CONTACT_US",
] as const;
type CtaType = (typeof ALLOWED_CTA)[number];

interface RequestBody {
  ad_backlog_id?: number;
  ad_set_id?: string;
  // All of these fall back to the ad_backlog row when omitted:
  destination_url?: string;   // → meta_destination_url
  primary_text?: string;      // → meta_primary_text
  headline?: string;          // → headline_text (truncated to 40)
  link_description?: string;  // → meta_link_description
  cta_type?: string;          // → cta_text
  ad_name_override?: string;  // → title
}

// Meta's hard max for primary_text on video ads. 125 chars is a UX visibility
// recommendation, but the API accepts much more. Truncate silently above 1000.
const PRIMARY_TEXT_HARD_MAX = 1000;
const HEADLINE_MAX = 40;

interface AuthResult {
  actor_email: string;
  user_id: string | null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function authenticate(
  req: Request,
  supabase: SupabaseClient,
): Promise<AuthResult | Response> {
  const cronSecret = Deno.env.get("CRON_SECRET");
  const cronHeader = req.headers.get("x-cron-secret");
  if (cronSecret && cronHeader && cronHeader === cronSecret) {
    console.log(`${LOG} auth: cron path`);
    return { actor_email: "system@cron", user_id: null };
  }
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const jwt = authHeader.slice(7).trim();
    if (jwt) {
      const { data: userData, error: uErr } = await supabase.auth.getUser(jwt);
      if (!uErr && userData?.user?.id) {
        const email = userData.user.email?.toLowerCase() ?? "";
        if (email) {
          const { data: allowed } = await supabase
            .rpc("is_ads_authorized", { p_email: email });
          if (allowed) {
            console.log(`${LOG} auth: admin-ads user=${userData.user.id} email=${email}`);
            return { actor_email: email, user_id: userData.user.id };
          }
          console.warn(`${LOG} auth: rejected (email=${email} not authorized via is_ads_authorized)`);
        }
      }
    }
  }
  console.warn(`${LOG} auth: rejected`);
  return json(401, { success: false, error: "unauthorized" });
}

async function writeAuditLog(
  supabase: SupabaseClient,
  row: {
    actor_email: string;
    action_type: "launch";
    ad_id: string | null;
    request_payload: unknown;
    response: unknown;
    status_code: number;
  },
): Promise<void> {
  const { error } = await supabase.from("meta_actions_log").insert(row);
  if (error) {
    console.error(`${LOG} audit log insert failed (non-fatal):`, error.message);
  } else {
    console.log(`${LOG} audit log written action=${row.action_type} ad_id=${row.ad_id ?? "-"} status=${row.status_code}`);
  }
}

function isHttpsUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function markBacklogError(
  supabase: SupabaseClient,
  id: number,
  msg: string,
): Promise<void> {
  // Preserve generation_status='completed' and status='planned' so the admin
  // can retry the launch. Only update generation_error for visibility.
  const truncated = msg.length > 500 ? `${msg.slice(0, 500)}…` : msg;
  const { error } = await supabase
    .from("ad_backlog")
    .update({ generation_error: truncated })
    .eq("id", id);
  if (error) {
    console.error(`${LOG} failed to stamp backlog error (non-fatal):`, error.message);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  console.log(`${LOG} start method=${req.method}`);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // 1. Auth
  const authResult = await authenticate(req, supabase);
  if (authResult instanceof Response) return authResult;
  const { actor_email } = authResult;

  // 2. Body
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }

  if (typeof body.ad_backlog_id !== "number" || !Number.isFinite(body.ad_backlog_id)) {
    return json(400, { success: false, error: "ad_backlog_id required (number)" });
  }
  if (!body.ad_set_id || typeof body.ad_set_id !== "string" || body.ad_set_id.trim().length === 0) {
    return json(400, { success: false, error: "ad_set_id required (string)" });
  }
  const adBacklogId = body.ad_backlog_id;
  const adSetId = body.ad_set_id.trim();
  const adNameOverride = typeof body.ad_name_override === "string"
    ? body.ad_name_override.trim()
    : "";

  console.log(`${LOG} pre-checks actor=${actor_email} ad_backlog_id=${adBacklogId} ad_set_id=${adSetId}`);

  // 3. Read ad_backlog row
  const { data: rowData, error: readErr } = await supabase
    .from("ad_backlog")
    .select(
      "id, title, cta_text, headline_text, status, generation_status, ad_format, final_video_url, final_image_url, scene_image_url, meta_primary_text, meta_destination_url, meta_link_description",
    )
    .eq("id", adBacklogId)
    .maybeSingle();
  if (readErr) {
    console.error(`${LOG} backlog read failed:`, readErr.message);
    return json(500, { success: false, error: `backlog_read_failed: ${readErr.message}` });
  }
  if (!rowData) {
    return json(404, { success: false, error: "ad_backlog row not found" });
  }
  const row = rowData as {
    id: number;
    title: string;
    cta_text: string | null;
    headline_text: string | null;
    status: string;
    generation_status: string;
    ad_format: "video" | "static_image" | null;
    final_video_url: string | null;
    final_image_url: string | null;
    scene_image_url: string | null;
    meta_primary_text: string | null;
    meta_destination_url: string | null;
    meta_link_description: string | null;
  };
  // Default to "video" for legacy rows where ad_format is null (rolled in by
  // the static-image migration with default 'video', so this is just a belt).
  const adFormat: "video" | "static_image" = row.ad_format ?? "video";

  // 3a. Resolve effective values (body overrides → row fallback).
  const effectiveDestinationUrlRaw =
    (typeof body.destination_url === "string" && body.destination_url.trim().length > 0
      ? body.destination_url
      : row.meta_destination_url) ?? "";
  const effectiveDestinationUrl = effectiveDestinationUrlRaw.trim();

  const primaryTextSource =
    typeof body.primary_text === "string" && body.primary_text.length > 0
      ? body.primary_text
      : (row.meta_primary_text ?? "");
  let effectivePrimaryText = primaryTextSource;
  if (effectivePrimaryText.length > PRIMARY_TEXT_HARD_MAX) {
    console.warn(
      `${LOG} primary_text exceeded ${PRIMARY_TEXT_HARD_MAX} chars (got ${effectivePrimaryText.length}); truncating`,
    );
    effectivePrimaryText = effectivePrimaryText.slice(0, PRIMARY_TEXT_HARD_MAX);
  }

  const headlineSource =
    typeof body.headline === "string" && body.headline.length > 0
      ? body.headline
      : (row.headline_text ?? "");
  const effectiveHeadline = headlineSource.slice(0, HEADLINE_MAX);
  if (headlineSource.length > HEADLINE_MAX) {
    console.log(
      `${LOG} headline truncated from ${headlineSource.length} to ${HEADLINE_MAX} chars: "${headlineSource}" → "${effectiveHeadline}"`,
    );
  }

  const linkDescriptionSource =
    typeof body.link_description === "string" && body.link_description.length > 0
      ? body.link_description
      : (row.meta_link_description ?? "");
  const effectiveLinkDescription = linkDescriptionSource.trim();

  const ctaRaw =
    (typeof body.cta_type === "string" && body.cta_type.length > 0
      ? body.cta_type
      : (row.cta_text ?? "LEARN_MORE")).toUpperCase();
  const effectiveCta = ctaRaw.length === 0 ? "LEARN_MORE" : ctaRaw;

  // Validations on resolved values.
  if (!effectiveDestinationUrl || !isHttpsUrl(effectiveDestinationUrl)) {
    await markBacklogError(
      supabase,
      adBacklogId,
      "missing_or_invalid_destination_url",
    );
    return json(400, {
      success: false,
      error: "missing_or_invalid_destination_url",
      details: { destination_url: effectiveDestinationUrl || null },
    });
  }

  // Auto-correct destination URLs with multiple literal `?` separators
  // before parsing. Defends against legacy malformed values in ad_backlog
  // (e.g. `?utm_x=y?ad_id=5`) that pre-date the AdminAds form-side fix.
  // Splitting on `?` and joining the trailing segments with `&` rewrites
  // to the user's intent. Without this, `new URL()` parses successfully
  // but treats `reveal_v1?ad_id=5` as the literal value of utm_content,
  // which breaks the landing page's variant resolver.
  const normalizedDestinationUrl = (() => {
    const trimmed = effectiveDestinationUrl.trim();
    if (!trimmed) return trimmed;
    const [path, ...queryParts] = trimmed.split("?");
    if (queryParts.length === 0) return trimmed;
    return `${path}?${queryParts.join("&")}`;
  })();

  // Append ad_id to the destination URL so the landing page can load the
  // exact video the user just clicked from in Meta. ProfessionLanding reads
  // ?ad_id= and fetches final_video_url via the public-ad-video edge fn to
  // tighten the ad→page creative match (first-3s scroll-stop carries over
  // into first-3s of the landing). Existing query params (utm_source, etc.)
  // survive via URL.searchParams.
  let destinationUrlWithAdId = normalizedDestinationUrl;
  try {
    const url = new URL(normalizedDestinationUrl);
    url.searchParams.set("ad_id", String(adBacklogId));
    destinationUrlWithAdId = url.toString();
  } catch (err) {
    console.warn(
      `${LOG} could not append ad_id to destination (URL parse failed): ${
        err instanceof Error ? err.message : String(err)
      }. Falling back to the raw URL.`,
    );
  }
  if (!ALLOWED_CTA.includes(effectiveCta as CtaType)) {
    return json(400, {
      success: false,
      error: "invalid_cta_type",
      details: { cta_type: effectiveCta, allowed: ALLOWED_CTA },
    });
  }
  const ctaType = effectiveCta as CtaType;

  // 4. Guards — asset must be ready.
  //
  //   Video format: generation_status must be 'completed' (the scene+lipsync
  //     +subtitle pipeline finished) and final_video_url must be https.
  //   Static image format: final_image_url must be set + https. We don't
  //     gate on generation_status because static images are uploaded by the
  //     admin out-of-band; generation_status stays 'planned' for them.
  if (adFormat === "video") {
    if (row.generation_status !== "completed") {
      return json(400, {
        success: false,
        error: `generation_status must be 'completed' (got '${row.generation_status}')`,
      });
    }
    if (!row.final_video_url || !isHttpsUrl(row.final_video_url)) {
      return json(400, {
        success: false,
        error: "ad_backlog.final_video_url is missing or not an https URL",
      });
    }
  } else {
    // static_image
    if (!row.final_image_url || !isHttpsUrl(row.final_image_url)) {
      return json(400, {
        success: false,
        error: "ad_backlog.final_image_url is missing or not an https URL",
      });
    }
  }

  // 5. Already-launched guard
  if (row.status === "live") {
    return json(409, {
      success: false,
      error: "already_launched",
      launched_ad_id_hint: adBacklogId,
    });
  }
  if (row.status !== "planned") {
    return json(400, {
      success: false,
      error: `ad_backlog.status must be 'planned' to launch (got '${row.status}')`,
    });
  }

  const adName = adNameOverride || row.title || `ad-backlog-${adBacklogId}`;

  // 6. Meta client setup — token + ad account from the authed admin's
  // connected Meta Ads account (with env-var fallback). page_id stays env
  // for now since the launch flow has its own Page selection separately.
  const pageId = Deno.env.get("META_PAGE_ID");
  if (!pageId) {
    const msg = "missing META_PAGE_ID";
    console.error(`${LOG} ${msg}`);
    return json(500, { success: false, error: msg });
  }
  let creds;
  try {
    creds = await resolveMetaCredentials(supabase, authResult.user_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} ${msg}`);
    return json(500, { success: false, error: msg });
  }
  const meta = createMetaClient({
    accessToken: creds.accessToken,
    adAccountId: creds.adAccountId,
    pageId,
  });
  // createMetaClient normalizes adAccountId with the act_ prefix.
  const adAcct = meta.adAccountId;

  // Instagram actor — included on every creative. If env is missing, log a
  // warning and proceed; Meta falls back to the Page's linked IG account.
  const instagramActorId = Deno.env.get("META_INSTAGRAM_ACTOR_ID") ?? "";
  if (!instagramActorId) {
    console.warn(
      `${LOG} META_INSTAGRAM_ACTOR_ID not set — proceeding without instagram_actor_id (Meta will fall back to the Page's linked IG account)`,
    );
  }

  const requestPayloadForAudit: Record<string, unknown> = {
    ad_backlog_id: adBacklogId,
    ad_set_id: adSetId,
    destination_url: destinationUrlWithAdId,
    primary_text: effectivePrimaryText,
    headline: effectiveHeadline,
    link_description: effectiveLinkDescription || null,
    cta_type: ctaType,
    ad_name: adName,
    instagram_actor_id: instagramActorId || null,
  };

  // Helper: on any Meta failure, stamp backlog with a short error and audit-log.
  const failWith = async (
    status: number,
    shortError: string,
    details: unknown,
    metaStatusCode: number,
  ): Promise<Response> => {
    await markBacklogError(supabase, adBacklogId, shortError);
    await writeAuditLog(supabase, {
      actor_email,
      action_type: "launch",
      ad_id: null,
      request_payload: requestPayloadForAudit,
      response: { error: shortError, details },
      status_code: metaStatusCode,
    });
    return json(status, { success: false, error: shortError, details });
  };

  // 7-8. Asset upload — branches on ad_format.
  //
  //   Video: upload via /advideos (file_url), then poll until video_status=ready.
  //   Static image: download bytes from final_image_url, multipart-upload to
  //     /adimages, capture image_hash. No polling — adimages is synchronous.
  let videoId: string | null = null;
  let imageHash: string | null = null;

  if (adFormat === "video") {
    // 7. Step 1 — upload video to Meta (non-chunked, file_url).
    try {
      console.log(`${LOG} step1 advideos POST file_url=${row.final_video_url}`);
      const uploadResp = await meta.post<{ id?: string; success?: boolean }>(
        `/${adAcct}/advideos`,
        { file_url: row.final_video_url, name: adName },
      );
      if (!uploadResp || typeof uploadResp.id !== "string" || uploadResp.id.length === 0) {
        return await failWith(
          502,
          "meta_advideos_missing_id",
          { response: uploadResp },
          502,
        );
      }
      videoId = uploadResp.id;
      console.log(`${LOG} step1 ok videoId=${videoId}`);
      requestPayloadForAudit.video_id = videoId;
    } catch (err) {
      if (err instanceof MetaUsageCeilingReached) {
        return await failWith(
          503,
          "meta_usage_ceiling_reached",
          { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
          503,
        );
      }
      if (err instanceof MetaApiError) {
        const code = err.status || (err.isTransient ? 502 : 400);
        return await failWith(code, `meta_advideos_failed: ${err.message}`, err.body, code);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return await failWith(500, `meta_advideos_unexpected: ${msg}`, null, 500);
    }

    // 8. Step 2 — poll video processing status.
    let videoReady = false;
    let lastVideoStatus = "";
    for (let attempt = 1; attempt <= VIDEO_POLL_MAX_ATTEMPTS; attempt += 1) {
      try {
        const poll = await meta.get<{ status?: { video_status?: string } }>(
          `/${videoId}`,
          { fields: "status" },
        );
        const vs = poll?.status?.video_status ?? "";
        lastVideoStatus = vs;
        console.log(`${LOG} step2 poll attempt=${attempt}/${VIDEO_POLL_MAX_ATTEMPTS} video_status=${vs}`);
        if (vs === "ready") {
          videoReady = true;
          break;
        }
        if (vs === "error") {
          return await failWith(
            502,
            "meta_video_processing_error",
            { video_id: videoId, video_status: vs, attempts: attempt },
            502,
          );
        }
      } catch (err) {
        if (err instanceof MetaUsageCeilingReached) {
          return await failWith(
            503,
            "meta_usage_ceiling_reached",
            { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
            503,
          );
        }
        if (err instanceof MetaApiError) {
          // Transient GET errors during polling — log & continue to next attempt.
          console.warn(`${LOG} step2 poll error attempt=${attempt} status=${err.status} msg=${err.message}`);
          if (!err.isTransient) {
            const code = err.status || 400;
            return await failWith(code, `meta_video_poll_failed: ${err.message}`, err.body, code);
          }
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`${LOG} step2 poll unexpected attempt=${attempt}:`, msg);
        }
      }
      if (attempt < VIDEO_POLL_MAX_ATTEMPTS) {
        await sleep(VIDEO_POLL_INTERVAL_MS);
      }
    }
    if (!videoReady) {
      return await failWith(
        504,
        "meta_video_processing_timeout",
        { video_id: videoId, last_video_status: lastVideoStatus, max_attempts: VIDEO_POLL_MAX_ATTEMPTS },
        504,
      );
    }
  } else {
    // 7-static. Download image bytes from final_image_url and upload to /adimages.
    //
    //   Meta's `/act_{id}/adimages` doesn't accept a remote URL the way
    //   /advideos does — it requires either base64 `bytes` or a multipart
    //   file. We use multipart via the meta client's postForm helper. The
    //   response shape is { images: { <basename>: { hash, url } } } — we
    //   take the first entry's hash regardless of the key name.
    let imageBlob: Blob;
    let filenameForUpload = "creative.png";
    try {
      const imgResp = await fetch(row.final_image_url!);
      if (!imgResp.ok) {
        return await failWith(
          502,
          "ad_image_fetch_failed",
          { image_url: row.final_image_url, status: imgResp.status, statusText: imgResp.statusText },
          502,
        );
      }
      imageBlob = await imgResp.blob();
      try {
        const u = new URL(row.final_image_url!);
        const last = u.pathname.split("/").pop();
        if (last && /\.(png|jpe?g|webp)$/i.test(last)) {
          filenameForUpload = last;
        }
      } catch {
        // Use default filename.
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return await failWith(502, `ad_image_fetch_unexpected: ${msg}`, null, 502);
    }

    try {
      const form = new FormData();
      form.append("filename", new File([imageBlob], filenameForUpload, { type: imageBlob.type || "image/png" }));
      console.log(`${LOG} step1 adimages POST filename=${filenameForUpload} size=${imageBlob.size}`);
      const uploadResp = await meta.postForm<{ images?: Record<string, { hash?: string; url?: string }> }>(
        `/${adAcct}/adimages`,
        form,
      );
      const firstKey = uploadResp?.images ? Object.keys(uploadResp.images)[0] : null;
      const hash = firstKey ? uploadResp.images?.[firstKey]?.hash : null;
      if (!hash || typeof hash !== "string") {
        return await failWith(
          502,
          "meta_adimages_missing_hash",
          { response: uploadResp },
          502,
        );
      }
      imageHash = hash;
      console.log(`${LOG} step1 ok imageHash=${imageHash}`);
      requestPayloadForAudit.image_hash = imageHash;
    } catch (err) {
      if (err instanceof MetaUsageCeilingReached) {
        return await failWith(
          503,
          "meta_usage_ceiling_reached",
          { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
          503,
        );
      }
      if (err instanceof MetaApiError) {
        const code = err.status || (err.isTransient ? 502 : 400);
        return await failWith(code, `meta_adimages_failed: ${err.message}`, err.body, code);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return await failWith(500, `meta_adimages_unexpected: ${msg}`, null, 500);
    }
  }

  // 9. Step 3 — create ad creative.
  //   For video: object_story_spec.video_data with video_id (+ optional thumbnail).
  //   For static_image: object_story_spec.link_data with image_hash. The
  //     headline maps to link_data.name (rather than video_data.title) — a
  //     Meta API quirk, not a typo.
  let creativeId: string;
  try {
    const objectStorySpec: Record<string, unknown> = { page_id: pageId };

    if (videoId) {
      const videoData: Record<string, unknown> = {
        video_id: videoId,
        title: effectiveHeadline, // Meta's "headline" field — shown near CTA.
        message: effectivePrimaryText, // Primary text above video.
        call_to_action: {
          type: ctaType,
          value: { link: destinationUrlWithAdId },
        },
      };
      if (row.scene_image_url && row.scene_image_url.length > 0) {
        videoData.image_url = row.scene_image_url; // thumbnail — recommended, not required.
      }
      if (effectiveLinkDescription.length > 0) {
        videoData.link_description = effectiveLinkDescription;
      }
      objectStorySpec.video_data = videoData;
    } else if (imageHash) {
      const linkData: Record<string, unknown> = {
        image_hash: imageHash,
        link: destinationUrlWithAdId,
        message: effectivePrimaryText,
        name: effectiveHeadline,
        call_to_action: {
          type: ctaType,
          value: { link: destinationUrlWithAdId },
        },
      };
      if (effectiveLinkDescription.length > 0) {
        linkData.description = effectiveLinkDescription;
      }
      objectStorySpec.link_data = linkData;
    } else {
      // Should be unreachable — adFormat branch above sets exactly one.
      return await failWith(500, "creative_asset_missing", { adFormat }, 500);
    }

    if (instagramActorId.length > 0) {
      // Field renamed in Graph API v21+: `instagram_actor_id` → `instagram_user_id`.
      // Sending the old name against v23 returns Meta error #100
      // "must be a valid Instagram account id" even when the ID and asset
      // assignments are correct (verified via admin-ads-meta-diagnose).
      objectStorySpec.instagram_user_id = instagramActorId;
    }

    const creativePayload: Record<string, unknown> = {
      name: `${adName} creative`,
      object_story_spec: objectStorySpec,
    };
    console.log(`${LOG} step3 adcreatives POST`);
    const creativeResp = await meta.post<{ id?: string }>(
      `/${adAcct}/adcreatives`,
      creativePayload,
    );
    if (!creativeResp || typeof creativeResp.id !== "string" || creativeResp.id.length === 0) {
      return await failWith(
        502,
        "meta_adcreatives_missing_id",
        { response: creativeResp },
        502,
      );
    }
    creativeId = creativeResp.id;
    console.log(`${LOG} step3 ok creativeId=${creativeId}`);
    requestPayloadForAudit.creative_id = creativeId;
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      return await failWith(
        503,
        "meta_usage_ceiling_reached",
        { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
        503,
      );
    }
    if (err instanceof MetaApiError) {
      const code = err.status || (err.isTransient ? 502 : 400);
      return await failWith(code, `meta_adcreatives_failed: ${err.message}`, err.body, code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return await failWith(500, `meta_adcreatives_unexpected: ${msg}`, null, 500);
  }

  // 10. Step 4 — create ad (status HARDCODED to "PAUSED").
  let adId: string;
  try {
    const adPayload = {
      name: adName,
      adset_id: adSetId,
      creative: { creative_id: creativeId },
      status: "PAUSED", // hardcoded — never read from request body.
    };
    console.log(`${LOG} step4 ads POST adset_id=${adSetId} status=PAUSED`);
    const adResp = await meta.post<{ id?: string }>(`/${adAcct}/ads`, adPayload);
    if (!adResp || typeof adResp.id !== "string" || adResp.id.length === 0) {
      return await failWith(
        502,
        "meta_ads_missing_id",
        { response: adResp },
        502,
      );
    }
    adId = adResp.id;
    console.log(`${LOG} step4 ok adId=${adId}`);
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      return await failWith(
        503,
        "meta_usage_ceiling_reached",
        { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
        503,
      );
    }
    if (err instanceof MetaApiError) {
      const code = err.status || (err.isTransient ? 502 : 400);
      return await failWith(code, `meta_ads_failed: ${err.message}`, err.body, code);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return await failWith(500, `meta_ads_unexpected: ${msg}`, null, 500);
  }

  // 11. Update ad_backlog row — status='live', launched_ad_id, launched_at.
  const launchedAt = new Date().toISOString();
  const { error: updErr } = await supabase
    .from("ad_backlog")
    .update({
      status: "live",
      launched_ad_id: adId,
      launched_at: launchedAt,
      generation_error: null,
    })
    .eq("id", adBacklogId);
  if (updErr) {
    // The Meta side already succeeded. Surface the update error in response
    // but don't treat the whole launch as failed — the ad exists in Meta.
    console.error(`${LOG} backlog update failed (non-fatal):`, updErr.message);
    await writeAuditLog(supabase, {
      actor_email,
      action_type: "launch",
      ad_id: adId,
      request_payload: requestPayloadForAudit,
      response: {
        ad_id: adId,
        creative_id: creativeId,
        video_id: videoId,
        backlog_update_error: updErr.message,
      },
      status_code: 200,
    });
    return json(200, {
      success: true,
      ad_backlog_id: adBacklogId,
      ad_id: adId,
      creative_id: creativeId,
      video_id: videoId,
      actor_email,
      warning: `backlog_update_failed: ${updErr.message}`,
      launched: {
        ad_set_id: adSetId,
        destination_url: destinationUrlWithAdId,
        primary_text: effectivePrimaryText,
        headline: effectiveHeadline,
        cta_type: ctaType,
        instagram_actor_id: instagramActorId || null,
      },
    });
  }

  // 12. Audit log.
  await writeAuditLog(supabase, {
    actor_email,
    action_type: "launch",
    ad_id: adId,
    request_payload: requestPayloadForAudit,
    response: {
      ad_id: adId,
      creative_id: creativeId,
      video_id: videoId,
    },
    status_code: 200,
  });

  console.log(`${LOG} SUCCESS ad_backlog_id=${adBacklogId} ad_id=${adId} actor=${actor_email}`);
  return json(200, {
    success: true,
    ad_backlog_id: adBacklogId,
    ad_id: adId,
    creative_id: creativeId,
    video_id: videoId,
    actor_email,
    launched: {
      ad_set_id: adSetId,
      destination_url: effectiveDestinationUrl,
      primary_text: effectivePrimaryText,
      headline: effectiveHeadline,
      cta_type: ctaType,
      instagram_actor_id: instagramActorId || null,
    },
  });
});
