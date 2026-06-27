// admin-meta-list-ad-sets — populates the ad-set picker in AdminAds.
//
// Returns live ad sets from Meta's Marketing API for META_AD_ACCOUNT_ID,
// joined with their parent campaign name. Replaces the old client-side query
// against meta_insights_daily, which only knew about ad sets that had already
// accumulated insights — so newly-created ad sets weren't selectable and the
// admin had to paste the raw ID.
//
// Auth: matches admin-meta-launch-ad — admin JWT + email allowlist, with a
// CRON_SECRET escape hatch for local testing.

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

const LOG = "[admin-meta-list-ad-sets]";

interface AuthResult { actor_email: string; user_id: string | null; }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function authenticate(req: Request, supabase: SupabaseClient): Promise<AuthResult | Response> {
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

interface MetaAdSet {
  id: string;
  name?: string;
  status?: string;
  effective_status?: string;
  campaign_id?: string;
  campaign?: { id?: string; name?: string };
  daily_budget?: string;
  lifetime_budget?: string;
}

// Status priority for sort: ACTIVE first, then everything else, ARCHIVED/DELETED last.
function statusRank(status: string | undefined): number {
  switch (status) {
    case "ACTIVE": return 0;
    case "PAUSED": return 1;
    case "CAMPAIGN_PAUSED":
    case "ADSET_PAUSED": return 2;
    case "PENDING_REVIEW":
    case "IN_PROCESS": return 3;
    case "DISAPPROVED":
    case "WITH_ISSUES": return 4;
    case "ARCHIVED": return 8;
    case "DELETED": return 9;
    default: return 5;
  }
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

  const pageId = Deno.env.get("META_PAGE_ID");
  if (!pageId) {
    return json(500, { success: false, error: "missing META_PAGE_ID" });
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
    pageId,
  });
  const adAcct = meta.adAccountId;

  try {
    // Pull non-archived/deleted ad sets with parent campaign name in one round-trip
    // via field expansion (`campaign{name}`). Limit 200 — covers FaceFwd's
    // current scale; if we ever exceed that, follow `paging.next`.
    const resp = await meta.get<{ data?: MetaAdSet[] }>(
      `/${adAcct}/adsets`,
      {
        fields: "id,name,status,effective_status,campaign_id,campaign{name},daily_budget,lifetime_budget",
        limit: "200",
      },
    );
    const raw: MetaAdSet[] = resp?.data ?? [];

    const adSets = raw
      .map((a) => ({
        id: a.id,
        name: a.name ?? a.id,
        status: a.effective_status ?? a.status ?? "UNKNOWN",
        campaign_name: a.campaign?.name ?? null,
        daily_budget_cents: a.daily_budget ? Number(a.daily_budget) : null,
        lifetime_budget_cents: a.lifetime_budget ? Number(a.lifetime_budget) : null,
      }))
      .sort((a, b) => {
        const r = statusRank(a.status) - statusRank(b.status);
        if (r !== 0) return r;
        return a.name.localeCompare(b.name);
      });

    console.log(`${LOG} returned ${adSets.length} ad sets for ${adAcct}`);
    return json(200, { success: true, ad_sets: adSets });
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      return json(503, {
        success: false,
        error: "meta_usage_ceiling_reached",
        details: { usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } },
      });
    }
    if (err instanceof MetaApiError) {
      const code = err.status || (err.isTransient ? 502 : 400);
      return json(code, { success: false, error: `meta_adsets_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} unexpected error:`, msg);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
