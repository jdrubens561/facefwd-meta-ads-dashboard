// admin-ads-finalize-video — Phase 3b of the FaceFWD Meta Ads Dashboard.
//
// Called by check-scene-lipsync-job-status when a scene_lipsync_jobs row with
// `admin_ads_callback` set completes. Runs captions + Remotion subtitles and
// writes the final subtitled video URL back to ad_backlog.final_video_url.
//
// Auth: service-role bearer only (compared byte-for-byte to
// SUPABASE_SERVICE_ROLE_KEY). No user JWT path — strictly internal.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-finalize-video]";

type AspectRatio = "9:16" | "1:1" | "4:3" | "16:9";

interface RequestBody {
  ad_backlog_id?: number;
  aspect_ratio?: AspectRatio;
  subtitle_style_id?: string;
  video_url?: string;
  job_id?: string;
  headline?: string | null;
  headline_duration_seconds?: number | null;
}

interface WhisperWord {
  word: string;
  start: number;
  end: number;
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Aspect ratio → Remotion canvas dimensions. 9:16 portrait is the common case;
// 16:9 landscape is used for YouTube/Facebook in-feed; 1:1 and 4:3 fall back
// to a 1080x1080 square. Keep this mapping in sync with admin-ads-generate-video.
function dimsForAspect(a: AspectRatio): { width: number; height: number } {
  if (a === "9:16") return { width: 1080, height: 1920 };
  if (a === "16:9") return { width: 1920, height: 1080 };
  return { width: 1080, height: 1080 };
}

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

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  console.log(`${LOG} start method=${req.method}`);

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // 1. Service-role bearer only.
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    console.warn(`${LOG} auth: missing bearer`);
    return json(401, { success: false, error: "unauthorized" });
  }
  const token = authHeader.slice(7).trim();
  if (!token || token !== supabaseServiceKey) {
    console.warn(`${LOG} auth: rejected (service-role mismatch)`);
    return json(401, { success: false, error: "unauthorized" });
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false },
  });

  // 2. Body.
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  const ad_backlog_id = body.ad_backlog_id;
  const aspect_ratio = body.aspect_ratio;
  const subtitle_style_id = body.subtitle_style_id;
  const video_url = body.video_url;
  const job_id = body.job_id;
  const headline =
    typeof body.headline === "string" && body.headline.trim().length > 0
      ? body.headline.trim()
      : null;
  const headlineDurationSeconds =
    typeof body.headline_duration_seconds === "number" &&
    Number.isFinite(body.headline_duration_seconds)
      ? body.headline_duration_seconds
      : 5;

  if (typeof ad_backlog_id !== "number" || !Number.isFinite(ad_backlog_id)) {
    return json(400, { success: false, error: "missing_ad_backlog_id" });
  }
  if (!video_url || typeof video_url !== "string") {
    return json(400, { success: false, error: "missing_video_url" });
  }
  if (!job_id || typeof job_id !== "string") {
    return json(400, { success: false, error: "missing_job_id" });
  }
  if (!aspect_ratio || !["9:16", "1:1", "4:3", "16:9"].includes(aspect_ratio)) {
    return json(400, { success: false, error: "missing_or_invalid_aspect_ratio" });
  }
  // "modern" used to be the default here but it doesn't exist in
  // STYLE_CONFIGS (see src/remotion/subtitles/styleConfigs.ts — valid ids
  // are classic, classic-progressive, bounce, karaoke, boxed-word,
  // minimal-fade). The missing-id read crashed Remotion with
  // "Cannot read properties of undefined (reading 'animation')".
  const styleId = (subtitle_style_id && subtitle_style_id.trim().length > 0)
    ? subtitle_style_id
    : "classic";

  console.log(`${LOG} ad_backlog_id=${ad_backlog_id} job_id=${job_id} aspect=${aspect_ratio} style=${styleId}`);

  // 3. Mark generating_subtitles.
  {
    const { error } = await supabase
      .from("ad_backlog")
      .update({
        generation_status: "generating_subtitles",
        generation_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", ad_backlog_id);
    if (error) {
      const msg = `stage_transition_failed: ${error.message}`;
      console.error(`${LOG} ${msg}`);
      // Best-effort — we already lost the row; don't double-call markFailed.
      return json(500, { success: false, error: msg });
    }
  }

  const { width, height } = dimsForAspect(aspect_ratio);

  // Single attempt at the Remotion subtitle pipeline. Returns the subtitled
  // video URL on success, throws on any failure so the caller can retry.
  // Mirrors the autopilot-finalize-video helper of the same shape.
  async function attemptSubtitles(): Promise<string> {
    const whisperResp = await fetch(`${supabaseUrl}/functions/v1/generate-captions-word-level`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${supabaseServiceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ videoUrl: video_url }),
    });
    const whisperData = await whisperResp.json().catch(() => ({}));
    if (!whisperResp.ok || !whisperData?.success || !Array.isArray(whisperData?.words) || whisperData.words.length === 0) {
      const reason = whisperData?.message ?? whisperData?.error ?? `http_${whisperResp.status}`;
      throw new Error(`whisper: ${reason}`);
    }
    const words = whisperData.words as WhisperWord[];
    console.log(`${LOG} whisper ok word_count=${words.length}`);

    const lastWordEnd = words[words.length - 1]?.end ?? 0;
    // +1 buffer (not +2) matches autopilot-finalize-video: adding 2s caused
    // Lambda chunks to stall on non-existent frames past video end.
    const durationInSeconds = Math.ceil(lastWordEnd) + 1;

    const startResp = await fetch(`${supabaseUrl}/functions/v1/render-remotion-subtitles`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${supabaseServiceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        type: "start",
        videoUrl: video_url,
        videoId: job_id,
        words,
        styleId,
        durationInSeconds,
        width,
        height,
        ...(headline ? { headline, headlineDurationSeconds } : {}),
      }),
    });
    const startData = await startResp.json().catch(() => ({}));
    if (!startResp.ok || !startData?.success || !startData?.renderId) {
      const reason = startData?.error ?? `http_${startResp.status}`;
      throw new Error(`render-start: ${reason}`);
    }
    const renderId = String(startData.renderId);
    const bucketName = String(startData.bucketName ?? "");
    console.log(`${LOG} render started renderId=${renderId} bucket=${bucketName}`);

    // Poll up to 10 min — matches autopilot. The previous 3-min cap was the
    // source of the original 504 stall (the function blocked on polling
    // beyond the 150s edge wall-clock). Now polling lives in waitUntil so
    // the wider window is safe.
    const maxPolls = 200;
    for (let attempt = 0; attempt < maxPolls; attempt++) {
      await sleep(3000);
      try {
        const statusResp = await fetch(`${supabaseUrl}/functions/v1/render-remotion-subtitles`, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${supabaseServiceKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ type: "status", renderId, bucketName, videoId: job_id }),
        });
        const statusData = await statusResp.json().catch(() => ({}));
        if (!statusResp.ok || statusData?.success === false) {
          throw new Error(`render-status: ${statusData?.error ?? `http_${statusResp.status}`}`);
        }
        // render-remotion-subtitles signals completion by returning
        // `{ success: true, video_url }` with NO `status` field — while
        // in-progress responses carry `status: "rendering"`. The previous
        // check `statusData?.status === "done"` was never true, so the
        // poll loop always timed out at 10 min even though the Lambda
        // had finished and already written subtitled_video_url back to
        // scene_lipsync_jobs. Completion = video_url present + no
        // "rendering" status.
        if (
          typeof statusData?.video_url === "string" &&
          statusData.video_url &&
          statusData?.status !== "rendering"
        ) {
          console.log(`${LOG} render done after ${attempt + 1} polls url=${statusData.video_url}`);
          return statusData.video_url as string;
        }
        if (attempt % 10 === 0) {
          console.log(`${LOG} poll attempt=${attempt + 1}/${maxPolls} status=${statusData?.status ?? "?"} progress=${statusData?.progress ?? "?"}`);
        }
      } catch (err) {
        // Don't bail on transient fetch errors — keep polling.
        console.error(`${LOG} poll attempt=${attempt + 1} transient: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    throw new Error(`render-status: polling timed out after ${Math.round((maxPolls * 3) / 60)} min`);
  }

  // 4. Run the subtitle + write-back pipeline in the background. The edge
  // function returns 200 to its caller (check-scene-lipsync-job-status) right
  // after the state transition above, so we don't trip the 150s wall-clock
  // limit even on long-form videos. Three attempts with 0s/10s/30s backoff
  // (matches autopilot) — final failure marks the row failed.
  // @ts-ignore — EdgeRuntime is a Deno Deploy global, not in the local types.
  EdgeRuntime.waitUntil((async () => {
    const backoffMs = [0, 10_000, 30_000];
    let finalUrl: string | null = null;
    let lastErr = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        console.log(`${LOG} retry ${attempt} after ${backoffMs[attempt] / 1000}s`);
        await sleep(backoffMs[attempt]);
      }
      try {
        finalUrl = await attemptSubtitles();
        console.log(`${LOG} subtitles ok on attempt ${attempt + 1}`);
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        console.error(`${LOG} subtitle attempt ${attempt + 1} failed: ${lastErr}`);
      }
    }

    if (!finalUrl) {
      await markFailed(supabase, ad_backlog_id, `subtitles_failed_after_3_attempts: ${lastErr}`);
      return;
    }

    const { error } = await supabase
      .from("ad_backlog")
      .update({
        final_video_url: finalUrl,
        generation_status: "completed",
        generation_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", ad_backlog_id);
    if (error) {
      await markFailed(supabase, ad_backlog_id, `ad_backlog_write_failed: ${error.message}`);
      return;
    }

    console.log(`${LOG} SUCCESS ad_backlog_id=${ad_backlog_id} final_video_url=${finalUrl}`);
  })());

  return json(200, {
    success: true,
    ad_backlog_id,
    message: "finalization_started",
  });
});
