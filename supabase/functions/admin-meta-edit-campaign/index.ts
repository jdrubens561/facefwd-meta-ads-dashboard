// admin-meta-edit-campaign — partial update of an existing campaign.
// Editable: name, status, special_ad_categories, daily_budget, lifetime_budget
// (CBO campaigns only — ABO campaigns hold budget on the ad set).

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

const LOG = "[admin-meta-edit-campaign]";

const ALLOWED_SPECIAL_CATEGORIES = [
  "HOUSING",
  "EMPLOYMENT",
  "CREDIT",
  "ISSUES_ELECTIONS_POLITICS",
  "ONLINE_GAMBLING_AND_GAMING",
  "FINANCIAL_PRODUCTS_SERVICES",
] as const;

interface RequestBody {
  campaign_id?: string;
  name?: string;
  status?: "PAUSED" | "ACTIVE";
  special_ad_categories?: string[];
  daily_budget_dollars?: number;
  lifetime_budget_dollars?: number;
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

  const campaignId = typeof body.campaign_id === "string" ? body.campaign_id.trim() : "";
  if (!campaignId) return json(400, { success: false, error: "campaign_id required" });

  if (typeof body.daily_budget_dollars === "number" && typeof body.lifetime_budget_dollars === "number") {
    return json(400, { success: false, error: "send only one of daily_budget_dollars / lifetime_budget_dollars" });
  }

  const payload: Record<string, unknown> = {};

  if (typeof body.name === "string" && body.name.trim().length > 0) {
    payload.name = body.name.trim();
  }
  if (body.status === "PAUSED" || body.status === "ACTIVE") {
    payload.status = body.status;
  }
  if (Array.isArray(body.special_ad_categories)) {
    const cats = body.special_ad_categories.filter((c): c is string => typeof c === "string");
    for (const c of cats) {
      if (!ALLOWED_SPECIAL_CATEGORIES.includes(c as typeof ALLOWED_SPECIAL_CATEGORIES[number])) {
        return json(400, { success: false, error: `unsupported special_ad_category: ${c}` });
      }
    }
    payload.special_ad_categories = cats;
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

  console.log(`${LOG} edit actor=${actor_email} campaign=${campaignId} fields=${Object.keys(payload).join(",")}`);

  try {
    const resp = await meta.post<{ success?: boolean }>(`/${campaignId}`, payload);
    try {
      await supabase.from("meta_actions_log").insert({
        actor_email,
        action_type: "edit_campaign",
        ad_id: campaignId,
        request_payload: payload,
        response: resp,
        status_code: 200,
      });
    } catch (auditErr) {
      console.warn(`${LOG} audit log failed (non-fatal):`, auditErr);
    }
    return json(200, { success: true, campaign_id: campaignId, fields_updated: Object.keys(payload) });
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
      return json(code, { success: false, error: `meta_edit_campaign_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
