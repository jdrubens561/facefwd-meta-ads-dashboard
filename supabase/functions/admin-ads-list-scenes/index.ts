// admin-ads-list-scenes — returns the scene image gallery the admin is
// authorized to browse from the Meta Ads Dashboard. Reads via service role
// so we don't depend on the scene_images RLS chain (which worked server-side
// in testing but was returning a truncated set via PostgREST for reasons we
// couldn't reproduce from the DB — likely a response-size or caching quirk).
// Auth-gated by the same admin JWT + email allowlist as the other admin-ads
// functions.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-list-scenes]";

interface AuthResult {
  user_id: string;
  actor_email: string;
}

interface RequestBody {
  owner_user_id?: string;
  // When set, returns scenes where creator_avatar_id matches, regardless
  // of owner. Used by the AdminAds backlog picker so admin-generated
  // scenes (keepCallerOwnership=true, stamped under the admin's user_id
  // but still linked to the avatar via creator_avatar_id) surface
  // alongside scenes that legacy autopilot flows store under the avatar
  // owner's account. Takes priority over owner_user_id.
  creator_avatar_id?: string;
  limit?: number;
}

interface SceneRow {
  id: string;
  user_id: string;
  image_url: string;
  prompt: string | null;
  aspect_ratio: string;
  created_at: string;
  owner_display_name: string;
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
          // is_ads_authorized RPC: allowlist (admin_ads_allowed_emails) OR
          // active studio-tier subscriber. Service-role client bypasses RLS.
          const { data: allowed } = await supabase
            .rpc("is_ads_authorized", { p_email: email });
          if (allowed) {
            return { user_id: userData.user.id, actor_email: email };
          }
        }
      }
    }
  }
  return json(401, { success: false, error: "unauthorized" });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json(405, { success: false, error: "method_not_allowed" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false },
  });

  const authOut = await authenticate(req, supabase);
  if (authOut instanceof Response) return authOut;
  const { user_id: adminUserId, actor_email } = authOut;

  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }
  const limit =
    typeof body.limit === "number" && body.limit > 0 && body.limit <= 1000
      ? Math.floor(body.limit)
      : 500;

  // Load the authorized-users allowlist (display names + ids).
  const { data: authRows, error: authErr } = await supabase
    .from("admin_ads_authorized_users")
    .select("user_id, display_name");
  if (authErr) {
    console.error(`${LOG} authorized_users_read_failed:`, authErr.message);
    return json(500, {
      success: false,
      error: `authorized_users_read_failed: ${authErr.message}`,
    });
  }

  const ownerDisplayMap = new Map<string, string>();
  ownerDisplayMap.set(adminUserId, "You");
  for (const r of authRows ?? []) {
    const rec = r as { user_id?: string; display_name?: string | null };
    if (rec.user_id) {
      ownerDisplayMap.set(rec.user_id, rec.display_name ?? "Authorized user");
    }
  }

  const allowedIds = Array.from(ownerDisplayMap.keys());

  // Narrow to a single owner when requested AND that owner is in the allowlist.
  const filterIds =
    body.owner_user_id && ownerDisplayMap.has(body.owner_user_id)
      ? [body.owner_user_id]
      : allowedIds;

  console.log(
    `${LOG} actor=${actor_email} filter=${
      body.owner_user_id ?? "all"
    } avatar=${body.creator_avatar_id ?? "none"} filter_ids=${filterIds.length} limit=${limit}`,
  );

  let query = supabase
    .from("scene_images")
    .select("id, user_id, image_url, prompt, aspect_ratio, created_at, status, creator_avatar_id")
    .in("user_id", filterIds)
    .or("status.is.null,status.eq.completed")
    .not("image_url", "is", null);

  // creator_avatar_id is a higher-priority filter than owner_user_id —
  // when set, return only scenes generated for that avatar (across any
  // allowed owner). This is how admin-generated scenes appear next to
  // legacy avatar-owner-owned scenes for the same avatar.
  if (body.creator_avatar_id) {
    query = query.eq("creator_avatar_id", body.creator_avatar_id);
  }

  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) {
    console.error(`${LOG} scene_images_read_failed:`, error.message);
    return json(500, {
      success: false,
      error: `scene_images_read_failed: ${error.message}`,
    });
  }

  const scenes: SceneRow[] = [];
  for (const r of data ?? []) {
    const rec = r as {
      id: string;
      user_id: string;
      image_url: string | null;
      prompt: string | null;
      aspect_ratio: string | null;
      created_at: string | null;
    };
    if (!rec.image_url) continue;
    scenes.push({
      id: rec.id,
      user_id: rec.user_id,
      image_url: rec.image_url,
      prompt: rec.prompt,
      aspect_ratio: rec.aspect_ratio ?? "",
      created_at: rec.created_at ?? "",
      owner_display_name: ownerDisplayMap.get(rec.user_id) ?? "Authorized user",
    });
  }

  console.log(`${LOG} returned ${scenes.length} scenes`);
  return json(200, { success: true, scenes });
});
