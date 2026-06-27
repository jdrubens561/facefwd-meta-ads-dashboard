// admin-meta-create-campaign — create a new Meta campaign for the connected
// ad account. Defaults to PAUSED so an unattended creation never starts
// spending. Special Ad Categories (HOUSING / EMPLOYMENT / CREDIT / SOCIAL_*)
// are required for realtor traffic — Meta rejects campaigns without them
// when the ad account or industry is flagged.
//
// Auth: same admin JWT + email allowlist as admin-meta-launch-ad / mutate.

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

const LOG = "[admin-meta-create-campaign]";

const ALLOWED_OBJECTIVES = [
  "OUTCOME_TRAFFIC",
  "OUTCOME_LEADS",
  "OUTCOME_SALES",
  "OUTCOME_AWARENESS",
  "OUTCOME_ENGAGEMENT",
  "OUTCOME_APP_PROMOTION",
] as const;
type Objective = (typeof ALLOWED_OBJECTIVES)[number];

const ALLOWED_SPECIAL_CATEGORIES = [
  "HOUSING",
  "EMPLOYMENT",
  "CREDIT",
  "ISSUES_ELECTIONS_POLITICS",
  "ONLINE_GAMBLING_AND_GAMING",
  "FINANCIAL_PRODUCTS_SERVICES",
] as const;

interface RequestBody {
  name?: string;
  objective?: string;
  special_ad_categories?: string[];
  status?: "PAUSED" | "ACTIVE";
  buying_type?: "AUCTION" | "RESERVED";
  // Whether budget is shared at the campaign level (CBO/Advantage campaign
  // budget) vs. set per ad set (ABO). Meta now REQUIRES this to be specified
  // explicitly on create when no campaign-level budget is sent. We default to
  // false (ABO — each ad set carries its own budget), which is how this
  // function is used (it never sets a campaign budget).
  is_adset_budget_sharing_enabled?: boolean;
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

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length === 0) return json(400, { success: false, error: "name required" });

  const objective = body.objective as Objective;
  if (!ALLOWED_OBJECTIVES.includes(objective)) {
    return json(400, {
      success: false,
      error: `objective must be one of: ${ALLOWED_OBJECTIVES.join(", ")}`,
    });
  }

  const specialCategories = Array.isArray(body.special_ad_categories)
    ? body.special_ad_categories.filter((c): c is string => typeof c === "string")
    : [];
  for (const c of specialCategories) {
    if (!ALLOWED_SPECIAL_CATEGORIES.includes(c as typeof ALLOWED_SPECIAL_CATEGORIES[number])) {
      return json(400, {
        success: false,
        error: `unsupported special_ad_category: ${c}`,
      });
    }
  }

  // Default to PAUSED — an unattended creation should never auto-spend.
  const status: "PAUSED" | "ACTIVE" = body.status === "ACTIVE" ? "ACTIVE" : "PAUSED";
  const buyingType = body.buying_type === "RESERVED" ? "RESERVED" : "AUCTION";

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

  // ABO by default (budget set per ad set). Meta rejects create otherwise with
  // "Must specify True or False in is_adset_budget_sharing_enabled".
  const adsetBudgetSharing = body.is_adset_budget_sharing_enabled === true;

  const payload: Record<string, unknown> = {
    name,
    objective,
    status,
    buying_type: buyingType,
    // Meta requires this even when empty — sending [] disables the SAC flag,
    // sending [HOUSING] enables it. Required field as of Marketing API v18+.
    special_ad_categories: specialCategories,
    is_adset_budget_sharing_enabled: adsetBudgetSharing,
  };

  console.log(
    `${LOG} create actor=${actor_email} name="${name}" objective=${objective} sac=[${specialCategories.join(",")}] status=${status}`,
  );

  try {
    const resp = await meta.post<{ id?: string }>(`/${meta.adAccountId}/campaigns`, payload);
    if (!resp || typeof resp.id !== "string" || resp.id.length === 0) {
      return json(502, { success: false, error: "meta_campaign_missing_id", response: resp });
    }
    console.log(`${LOG} ok campaign_id=${resp.id}`);

    // Audit log (non-fatal if it fails)
    try {
      await supabase.from("meta_actions_log").insert({
        actor_email,
        action_type: "create_campaign",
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
      campaign_id: resp.id,
      name,
      objective,
      status,
      special_ad_categories: specialCategories,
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
      return json(code, { success: false, error: `meta_create_campaign_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
