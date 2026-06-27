// admin-meta-mutate — Phase 2b of the FaceFWD Meta Ads Dashboard.
//
// Single-purpose: pause/activate an existing Meta ad on behalf of an
// authenticated admin, OR dismiss an ad_recommendations row without touching
// Meta. Every attempt (success or failure) is written to meta_actions_log.
//
// Auth: x-cron-secret (parity only — not used in prod) OR Bearer JWT of a
// profiles.user_type='admin' user whose email is in a hardcoded allowlist.
// The email allowlist is a server-side gate IN ADDITION to the admin profile
// check — being an admin alone is insufficient for mutation endpoints.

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

const LOG = "[admin-meta-mutate]";

type Action = "pause" | "activate";
type EntityType = "ad" | "adset" | "campaign";

interface RequestBody {
  ad_id?: string;
  entity_type?: EntityType; // default: "ad" — preserves existing callers
  action?: Action;
  recommendation_id?: number;
  dismiss_recommendation_id?: number;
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
    console.log(`${LOG} auth: cron path`);
    return { actor_email: "system@cron", user_id: null };
  }
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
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
            return { actor_email: email, user_id: userData.user.id };
          }
          console.warn(`${LOG} auth: rejected (email=${email} not authorized via is_ads_authorized)`);
        }
      }
    }
  }
  console.warn(`${LOG} auth: rejected`);
  return json(401, { success: false, error: "unauthorized" });
}

async function writeAuditLog(
  supabase: SupabaseClient,
  row: {
    actor_email: string;
    action_type: "pause" | "activate" | "dismiss";
    ad_id: string | null;
    request_payload: unknown;
    response: unknown;
    status_code: number;
  },
): Promise<void> {
  const { error } = await supabase.from("meta_actions_log").insert(row);
  if (error) {
    // Non-fatal: the Meta mutation already happened; we surface the log error
    // in the function logs but do not change the response to the client.
    console.error(`${LOG} audit log insert failed (non-fatal):`, error.message);
  } else {
    console.log(`${LOG} audit log written action=${row.action_type} ad_id=${row.ad_id ?? "-"} status=${row.status_code}`);
  }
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

  // 1. Auth
  const authResult = await authenticate(req, supabase);
  if (authResult instanceof Response) return authResult;
  const { actor_email } = authResult;

  // 2. Body
  let body: RequestBody = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw);
  } catch {
    return json(400, { success: false, error: "invalid_json_body" });
  }

  // Reject ambiguous bodies that specify BOTH a mutation action and a dismiss id.
  // These paths are mutually exclusive — force the caller to pick one.
  if (body.dismiss_recommendation_id !== undefined && body.action !== undefined) {
    return json(400, {
      success: false,
      error: "action and dismiss_recommendation_id are mutually exclusive — send one or the other",
    });
  }

  const isDismissOnly = body.dismiss_recommendation_id !== undefined && body.action === undefined;

  if (!isDismissOnly) {
    if (body.action !== "pause" && body.action !== "activate") {
      return json(400, { success: false, error: "action must be 'pause' or 'activate' (or provide dismiss_recommendation_id for dismiss-only)" });
    }
    if (!body.ad_id || typeof body.ad_id !== "string") {
      return json(400, { success: false, error: "ad_id required (string)" });
    }
  }

  if (isDismissOnly) {
    if (typeof body.dismiss_recommendation_id !== "number" || !Number.isFinite(body.dismiss_recommendation_id)) {
      return json(400, { success: false, error: "dismiss_recommendation_id must be a number" });
    }
  }

  const entityType: EntityType = body.entity_type ?? "ad";
  if (!isDismissOnly && !["ad", "adset", "campaign"].includes(entityType)) {
    return json(400, { success: false, error: "entity_type must be one of: ad, adset, campaign" });
  }

  console.log(`${LOG} pre-meta actor=${actor_email} action=${body.action ?? "dismiss"} entity=${entityType} id=${body.ad_id ?? "-"} rec_id=${body.recommendation_id ?? "-"} dismiss_rec_id=${body.dismiss_recommendation_id ?? "-"}`);

  // 3. Dismiss-only path (no Meta call)
  if (isDismissOnly) {
    const recId = body.dismiss_recommendation_id!;
    const dismissPayload = { dismiss_recommendation_id: recId };
    const { error: updErr } = await supabase
      .from("ad_recommendations")
      .update({ dismissed_at: new Date().toISOString() })
      .eq("id", recId);
    if (updErr) {
      console.error(`${LOG} dismiss update failed:`, updErr.message);
      await writeAuditLog(supabase, {
        actor_email,
        action_type: "dismiss",
        ad_id: null,
        request_payload: dismissPayload,
        response: { error: updErr.message },
        status_code: 500,
      });
      return json(500, { success: false, error: `dismiss_update_failed: ${updErr.message}` });
    }
    await writeAuditLog(supabase, {
      actor_email,
      action_type: "dismiss",
      ad_id: null,
      request_payload: dismissPayload,
      response: { dismissed: true, recommendation_id: recId },
      status_code: 200,
    });
    console.log(`${LOG} dismiss ok rec_id=${recId}`);
    return json(200, { success: true, dismissed: true, recommendation_id: recId, actor_email });
  }

  // 4. Mutation path (Meta call). Same Meta endpoint shape for ads, ad sets,
  // and campaigns — POST /{id} with {status}. The entity_type is stamped on
  // the audit log payload for traceability.
  const action = body.action as Action;
  const ad_id = body.ad_id as string;
  const metaStatus = action === "pause" ? "PAUSED" : "ACTIVE";
  const metaBody = { status: metaStatus, _entity_type: entityType };
  // Strip the bookkeeping field before sending to Meta.
  const metaPayload = { status: metaStatus };

  let creds;
  try {
    creds = await resolveMetaCredentials(supabase, authResult.user_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} ${msg}`);
    return json(500, { success: false, error: msg });
  }
  const meta = createMetaClient({
    accessToken: creds.accessToken,
    adAccountId: creds.adAccountId,
  });

  let metaResponse: unknown = null;
  let metaStatusCode = 0;
  let metaError: MetaApiError | null = null;
  let usageCeilingErr: MetaUsageCeilingReached | null = null;

  try {
    metaResponse = await meta.post<{ success?: boolean }>(`/${ad_id}`, metaPayload);
    metaStatusCode = 200;
    console.log(`${LOG} meta ok ad_id=${ad_id} status=${metaStatus}`);
  } catch (err) {
    if (err instanceof MetaUsageCeilingReached) {
      usageCeilingErr = err;
      metaStatusCode = 503;
      metaResponse = { error: "usage_ceiling", usage: { ...err.snapshot, observedAt: err.snapshot.observedAt.toISOString() } };
      console.warn(`${LOG} meta usage ceiling reached`);
    } else if (err instanceof MetaApiError) {
      metaError = err;
      metaStatusCode = err.status || (err.isTransient ? 502 : 400);
      metaResponse = err.body ?? { error: { message: err.message } };
      console.error(`${LOG} meta error ad_id=${ad_id} status=${err.status} transient=${err.isTransient} msg=${err.message}`);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      metaStatusCode = 500;
      metaResponse = { error: { message: `unexpected: ${msg}` } };
      console.error(`${LOG} meta unexpected error:`, msg);
    }
  }

  // 5. Audit log (always) — write BEFORE responding.
  await writeAuditLog(supabase, {
    actor_email,
    action_type: action,
    ad_id,
    request_payload: metaBody,
    response: metaResponse,
    status_code: metaStatusCode,
  });

  // 6. Usage ceiling → 503
  if (usageCeilingErr) {
    return json(503, {
      success: false,
      error: "meta_usage_ceiling_reached",
      usage: { ...usageCeilingErr.snapshot, observedAt: usageCeilingErr.snapshot.observedAt.toISOString() },
    });
  }

  // 7. Meta error → 400 (fatal) or 502 (transient, retries exhausted)
  if (metaError) {
    const fbtraceId = metaError.body && typeof metaError.body === "object" && "error" in (metaError.body as object)
      ? (metaError.body as { error?: { fbtrace_id?: string } }).error?.fbtrace_id
      : undefined;
    if (metaError.isTransient) {
      return json(502, {
        success: false,
        error: `meta_api_transient: ${metaError.message}`,
        fbtrace_id: fbtraceId,
        status: metaError.status,
      });
    }
    return json(400, {
      success: false,
      error: `meta_api_fatal: ${metaError.message}`,
      fbtrace_id: fbtraceId,
      status: metaError.status,
    });
  }

  // 8. Unexpected non-MetaApiError fall-through
  if (metaStatusCode !== 200) {
    return json(500, { success: false, error: "unexpected_meta_outcome", response: metaResponse });
  }

  // 9. Optionally update ad_recommendations (non-fatal)
  let recommendation_updated: boolean | undefined = undefined;
  if (typeof body.recommendation_id === "number" && Number.isFinite(body.recommendation_id)) {
    const recId = body.recommendation_id;
    const { error: recErr } = await supabase
      .from("ad_recommendations")
      .update({ acted_on_at: new Date().toISOString(), action_taken: action })
      .eq("id", recId);
    if (recErr) {
      console.error(`${LOG} rec update failed (non-fatal) rec_id=${recId}:`, recErr.message);
      recommendation_updated = false;
    } else {
      console.log(`${LOG} rec update ok rec_id=${recId} action=${action}`);
      recommendation_updated = true;
    }
  }

  // 10. Success response
  console.log(`${LOG} SUCCESS ad_id=${ad_id} action=${action} actor=${actor_email}`);
  return json(200, {
    success: true,
    ad_id,
    action,
    meta_status: metaStatus,
    actor_email,
    ...(recommendation_updated !== undefined ? { recommendation_updated } : {}),
  });
});
