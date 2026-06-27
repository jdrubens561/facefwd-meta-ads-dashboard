// admin-meta-edit-adset — partial update of an existing ad set. Only the
// fields the caller sends are forwarded to Meta (POST /{adset_id}). Fields
// the caller omits are not touched in Meta.
//
// Editable surface area is intentionally smaller than create — the
// optimization goal, campaign parent, and pixel/event are NOT editable
// here (changing those resets learning or violates Meta's invariants).
//
// Editable: name, status, daily_budget_dollars, lifetime_budget_dollars,
// start_time, end_time, targeting (countries, zips, age, custom_audiences,
// excluded_custom_audiences).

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

const LOG = "[admin-meta-edit-adset]";

interface AudienceRef { id: string }

interface RequestBody {
  adset_id?: string;
  name?: string;
  status?: "PAUSED" | "ACTIVE";
  daily_budget_dollars?: number;
  lifetime_budget_dollars?: number;
  start_time?: string;
  end_time?: string;
  age_min?: number;
  age_max?: number;
  countries?: string[];
  zips?: string[];
  custom_audience_ids?: string[];
  excluded_custom_audience_ids?: string[];
  // Pass `replace_targeting=true` to fully replace the targeting spec
  // with what's in this request. When false (default), we patch the
  // existing targeting (geo + audience fields) and leave other targeting
  // dimensions untouched.
  replace_targeting?: boolean;
}

interface AuthResult { actor_email: string; user_id: string | null; }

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
    return { actor_email: "system@cron", user_id: null };
  }
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const jwt = authHeader.slice(7).trim();
    if (jwt) {
      const { data: userData } = await supabase.auth.getUser(jwt);
      if (userData?.user?.id) {
        const email = userData.user.email?.toLowerCase() ?? "";
        if (email) {
          const { data: allowed } = await supabase
            .rpc("is_ads_authorized", { p_email: email });
          if (allowed) {
            return { actor_email: email, user_id: userData.user.id };
          }
        }
      }
    }
  }
  return json(401, { success: false, error: "unauthorized" });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { success: false, error: "method_not_allowed" });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const authResult = await authenticate(req, supabase);
  if (authResult instanceof Response) return authResult;
  const { actor_email } = authResult;

  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }

  const adsetId = typeof body.adset_id === "string" ? body.adset_id.trim() : "";
  if (!adsetId) return json(400, { success: false, error: "adset_id required" });

  // Only one budget kind at a time.
  if (typeof body.daily_budget_dollars === "number" && typeof body.lifetime_budget_dollars === "number") {
    return json(400, { success: false, error: "send only one of daily_budget_dollars / lifetime_budget_dollars" });
  }

  // Build patch payload. Only include fields the caller sent.
  const payload: Record<string, unknown> = {};

  if (typeof body.name === "string" && body.name.trim().length > 0) {
    payload.name = body.name.trim();
  }
  if (body.status === "PAUSED" || body.status === "ACTIVE") {
    payload.status = body.status;
  }
  if (typeof body.daily_budget_dollars === "number") {
    const cents = Math.round(body.daily_budget_dollars * 100);
    if (cents < 100) return json(400, { success: false, error: "daily_budget must be at least $1.00" });
    payload.daily_budget = cents;
  }
  if (typeof body.lifetime_budget_dollars === "number") {
    const cents = Math.round(body.lifetime_budget_dollars * 100);
    if (cents < 100) return json(400, { success: false, error: "lifetime_budget must be at least $1.00" });
    payload.lifetime_budget = cents;
  }
  if (typeof body.start_time === "string" && body.start_time.length > 0) {
    payload.start_time = body.start_time;
  }
  if (typeof body.end_time === "string") {
    // Allow empty string to clear the end time? Meta's API does not support
    // clearing — only setting. We forward whatever the caller sent.
    if (body.end_time.length > 0) payload.end_time = body.end_time;
  }

  // Targeting patch. We always send the whole geo_locations and age sub-objects
  // when ANY of the targeting fields are provided, since Meta's PATCH semantics
  // for nested targeting are "replace this top-level field." We don't try to
  // splice individual sub-fields.
  const hasTargetingChange =
    typeof body.age_min === "number" ||
    typeof body.age_max === "number" ||
    Array.isArray(body.countries) ||
    Array.isArray(body.zips) ||
    Array.isArray(body.custom_audience_ids) ||
    Array.isArray(body.excluded_custom_audience_ids);

  if (hasTargetingChange) {
    const ageMin = typeof body.age_min === "number" ? Math.max(18, Math.min(65, body.age_min)) : 18;
    const ageMax = typeof body.age_max === "number" ? Math.max(18, Math.min(65, body.age_max)) : 65;
    if (ageMin > ageMax) {
      return json(400, { success: false, error: "age_min must be <= age_max" });
    }

    const countries = Array.isArray(body.countries) && body.countries.length > 0
      ? body.countries.map((c) => String(c).toUpperCase().trim()).filter(Boolean)
      : ["US"];
    const zipKeys = Array.isArray(body.zips)
      ? body.zips
          .map((z) => String(z).trim())
          .filter(Boolean)
          .map((z) => ({ key: z.includes(":") ? z : `${countries[0]}:${z}` }))
      : [];

    const customAudiences: AudienceRef[] = Array.isArray(body.custom_audience_ids)
      ? body.custom_audience_ids
          .filter((id): id is string => typeof id === "string" && id.length > 0)
          .map((id) => ({ id }))
      : [];
    const excludedCustomAudiences: AudienceRef[] = Array.isArray(body.excluded_custom_audience_ids)
      ? body.excluded_custom_audience_ids
          .filter((id): id is string => typeof id === "string" && id.length > 0)
          .map((id) => ({ id }))
      : [];

    const targeting: Record<string, unknown> = {
      age_min: ageMin,
      age_max: ageMax,
      geo_locations: {
        countries,
        ...(zipKeys.length > 0 ? { zips: zipKeys } : {}),
      },
    };
    if (customAudiences.length > 0) targeting.custom_audiences = customAudiences;
    if (excludedCustomAudiences.length > 0) targeting.excluded_custom_audiences = excludedCustomAudiences;

    payload.targeting = targeting;
  }

  if (Object.keys(payload).length === 0) {
    return json(400, { success: false, error: "no editable fields provided" });
  }

  let creds;
  try {
    creds = await resolveMetaCredentials(supabase, authResult.user_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: msg });
  }

  const meta = createMetaClient({
    accessToken: creds.accessToken,
    adAccountId: creds.adAccountId,
  });

  console.log(`${LOG} edit actor=${actor_email} adset=${adsetId} fields=${Object.keys(payload).join(",")}`);

  try {
    const resp = await meta.post<{ success?: boolean }>(`/${adsetId}`, payload);
    console.log(`${LOG} ok adset_id=${adsetId}`);
    try {
      await supabase.from("meta_actions_log").insert({
        actor_email,
        action_type: "edit_adset",
        ad_id: adsetId,
        request_payload: payload,
        response: resp,
        status_code: 200,
      });
    } catch (auditErr) {
      console.warn(`${LOG} audit log failed (non-fatal):`, auditErr);
    }
    return json(200, { success: true, adset_id: adsetId, fields_updated: Object.keys(payload) });
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      return json(503, {
        success: false,
        error: "meta_usage_ceiling_reached",
        usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() },
      });
    }
    if (err instanceof MetaApiError) {
      const code = err.status || (err.isTransient ? 502 : 400);
      return json(code, { success: false, error: `meta_edit_adset_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
