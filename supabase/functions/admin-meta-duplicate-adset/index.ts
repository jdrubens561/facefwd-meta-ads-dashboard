// admin-meta-duplicate-adset — copy an existing ad set into a new one with
// optional name + budget overrides. Uses Meta's built-in POST /{adset_id}/copies
// endpoint, which preserves targeting / optimization / promoted_object exactly.
//
// Flow:
//   1. POST /{source_id}/copies with deep_copy=false + status_option=PAUSED
//      → returns the new adset id
//   2. (optional) POST /{new_id} with name + budget overrides
//
// deep_copy=false intentionally — we copy ad set structure only, not its ads.
// status_option=PAUSED so an unattended duplicate never starts spending.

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

const LOG = "[admin-meta-duplicate-adset]";

interface RequestBody {
  source_adset_id?: string;
  new_name?: string;
  daily_budget_dollars?: number;
  lifetime_budget_dollars?: number;
  start_time?: string;
  end_time?: string;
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

  const sourceId = typeof body.source_adset_id === "string" ? body.source_adset_id.trim() : "";
  if (!sourceId) return json(400, { success: false, error: "source_adset_id required" });

  if (typeof body.daily_budget_dollars === "number" && typeof body.lifetime_budget_dollars === "number") {
    return json(400, { success: false, error: "send only one of daily_budget_dollars / lifetime_budget_dollars" });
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

  console.log(`${LOG} duplicate actor=${actor_email} source=${sourceId}`);

  // Step 1 — copy ad set.
  let newId: string;
  try {
    const copyPayload: Record<string, unknown> = {
      deep_copy: false,
      status_option: "PAUSED",
    };
    if (body.start_time) copyPayload.start_time = body.start_time;
    if (body.end_time) copyPayload.end_time = body.end_time;

    const copyResp = await meta.post<{ copied_adset_id?: string; ad_object_ids?: Array<{ copied_id?: string }> }>(
      `/${sourceId}/copies`,
      copyPayload,
    );
    // Meta returns the new id under copied_adset_id when copying a single
    // ad set. ad_object_ids is populated when deep_copy=true (covers ads too).
    const copied = copyResp?.copied_adset_id
      ?? copyResp?.ad_object_ids?.[0]?.copied_id
      ?? null;
    if (!copied || typeof copied !== "string") {
      return json(502, { success: false, error: "meta_copy_missing_id", response: copyResp });
    }
    newId = copied;
    console.log(`${LOG} copy ok new_adset_id=${newId}`);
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
      return json(code, { success: false, error: `meta_copy_failed: ${err.message}`, details: err.body });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }

  // Step 2 — apply overrides if any.
  const overridePayload: Record<string, unknown> = {};
  if (typeof body.new_name === "string" && body.new_name.trim().length > 0) {
    overridePayload.name = body.new_name.trim();
  }
  if (typeof body.daily_budget_dollars === "number") {
    const cents = Math.round(body.daily_budget_dollars * 100);
    if (cents < 100) {
      // Already copied; surface but don't roll back. Caller can edit the new ad set.
      return json(400, {
        success: false,
        adset_id: newId,
        error: "daily_budget must be at least $1.00",
      });
    }
    overridePayload.daily_budget = cents;
  }
  if (typeof body.lifetime_budget_dollars === "number") {
    const cents = Math.round(body.lifetime_budget_dollars * 100);
    if (cents < 100) {
      return json(400, {
        success: false,
        adset_id: newId,
        error: "lifetime_budget must be at least $1.00",
      });
    }
    overridePayload.lifetime_budget = cents;
  }

  if (Object.keys(overridePayload).length > 0) {
    try {
      await meta.post<{ success?: boolean }>(`/${newId}`, overridePayload);
      console.log(`${LOG} overrides applied to ${newId} fields=${Object.keys(overridePayload).join(",")}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${LOG} override failed (new ad set is created but unrenamed/budget-unchanged):`, msg);
      // Audit + return partial success — the duplicate happened, only the
      // overrides failed. User can fix in Edit ad set.
      return json(200, {
        success: true,
        adset_id: newId,
        warning: `duplicate_succeeded_overrides_failed: ${msg}`,
      });
    }
  }

  try {
    await supabase.from("meta_actions_log").insert({
      actor_email,
      action_type: "duplicate_adset",
      ad_id: newId,
      request_payload: { source_adset_id: sourceId, ...overridePayload },
      response: { adset_id: newId },
      status_code: 200,
    });
  } catch (auditErr) {
    console.warn(`${LOG} audit log failed (non-fatal):`, auditErr);
  }

  return json(200, {
    success: true,
    adset_id: newId,
    source_adset_id: sourceId,
  });
});
