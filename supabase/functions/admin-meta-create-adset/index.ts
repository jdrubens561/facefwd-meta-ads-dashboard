// admin-meta-create-adset — create a new ad set inside an existing Meta
// campaign for the connected ad account.
//
// MVP targeting surface:
//   - geo_locations: countries[] (default ["US"]) + zips[] (parsed as
//     "US:90210" entries) + city objects passed through as-is for power
//     users
//   - custom_audiences[] for inclusion, excluded_custom_audiences[] for
//     exclusion. The frontend pulls the available audiences via the
//     admin-meta-list-custom-audiences function.
//   - age_min / age_max (defaults 18 / 65). Clamped to 18–65 for Special
//     Ad Category compliance.
//
// Budget: caller passes daily_budget OR lifetime_budget in MAJOR currency
// units (dollars). We multiply by 100 to send Meta minor units (cents).
//
// Status defaults to PAUSED — same as create-campaign.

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

const LOG = "[admin-meta-create-adset]";

// Common subset — Meta supports more but these are the ones a non-power
// user picks from. The form maps user-friendly labels to these strings.
const ALLOWED_OPTIMIZATION_GOALS = [
  "OFFSITE_CONVERSIONS",
  "LINK_CLICKS",
  "LANDING_PAGE_VIEWS",
  "REACH",
  "IMPRESSIONS",
  "LEAD_GENERATION",
  "THRUPLAY",
  "POST_ENGAGEMENT",
] as const;

interface AudienceRef { id: string }

interface CityRef {
  key: string;
  radius?: number;
  distance_unit?: "mile" | "kilometer";
}

interface RequestBody {
  name?: string;
  campaign_id?: string;
  optimization_goal?: string;
  billing_event?: string;
  daily_budget_dollars?: number;   // major units
  lifetime_budget_dollars?: number; // major units
  start_time?: string; // ISO; defaults to now
  end_time?: string;   // ISO; optional
  age_min?: number;
  age_max?: number;
  countries?: string[];
  zips?: string[];          // e.g. ["90210", "10001"] — we prefix with country
  cities?: CityRef[];       // pass-through
  custom_audience_ids?: string[];
  excluded_custom_audience_ids?: string[];
  // Conversion ad sets need a promoted_object so Meta knows which event
  // to optimize against. Most common: { pixel_id, custom_event_type } where
  // event is one of Meta's standard events (Purchase / StartTrial / Lead /
  // CompleteRegistration / etc.).
  pixel_id?: string;
  custom_event_type?: string;
  status?: "PAUSED" | "ACTIVE";
}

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

  // Required fields
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return json(400, { success: false, error: "name required" });

  const campaignId = typeof body.campaign_id === "string" ? body.campaign_id.trim() : "";
  if (!campaignId) return json(400, { success: false, error: "campaign_id required" });

  const optimizationGoal = body.optimization_goal ?? "";
  if (!ALLOWED_OPTIMIZATION_GOALS.includes(optimizationGoal as typeof ALLOWED_OPTIMIZATION_GOALS[number])) {
    return json(400, {
      success: false,
      error: `optimization_goal must be one of: ${ALLOWED_OPTIMIZATION_GOALS.join(", ")}`,
    });
  }

  // Budget — exactly one of daily / lifetime. Convert dollars → cents.
  const dailyDollars = typeof body.daily_budget_dollars === "number"
    ? body.daily_budget_dollars : null;
  const lifetimeDollars = typeof body.lifetime_budget_dollars === "number"
    ? body.lifetime_budget_dollars : null;
  if ((dailyDollars === null) === (lifetimeDollars === null)) {
    return json(400, {
      success: false,
      error: "exactly one of daily_budget_dollars or lifetime_budget_dollars required",
    });
  }
  const dailyCents = dailyDollars !== null ? Math.round(dailyDollars * 100) : null;
  const lifetimeCents = lifetimeDollars !== null ? Math.round(lifetimeDollars * 100) : null;
  if (dailyCents !== null && dailyCents < 100) {
    return json(400, { success: false, error: "daily_budget must be at least $1.00" });
  }
  if (lifetimeCents !== null && lifetimeCents < 100) {
    return json(400, { success: false, error: "lifetime_budget must be at least $1.00" });
  }

  // Schedule — Meta requires lifetime budgets to have an end_time.
  const startTime = body.start_time ?? new Date().toISOString();
  const endTime = body.end_time ?? null;
  if (lifetimeCents !== null && !endTime) {
    return json(400, {
      success: false,
      error: "end_time required when using lifetime_budget",
    });
  }

  // Age
  const ageMin = typeof body.age_min === "number" ? Math.max(18, Math.min(65, body.age_min)) : 18;
  const ageMax = typeof body.age_max === "number" ? Math.max(18, Math.min(65, body.age_max)) : 65;
  if (ageMin > ageMax) {
    return json(400, { success: false, error: "age_min must be <= age_max" });
  }

  // Geo
  const countries = Array.isArray(body.countries) && body.countries.length > 0
    ? body.countries.map((c) => String(c).toUpperCase().trim()).filter(Boolean)
    : ["US"];
  const zipKeys = Array.isArray(body.zips)
    ? body.zips
        .map((z) => String(z).trim())
        .filter(Boolean)
        .map((z) => ({ key: z.includes(":") ? z : `${countries[0]}:${z}` }))
    : [];
  const cities = Array.isArray(body.cities) ? body.cities : [];

  // Audiences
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

  // Build targeting
  const targeting: Record<string, unknown> = {
    age_min: ageMin,
    age_max: ageMax,
    geo_locations: {
      countries,
      ...(zipKeys.length > 0 ? { zips: zipKeys } : {}),
      ...(cities.length > 0 ? { cities } : {}),
    },
    targeting_automation: { advantage_audience: 0 },
  };
  if (customAudiences.length > 0) targeting.custom_audiences = customAudiences;
  if (excludedCustomAudiences.length > 0) targeting.excluded_custom_audiences = excludedCustomAudiences;

  // Promoted object — required for OFFSITE_CONVERSIONS
  let promotedObject: Record<string, unknown> | null = null;
  if (body.pixel_id) {
    promotedObject = { pixel_id: body.pixel_id };
    if (body.custom_event_type) {
      promotedObject.custom_event_type = body.custom_event_type;
    }
  }
  if (optimizationGoal === "OFFSITE_CONVERSIONS" && !promotedObject) {
    return json(400, {
      success: false,
      error: "OFFSITE_CONVERSIONS requires pixel_id (and usually custom_event_type)",
    });
  }

  // billing_event default — IMPRESSIONS works for almost all modern goals.
  const billingEvent = body.billing_event && typeof body.billing_event === "string"
    ? body.billing_event
    : (optimizationGoal === "THRUPLAY" ? "THRUPLAY" : "IMPRESSIONS");

  const status: "PAUSED" | "ACTIVE" = body.status === "ACTIVE" ? "ACTIVE" : "PAUSED";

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

  const payload: Record<string, unknown> = {
    name,
    campaign_id: campaignId,
    optimization_goal: optimizationGoal,
    billing_event: billingEvent,
    bid_strategy: "LOWEST_COST_WITHOUT_CAP",
    targeting,
    start_time: startTime,
    status,
  };
  if (dailyCents !== null) payload.daily_budget = dailyCents;
  if (lifetimeCents !== null) payload.lifetime_budget = lifetimeCents;
  if (endTime) payload.end_time = endTime;
  if (promotedObject) payload.promoted_object = promotedObject;

  console.log(
    `${LOG} create actor=${actor_email} name="${name}" campaign=${campaignId} opt=${optimizationGoal} budget=$${dailyDollars ?? lifetimeDollars} ${dailyCents !== null ? "daily" : "lifetime"} status=${status}`,
  );

  try {
    const resp = await meta.post<{ id?: string }>(`/${meta.adAccountId}/adsets`, payload);
    if (!resp || typeof resp.id !== "string" || resp.id.length === 0) {
      return json(502, { success: false, error: "meta_adset_missing_id", response: resp });
    }
    console.log(`${LOG} ok adset_id=${resp.id}`);

    // Audit log (non-fatal)
    try {
      await supabase.from("meta_actions_log").insert({
        actor_email,
        action_type: "create_adset",
        ad_id: resp.id,
        request_payload: payload,
        response: { id: resp.id },
        status_code: 200,
      });
    } catch (auditErr) {
      console.warn(`${LOG} audit log failed (non-fatal):`, auditErr);
    }

    return json(200, {
      success: true,
      adset_id: resp.id,
      name,
      campaign_id: campaignId,
      optimization_goal: optimizationGoal,
      status,
    });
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
      return json(code, { success: false, error: `meta_create_adset_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
