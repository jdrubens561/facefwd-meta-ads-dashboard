// admin-ads-generate-static-image — text-to-image generation for static ad
// creatives, using the same Gemini 3 Pro Image (nano-banana-pro) backend
// that generate-scene-image uses for twin-aware scene shots.
//
// Why a separate function from generate-scene-image:
//   - generate-scene-image is twin-aware: it requires a reference face image
//     and prompts for "this same person in a different setting". Static ad
//     base images are deliberately NOT twin portraits — they're UI mockups
//     (IG grid, LinkedIn convo, calendar phone) and atmospheric flat-lays.
//     Routing them through the twin pipeline would either produce a face
//     where there shouldn't be one or fail outright.
//   - The Notion plan (Meta Ads 20-Video Launch) calls out: "These concepts
//     are NOT AI-twin portraits — don't route them through
//     generate-photo-variations." Same logic applies here.
//
// Flow:
//   1. Auth (admin JWT + is_ads_authorized: allowlist or studio tier).
//   2. Read ad_backlog row, verify ad_format='static_image'.
//   3. Resolve prompt: body.prompt_override > stored creative_spec >
//      ICP-default (extracted from external_ref).
//   4. Gemini text-to-image, no reference parts. Round-robin Google API keys.
//   5. Base64-decode the response, upload PNG to ad-creatives bucket.
//   6. Stamp ad_backlog.final_image_url with the public URL.
//
// Output: { success: true, image_url, ad_backlog_id }

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-generate-static-image]";
const GEMINI_MODEL = "gemini-3-pro-image-preview";
const STORAGE_BUCKET = "ad-creatives";

// Base prompts per ICP, copied VERBATIM from the Notion plan's
// "Static image campaign" → "Base image concept" blocks. Keyed by the
// slug embedded in external_ref (e.g. "realtors-static-pain-v1" →
// "realtors"). Used as a safety net when row.creative_spec is null/blank;
// for the seeded rows, ad_backlog.creative_spec is the source of truth.
const ICP_PROMPTS: Record<string, string> = {
  realtors:
    "Photorealistic iPhone mockup showing an Instagram profile grid filled with 12+ listing reel thumbnails (homes, 'JUST LISTED' graphics, interior shots, neighborhood streets). Follower count visible at top (e.g. '12.4K followers'). Phone composed over a soft-focus golden-hour exterior of a beautiful suburban home with a 'Just Listed' sign blurred in the background.",
  therapists:
    "Warm therapy-office side-table flat-lay: a steaming ceramic mug of tea, a small potted plant, and an iPhone propped up against the mug. Phone screen shows a practice-management calendar with every appointment slot marked BOOKED in soft green. Warm window light spilling across the scene from the left. Cozy, calm, editorial.",
  "executive-coaches":
    "Open MacBook on a mahogany executive desk, soft-focus leather chair and floor-to-ceiling bookshelf of business classics behind, single warm desk lamp. Screen shows a LinkedIn profile view: bio line 'Executive Coach | C-suite Leadership,' a feed of 15+ video posts visible in the scroll, and a '3' messages notification badge in the nav.",
  recruiters:
    "Flat-lay photorealistic iPhone screen mockup showing a LinkedIn conversation thread. Outgoing message (left-aligned): 'Quick 30-sec video for you about the Senior Engineering role' with a visible video thumbnail. Incoming reply (right-aligned): 'Hey, thanks for the video — happy to chat this week.' Timestamps show a reply within minutes. Phone rests on a closed laptop in a clean modern desk setting.",
};

interface RequestBody {
  ad_backlog_id?: number;
  prompt_override?: string;
}

interface AuthResult {
  actor_email: string;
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
  const authHeader =
    req.headers.get("Authorization") ?? req.headers.get("authorization");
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
  return json(401, { success: false, error: "unauthorized" });
}

function icpFromExternalRef(externalRef: string | null): string | null {
  if (!externalRef) return null;
  const match = externalRef.match(/^([a-z-]+?)-static-/);
  return match ? match[1] : null;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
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

  // 1. Auth.
  const authOut = await authenticate(req, supabase);
  if (authOut instanceof Response) return authOut;
  const { actor_email } = authOut;

  // 2. Body.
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
  const adBacklogId = body.ad_backlog_id;

  // 3. Read row.
  const { data: rowData, error: readErr } = await supabase
    .from("ad_backlog")
    .select("id, external_ref, ad_format, status, creative_spec")
    .eq("id", adBacklogId)
    .maybeSingle();
  if (readErr) {
    console.error(`${LOG} backlog read failed:`, readErr.message);
    return json(500, { success: false, error: `backlog_read_failed: ${readErr.message}` });
  }
  if (!rowData) return json(404, { success: false, error: "ad_backlog row not found" });
  const row = rowData as {
    id: number;
    external_ref: string | null;
    ad_format: "video" | "static_image" | null;
    status: string;
    creative_spec: string | null;
  };

  if (row.ad_format !== "static_image") {
    return json(400, {
      success: false,
      error: `ad_format must be 'static_image' (got '${row.ad_format ?? "null"}'). Use admin-ads-generate-video for video rows.`,
    });
  }
  if (row.status === "live") {
    return json(409, { success: false, error: "already_launched" });
  }

  // 4. Resolve prompt.
  let prompt = "";
  if (typeof body.prompt_override === "string" && body.prompt_override.trim().length > 0) {
    prompt = body.prompt_override.trim();
    console.log(`${LOG} using prompt_override (${prompt.length} chars)`);
  } else if (row.creative_spec && row.creative_spec.trim().length > 0) {
    prompt = row.creative_spec.trim();
    console.log(`${LOG} using stored creative_spec (${prompt.length} chars)`);
  } else {
    const icp = icpFromExternalRef(row.external_ref);
    if (icp && ICP_PROMPTS[icp]) {
      prompt = ICP_PROMPTS[icp];
      console.log(`${LOG} using ICP-default for icp=${icp}`);
    } else {
      return json(400, {
        success: false,
        error: "no_prompt_resolvable",
        details: {
          external_ref: row.external_ref,
          hint: "Pass prompt_override in the request body, set creative_spec on the row, or use an external_ref starting with one of: " +
            Object.keys(ICP_PROMPTS).join(", "),
        },
      });
    }
  }

  // 5. Gemini text-to-image — round-robin keys.
  const GOOGLE_AI_KEYS = [
    Deno.env.get("GOOGLE_AI_API_KEY"),
    Deno.env.get("GOOGLE_AI_API_KEY_2"),
    Deno.env.get("GOOGLE_AI_API_KEY_3"),
    Deno.env.get("GOOGLE_AI_API_KEY_4"),
  ].filter((k): k is string => typeof k === "string" && k.length > 0);

  if (GOOGLE_AI_KEYS.length === 0) {
    return json(500, {
      success: false,
      error: "missing_google_ai_keys",
      details: "Set GOOGLE_AI_API_KEY (and optionally _2/_3/_4) in edge function env.",
    });
  }

  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [{ text: prompt }],
      },
    ],
    generationConfig: {
      responseModalities: ["IMAGE"],
      temperature: 1.0,
      candidateCount: 1,
    },
  };

  let imageB64Result: string | null = null;
  let lastGoogleError = "";
  const startKeyIdx = Math.floor(Math.random() * GOOGLE_AI_KEYS.length);
  for (let attempt = 0; attempt < GOOGLE_AI_KEYS.length; attempt++) {
    const currentKeyIdx = (startKeyIdx + attempt) % GOOGLE_AI_KEYS.length;
    const currentKey = GOOGLE_AI_KEYS[currentKeyIdx];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${currentKey}`;
    console.log(`${LOG} gemini attempt ${attempt + 1}/${GOOGLE_AI_KEYS.length} key=${currentKeyIdx + 1}`);

    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      if (resp.status === 429) {
        const errText = await resp.text();
        console.warn(`${LOG} key ${currentKeyIdx + 1} rate limited`);
        lastGoogleError = `429 rate limited: ${errText.substring(0, 100)}`;
        continue;
      }
      if (!resp.ok) {
        const errText = await resp.text();
        console.error(`${LOG} gemini ${resp.status}:`, errText.substring(0, 200));
        lastGoogleError = `${resp.status}: ${errText.substring(0, 200)}`;
        continue;
      }
      const result = await resp.json();
      for (const candidate of result.candidates || []) {
        for (const part of candidate?.content?.parts || []) {
          if (part.inlineData?.data) {
            imageB64Result = part.inlineData.data;
            break;
          }
        }
        if (imageB64Result) break;
      }
      if (!imageB64Result) {
        console.warn(`${LOG} no image in gemini response (key ${currentKeyIdx + 1})`);
        // Surface safety/finishReason if Gemini blocked the prompt.
        const finishReason = result?.candidates?.[0]?.finishReason ?? "unknown";
        const blockReason = result?.promptFeedback?.blockReason ?? null;
        lastGoogleError = `no_image_in_response (finishReason=${finishReason}${blockReason ? ` blockReason=${blockReason}` : ""})`;
        continue;
      }
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${LOG} gemini fetch threw:`, msg);
      lastGoogleError = msg;
    }
  }

  if (!imageB64Result) {
    return json(502, {
      success: false,
      error: "gemini_generation_failed",
      details: lastGoogleError || "all keys exhausted",
    });
  }

  // 6. Upload to ad-creatives bucket.
  const imageBytes = base64ToUint8Array(imageB64Result);
  const path = `static/${adBacklogId}/${Date.now()}-gemini.png`;
  const { error: uploadErr } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(path, imageBytes, { contentType: "image/png", upsert: false });
  if (uploadErr) {
    console.error(`${LOG} storage upload failed:`, uploadErr.message);
    return json(500, {
      success: false,
      error: `storage_upload_failed: ${uploadErr.message}`,
    });
  }
  const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(path);
  const imageUrl = pub.publicUrl;

  // 7. Stamp ad_backlog.
  const { error: updErr } = await supabase
    .from("ad_backlog")
    .update({ final_image_url: imageUrl, generation_error: null })
    .eq("id", adBacklogId);
  if (updErr) {
    console.error(`${LOG} backlog update failed:`, updErr.message);
    // The image is in storage. Surface the error but return success-ish so
    // the admin can recover by manually setting final_image_url.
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
    actor_email,
  });
});
