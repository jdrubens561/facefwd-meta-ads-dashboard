// admin-ads-generate-video — Phase 3b of the FaceFWD Meta Ads Dashboard.
//
// Kicks off the full generation pipeline for a single ad_backlog row:
//   1) Scene image (sync, nano-banana-pro) — unless already present.
//   2) Lipsync video (async) — job ID returned, completion handled by
//      check-scene-lipsync-job-status which reads `admin_ads_callback` on
//      the scene_lipsync_jobs row and POSTs to admin-ads-finalize-video.
//
// Auth: admin JWT + email allowlist (mirrors admin-meta-mutate).

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name, x-cron-secret",
};

const LOG = "[admin-ads-generate-video]";
// Admin user_id (profiles.id for jonathan@facefwd.ai). Downstream generation
// functions require a userId, so internal calls use this.
const ADMIN_USER_ID = "1256ee53-ae7b-4615-b7a0-1658edf3aa6e";

type AspectRatio = "9:16" | "1:1" | "4:3" | "16:9";
type GenerationStatus =
  | "planned"
  | "generating_scene"
  | "generating_lipsync"
  | "generating_subtitles"
  | "completed"
  | "failed";

interface RequestBody {
  ad_backlog_id?: number;
  scene_prompt_override?: string;
  regenerate_scene?: boolean;
}

interface AuthResult {
  actor_email: string;
}

interface AdBacklogRow {
  id: number;
  title: string | null;
  cta_text: string | null;
  creative_spec: string | null;
  twin_id: string | null;
  avatar_id: string | null;
  lipsync_script: string | null;
  scene_image_id: string | null;
  scene_image_url: string | null;
  aspect_ratio: AspectRatio | null;
  generation_status: GenerationStatus | null;
  lipsync_job_id: string | null;
  headline_text: string | null;
  headline_duration_seconds: number | null;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function truncateErr(s: string, max = 500): string {
  return s.length <= max ? s : s.slice(0, max);
}

async function authenticate(
  req: Request,
  supabase: SupabaseClient,
): Promise<AuthResult | Response> {
  // Server-to-server (cron / ops-dispatcher) auth: a shared secret, mirroring the
  // admin-meta-* functions. Lets internal callers invoke this with the service-role
  // key as the gateway bearer + x-cron-secret as the function credential.
  const cronSecret = Deno.env.get("CRON_SECRET");
  const cronHeader = req.headers.get("x-cron-secret");
  if (cronSecret && cronHeader && cronHeader === cronSecret) {
    console.log(`${LOG} auth: cron path`);
    return { actor_email: "system@cron" };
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
            return { actor_email: email };
          }
          console.warn(`${LOG} auth: rejected (email=${email} not authorized via is_ads_authorized)`);
        }
      }
    }
  }
  console.warn(`${LOG} auth: rejected`);
  return json(401, { success: false, error: "unauthorized" });
}

// Mark the row as failed. Best-effort (swallows update errors so the caller's
// own error response isn't clobbered by a secondary DB failure).
async function markFailed(
  supabase: SupabaseClient,
  ad_backlog_id: number,
  message: string,
): Promise<void> {
  const { error } = await supabase
    .from("ad_backlog")
    .update({
      generation_status: "failed",
      generation_error: truncateErr(message),
      updated_at: new Date().toISOString(),
    })
    .eq("id", ad_backlog_id);
  if (error) {
    console.error(`${LOG} markFailed update failed (non-fatal):`, error.message);
  }
}

async function setStage(
  supabase: SupabaseClient,
  ad_backlog_id: number,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase
    .from("ad_backlog")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", ad_backlog_id);
  if (error) {
    throw new Error(`ad_backlog update failed: ${error.message}`);
  }
}

function buildScenePrompt(row: AdBacklogRow, override?: string): string {
  if (override && override.trim().length > 0) return override.trim();
  if (row.creative_spec && row.creative_spec.trim().length > 0) {
    return row.creative_spec.trim();
  }
  // No creative_spec — fall back to the lipsync script (source of truth for
  // what the ad is actually about). Keeps prompts useful even when the admin
  // didn't write a dedicated scene description.
  const script = (row.lipsync_script ?? "").trim();
  return (
    "Professional, photorealistic scene for FaceFWD ad. " +
    (script ? `Script: ${script}. ` : "") +
    "Style: clean, composed, matching professional lifestyle photography."
  );
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  console.log(`${LOG} start method=${req.method}`);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false },
  });

  // 1. Auth
  const authOut = await authenticate(req, supabase);
  if (authOut instanceof Response) return authOut;
  const { actor_email } = authOut;

  // 2. Body
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  const ad_backlog_id = body.ad_backlog_id;
  if (typeof ad_backlog_id !== "number" || !Number.isFinite(ad_backlog_id)) {
    return json(400, { success: false, error: "missing_ad_backlog_id" });
  }
  const regenerateScene = body.regenerate_scene === true;
  const scenePromptOverride = typeof body.scene_prompt_override === "string"
    ? body.scene_prompt_override
    : undefined;

  console.log(`${LOG} actor=${actor_email} ad_backlog_id=${ad_backlog_id} regenerate_scene=${regenerateScene}`);

  // 3. Load the ad_backlog row.
  const { data: rowData, error: readErr } = await supabase
    .from("ad_backlog")
    .select(
      "id, title, cta_text, creative_spec, twin_id, avatar_id, lipsync_script, scene_image_id, scene_image_url, aspect_ratio, generation_status, lipsync_job_id, headline_text, headline_duration_seconds",
    )
    .eq("id", ad_backlog_id)
    .maybeSingle();
  if (readErr) {
    console.error(`${LOG} ad_backlog read failed:`, readErr.message);
    return json(500, { success: false, error: `ad_backlog_read_failed: ${readErr.message}` });
  }
  if (!rowData) {
    return json(404, { success: false, error: "ad_backlog_not_found" });
  }
  const row = rowData as AdBacklogRow;

  // 4. Guard against concurrent generation.
  const inFlight: GenerationStatus[] = [
    "generating_scene",
    "generating_lipsync",
    "generating_subtitles",
  ];
  if (row.generation_status && inFlight.includes(row.generation_status)) {
    console.log(`${LOG} already in-flight status=${row.generation_status} — skipping`);
    return json(200, {
      success: true,
      skipped: true,
      reason: "already_generating",
      generation_status: row.generation_status,
      ad_backlog_id,
    });
  }

  // 5. Validate required fields.
  const hasTwin =
    typeof row.twin_id === "string" && row.twin_id.trim().length > 0;
  const hasAvatar =
    typeof row.avatar_id === "string" && row.avatar_id.trim().length > 0;
  if (!hasTwin && !hasAvatar) {
    await markFailed(supabase, ad_backlog_id, "No twin or avatar assigned");
    return json(400, {
      success: false,
      error: "missing_persona — row has no twin_id or avatar_id",
    });
  }
  if (hasTwin && hasAvatar) {
    await markFailed(
      supabase,
      ad_backlog_id,
      "Row has both twin_id and avatar_id (mutually exclusive)",
    );
    return json(400, {
      success: false,
      error: "conflicting_persona — row has both twin_id and avatar_id",
    });
  }
  const script = (row.lipsync_script ?? "").trim();
  if (!script) {
    return json(400, { success: false, error: "missing_script — lipsync_script is required" });
  }
  const aspectRatio: AspectRatio = (row.aspect_ratio ?? "9:16") as AspectRatio;

  // 5b. Validate persona ownership against the admin's allowlist. Whichever
  // persona_source is set (twin XOR avatar) must resolve to a user that is
  // either the admin or in admin_ads_authorized_users.
  // Hoisted out of the block scope so the lipsync stage (step 7) can pass
  // it through as resourceOwnerUserId.
  let personaOwnerId: string;
  {
    if (hasTwin) {
      const { data: twinRow, error: twinErr } = await supabase
        .from("ai_twins")
        .select("id, user_id")
        .eq("id", row.twin_id as string)
        .maybeSingle();
      if (twinErr) {
        const msg = `twin_lookup_failed: ${twinErr.message}`;
        console.error(`${LOG} ${msg}`);
        return json(500, { success: false, error: msg });
      }
      if (!twinRow) {
        const msg = "twin_not_found";
        console.warn(`${LOG} ${msg} twin_id=${row.twin_id}`);
        await markFailed(supabase, ad_backlog_id, "Twin not found");
        return json(404, { success: false, error: msg });
      }
      personaOwnerId = String((twinRow as { user_id: string }).user_id);
    } else {
      const { data: avatarRow, error: avatarErr } = await supabase
        .from("creator_avatars")
        .select("id, user_id")
        .eq("id", row.avatar_id as string)
        .maybeSingle();
      if (avatarErr) {
        const msg = `avatar_lookup_failed: ${avatarErr.message}`;
        console.error(`${LOG} ${msg}`);
        return json(500, { success: false, error: msg });
      }
      if (!avatarRow) {
        const msg = "avatar_not_found";
        console.warn(`${LOG} ${msg} avatar_id=${row.avatar_id}`);
        await markFailed(supabase, ad_backlog_id, "Avatar not found");
        return json(404, { success: false, error: msg });
      }
      personaOwnerId = String((avatarRow as { user_id: string }).user_id);
    }

    const authorizedIds = new Set<string>([ADMIN_USER_ID]);
    if (personaOwnerId !== ADMIN_USER_ID) {
      const { data: authRows, error: authErr } = await supabase
        .from("admin_ads_authorized_users")
        .select("user_id");
      if (authErr) {
        const msg = `authorized_users_read_failed: ${authErr.message}`;
        console.error(`${LOG} ${msg}`);
        return json(500, { success: false, error: msg });
      }
      for (const r of authRows ?? []) {
        const u = (r as { user_id?: string }).user_id;
        if (u) authorizedIds.add(String(u));
      }
      if (!authorizedIds.has(personaOwnerId)) {
        const personaKind = hasTwin ? "twin" : "avatar";
        const personaIdStr = hasTwin ? row.twin_id : row.avatar_id;
        console.warn(
          `${LOG} ${personaKind}_not_authorized id=${personaIdStr} owner=${personaOwnerId}`,
        );
        await markFailed(
          supabase,
          ad_backlog_id,
          `${personaKind === "twin" ? "Twin" : "Avatar"} owner not in admin_ads_authorized_users allowlist`,
        );
        return json(403, {
          success: false,
          error: hasTwin ? "twin_not_authorized" : "avatar_not_authorized",
        });
      }
    }
    console.log(
      `${LOG} persona ownership ok source=${hasTwin ? "twin" : "avatar"} id=${
        hasTwin ? row.twin_id : row.avatar_id
      } owner=${personaOwnerId}`,
    );
  }

  // 6. Scene image stage.
  let sceneImageId: string | null = row.scene_image_id ?? null;
  let sceneImageUrl: string | null = row.scene_image_url ?? null;

  const needScene = regenerateScene || !sceneImageUrl;
  if (needScene && hasAvatar) {
    // Scene-image generation currently requires a twin reference. Avatar-
    // based ads must therefore bring a picked scene image from the gallery
    // (which is how the Edit dialog flow works). Fail fast with a clear
    // message rather than silently falling back.
    const msg =
      "Avatar-based ads require a picked scene image. Please select a scene image in the Edit dialog.";
    console.warn(`${LOG} avatar_requires_picked_scene_image ad=${ad_backlog_id}`);
    await markFailed(supabase, ad_backlog_id, msg);
    return json(400, {
      success: false,
      error: "avatar_requires_picked_scene_image",
      message: msg,
    });
  }
  if (needScene) {
    try {
      await setStage(supabase, ad_backlog_id, {
        generation_status: "generating_scene",
        generation_error: null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${LOG} stage-transition-scene failed:`, msg);
      return json(500, { success: false, error: `stage_transition_failed: ${msg}` });
    }

    const prompt = buildScenePrompt(row, scenePromptOverride);
    console.log(`${LOG} scene stage: prompt_len=${prompt.length} aspect=${aspectRatio}`);

    let sceneResp: Response;
    try {
      sceneResp = await fetch(`${supabaseUrl}/functions/v1/generate-scene-image`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${supabaseServiceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt,
          twinId: row.twin_id,
          userId: ADMIN_USER_ID,
          aspectRatio,
          model: "nano-banana-pro",
          batchCount: 1,
        }),
      });
    } catch (err) {
      const msg = `scene_image_fetch_failed: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`${LOG} ${msg}`);
      await markFailed(supabase, ad_backlog_id, msg);
      return json(500, { success: false, error: msg });
    }

    let sceneData: {
      sceneImages?: Array<{ id: string; image_url: string }>;
      status?: string;
      successCount?: number;
      error?: string;
    };
    try {
      sceneData = await sceneResp.json();
    } catch {
      const msg = `scene_image_invalid_response (status=${sceneResp.status})`;
      console.error(`${LOG} ${msg}`);
      await markFailed(supabase, ad_backlog_id, msg);
      return json(500, { success: false, error: msg });
    }
    if (!sceneResp.ok) {
      const msg = `scene_image_http_${sceneResp.status}: ${sceneData?.error ?? "unknown"}`;
      console.error(`${LOG} ${msg}`);
      await markFailed(supabase, ad_backlog_id, msg);
      return json(500, { success: false, error: msg });
    }
    const first = sceneData?.sceneImages?.[0];
    if (!first?.id || !first?.image_url) {
      const msg = `scene_image_no_output: status=${sceneData?.status ?? "?"} successCount=${sceneData?.successCount ?? 0}`;
      console.error(`${LOG} ${msg}`);
      await markFailed(supabase, ad_backlog_id, msg);
      return json(500, { success: false, error: msg });
    }
    sceneImageId = first.id;
    sceneImageUrl = first.image_url;
    console.log(`${LOG} scene ok id=${sceneImageId}`);

    try {
      await setStage(supabase, ad_backlog_id, {
        scene_image_id: sceneImageId,
        scene_image_url: sceneImageUrl,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${LOG} scene persist failed:`, msg);
      await markFailed(supabase, ad_backlog_id, `scene_persist_failed: ${msg}`);
      return json(500, { success: false, error: `scene_persist_failed: ${msg}` });
    }
  } else {
    if (sceneImageId) {
      console.log(`${LOG} using picked scene image id=${sceneImageId}`);
    } else {
      console.log(`${LOG} scene stage: reusing existing image id=${sceneImageId ?? "-"}`);
    }
  }

  // 7. Lipsync stage.
  try {
    await setStage(supabase, ad_backlog_id, {
      generation_status: "generating_lipsync",
      generation_error: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} stage-transition-lipsync failed:`, msg);
    await markFailed(supabase, ad_backlog_id, `stage_transition_lipsync_failed: ${msg}`);
    return json(500, { success: false, error: `stage_transition_failed: ${msg}` });
  }

  const lipsyncBody: Record<string, unknown> = {
    script,
    userId: ADMIN_USER_ID,
    // resourceOwnerUserId routes the twin/avatar/scene lookups to the actual
    // resource owner, while tier/subscription checks still use ADMIN_USER_ID.
    // See generate-scene-lipsync-video for semantics.
    resourceOwnerUserId: personaOwnerId,
    skipCreditDeduction: true,
    source: 'admin_ads',
  };
  if (hasTwin) {
    lipsyncBody.twinId = row.twin_id;
  } else {
    lipsyncBody.avatarId = row.avatar_id;
  }
  // Prefer imageUrl over sceneImageId. The downstream
  // generate-scene-lipsync-video function hardcodes `user_id = caller` on
  // its scene_images lookup (see index.ts line ~229), which returns 404
  // when the admin picks a scene owned by another authorized user. Passing
  // imageUrl bypasses that lookup entirely — we already have a resolved
  // URL on the row, and the scene_image_id is still persisted for audit.
  if (sceneImageUrl) lipsyncBody.imageUrl = sceneImageUrl;
  else if (sceneImageId) lipsyncBody.sceneImageId = sceneImageId;

  let lipResp: Response;
  try {
    lipResp = await fetch(`${supabaseUrl}/functions/v1/generate-scene-lipsync-video`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${supabaseServiceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(lipsyncBody),
    });
  } catch (err) {
    const msg = `lipsync_fetch_failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`${LOG} ${msg}`);
    await markFailed(supabase, ad_backlog_id, msg);
    return json(500, { success: false, error: msg });
  }

  let lipData: { success?: boolean; jobId?: string; error?: string; message?: string };
  try {
    lipData = await lipResp.json();
  } catch {
    const msg = `lipsync_invalid_response (status=${lipResp.status})`;
    console.error(`${LOG} ${msg}`);
    await markFailed(supabase, ad_backlog_id, msg);
    return json(500, { success: false, error: msg });
  }
  if (!lipResp.ok || !lipData?.success || !lipData?.jobId) {
    const msg = `lipsync_start_failed: ${lipData?.error ?? lipData?.message ?? `http_${lipResp.status}`}`;
    console.error(`${LOG} ${msg}`);
    await markFailed(supabase, ad_backlog_id, msg);
    return json(500, { success: false, error: msg });
  }
  const jobId = lipData.jobId;
  console.log(`${LOG} lipsync started job_id=${jobId}`);

  // Link the backlog row to its lipsync job.
  try {
    await setStage(supabase, ad_backlog_id, { lipsync_job_id: jobId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} lipsync_job_id persist failed (non-fatal):`, msg);
    // Continue — the admin_ads_callback below is the critical link.
  }

  // Store the admin_ads_callback payload so check-scene-lipsync-job-status
  // can dispatch to admin-ads-finalize-video on completion.
  const headlineText =
    row.headline_text && row.headline_text.trim().length > 0
      ? row.headline_text.trim()
      : null;
  const headlineDurationSeconds =
    typeof row.headline_duration_seconds === "number" &&
    Number.isFinite(row.headline_duration_seconds)
      ? row.headline_duration_seconds
      : 5;
  const callback: Record<string, unknown> = {
    ad_backlog_id,
    aspect_ratio: aspectRatio,
    subtitle_style_id: "classic",
    headline: headlineText,
    headline_duration_seconds: headlineDurationSeconds,
  };
  const { error: cbErr } = await supabase
    .from("scene_lipsync_jobs")
    .update({ admin_ads_callback: callback })
    .eq("id", jobId);
  if (cbErr) {
    // Retry once — this is the only link between lipsync completion and
    // the finalize step. Without it, the video completes but never gets
    // subtitled nor written back to ad_backlog.final_video_url.
    console.error(`${LOG} admin_ads_callback insert failed, retrying:`, cbErr.message);
    const { error: retryErr } = await supabase
      .from("scene_lipsync_jobs")
      .update({ admin_ads_callback: callback })
      .eq("id", jobId);
    if (retryErr) {
      const msg = `callback_persist_failed: ${retryErr.message}`;
      console.error(`${LOG} ${msg}`);
      await markFailed(supabase, ad_backlog_id, msg);
      return json(500, { success: false, error: msg });
    }
  }
  console.log(`${LOG} admin_ads_callback stored on job=${jobId}`);

  return json(200, {
    success: true,
    ad_backlog_id,
    lipsync_job_id: jobId,
    generation_status: "generating_lipsync",
    actor_email,
  });
});
