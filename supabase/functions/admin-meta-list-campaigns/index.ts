// admin-meta-list-campaigns — populates the parent-campaign picker in
// the create-ad-set dialog. Returns active + paused campaigns from the
// connected ad account, sorted ACTIVE first.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createMetaClient, MetaApiError, MetaUsageCeilingReached } from "../_shared/meta_client.ts";
import { resolveMetaCredentials } from "../_shared/meta-credentials.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name, x-cron-secret",
};

const LOG = "[admin-meta-list-campaigns]";

interface AuthResult { actor_email: string; user_id: string | null; }

interface MetaCampaign {
  id: string;
  name?: string;
  status?: string;
  effective_status?: string;
  objective?: string;
  special_ad_categories?: string[];
  daily_budget?: string;     // Meta returns budget as a stringified integer in cents
  lifetime_budget?: string;
}

function statusRank(s: string | undefined): number {
  switch (s) {
    case "ACTIVE": return 0;
    case "PAUSED": return 1;
    case "PENDING_REVIEW":
    case "IN_PROCESS": return 2;
    case "DISAPPROVED":
    case "WITH_ISSUES": return 3;
    case "ARCHIVED": return 8;
    case "DELETED": return 9;
    default: return 5;
  }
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
  if (req.method !== "POST" && req.method !== "GET") {
    return json(405, { success: false, error: "method_not_allowed" });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const authResult = await authenticate(req, supabase);
  if (authResult instanceof Response) return authResult;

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

  try {
    const resp = await meta.get<{ data?: MetaCampaign[] }>(
      `/${meta.adAccountId}/campaigns`,
      {
        fields: "id,name,status,effective_status,objective,special_ad_categories,daily_budget,lifetime_budget",
        limit: "200",
      },
    );
    const raw: MetaCampaign[] = resp?.data ?? [];

    const campaigns = raw
      .map((c) => ({
        id: c.id,
        name: c.name ?? c.id,
        status: c.effective_status ?? c.status ?? "UNKNOWN",
        objective: c.objective ?? null,
        special_ad_categories: Array.isArray(c.special_ad_categories) ? c.special_ad_categories : [],
        daily_budget_cents: c.daily_budget ? Number(c.daily_budget) : null,
        lifetime_budget_cents: c.lifetime_budget ? Number(c.lifetime_budget) : null,
      }))
      .sort((a, b) => {
        const r = statusRank(a.status) - statusRank(b.status);
        if (r !== 0) return r;
        return a.name.localeCompare(b.name);
      });

    console.log(`${LOG} returned ${campaigns.length} campaigns`);
    return json(200, { success: true, campaigns });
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
      return json(code, {
        success: false,
        error: `meta_campaigns_failed: ${err.message}`,
        details: err.body,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
