// admin-meta-list-custom-audiences — populates the custom-audience picker
// in the create-ad-set dialog. Returns the connected ad account's
// custom audiences (READY-state only by default; pass include_all=true for
// any state — useful when you need to re-include a recently-created
// audience that's still building).
//
// Auth: same admin JWT + email allowlist as the rest of the admin-meta-*
// functions.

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

const LOG = "[admin-meta-list-custom-audiences]";

interface AuthResult { actor_email: string; user_id: string | null; }

interface MetaCustomAudience {
  id: string;
  name?: string;
  subtype?: string;          // CUSTOM, LOOKALIKE, WEBSITE, etc.
  approximate_count_lower_bound?: number;
  approximate_count_upper_bound?: number;
  operation_status?: { code?: number; description?: string };
  description?: string;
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
    const all: MetaCustomAudience[] = [];
    for await (const page of meta.paginate<MetaCustomAudience>(
      `/${meta.adAccountId}/customaudiences`,
      {
        fields: "id,name,subtype,approximate_count_lower_bound,approximate_count_upper_bound,operation_status,description",
        limit: 200,
      },
    )) {
      for (const a of page) all.push(a);
    }

    const audiences = all
      .map((a) => ({
        id: a.id,
        name: a.name ?? a.id,
        subtype: a.subtype ?? null,
        approximate_size: a.approximate_count_lower_bound ?? null,
        operation_status: a.operation_status?.description ?? null,
        description: a.description ?? null,
        // 200 = active/ready in Meta's docs. Anything else means the
        // audience is still building, expired, or errored.
        is_ready: a.operation_status?.code === 200,
      }))
      // Ready first, then by name.
      .sort((a, b) => {
        if (a.is_ready !== b.is_ready) return a.is_ready ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    console.log(`${LOG} returned ${audiences.length} custom audiences`);
    return json(200, { success: true, audiences });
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
        error: `meta_customaudiences_failed: ${err.message}`,
        details: err.body,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} unexpected:`, msg);
    return json(500, { success: false, error: `unexpected: ${msg}` });
  }
});
