// admin-ads-meta-diagnose — one-shot diagnostic for Meta Ads launch failures.
//
// Hits Graph API with the same env vars admin-meta-launch-ad uses
// (META_ACCESS_TOKEN, META_AD_ACCOUNT_ID, META_PAGE_ID,
// META_INSTAGRAM_ACTOR_ID) and verifies, in order:
//
//   1. Token is valid + which scopes it has
//   2. The Page is reachable and has an instagram_business_account linked
//   3. The configured IG actor matches the Page's linked IG (or env override)
//   4. The IG actor is assigned to the Ad Account (the actual cause of #100
//      "must be a valid Instagram account id" when the ID is well-formed)
//   5. The Page is assigned to the Ad Account
//
// Auth: service-role bearer only.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const LOG = "[admin-ads-meta-diagnose]";
const GRAPH = "https://graph.facebook.com/v19.0";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface Check {
  name: string;
  ok: boolean | null; // null = skipped because a prior check failed
  detail: string;
  raw?: unknown;
}

async function graphGet(path: string, token: string, params: Record<string, string> = {}): Promise<{ ok: boolean; status: number; body: any }> {
  const qs = new URLSearchParams({ ...params, access_token: token });
  const url = `${GRAPH}${path}?${qs.toString()}`;
  try {
    const resp = await fetch(url);
    const body = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, body };
  } catch (err) {
    return { ok: false, status: 0, body: { error: { message: err instanceof Error ? err.message : String(err) } } };
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  // Service-role bearer only.
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const authHeader = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ") || authHeader.slice(7).trim() !== supabaseServiceKey) {
    return json(401, { success: false, error: "unauthorized" });
  }

  const accessToken = Deno.env.get("META_ACCESS_TOKEN") ?? "";
  const adAccountIdRaw = Deno.env.get("META_AD_ACCOUNT_ID") ?? "";
  const pageId = Deno.env.get("META_PAGE_ID") ?? "";
  const igActorEnv = Deno.env.get("META_INSTAGRAM_ACTOR_ID") ?? "";

  const adAccountId = adAccountIdRaw.startsWith("act_") ? adAccountIdRaw : `act_${adAccountIdRaw}`;

  const config = {
    META_ACCESS_TOKEN: accessToken ? `set (${accessToken.length} chars)` : "MISSING",
    META_AD_ACCOUNT_ID: adAccountIdRaw || "MISSING",
    META_PAGE_ID: pageId || "MISSING",
    META_INSTAGRAM_ACTOR_ID: igActorEnv || "(unset — would fall back to Page's IG)",
  };

  if (!accessToken || !adAccountIdRaw || !pageId) {
    return json(400, {
      success: false,
      config,
      error: "missing one or more required env vars (META_ACCESS_TOKEN, META_AD_ACCOUNT_ID, META_PAGE_ID)",
    });
  }

  const checks: Check[] = [];

  // 1. Token validity + scopes via /debug_token (uses the same token to inspect itself).
  let tokenScopes: string[] = [];
  let tokenUserId: string | null = null;
  {
    const r = await graphGet("/debug_token", accessToken, { input_token: accessToken });
    const data = r.body?.data ?? {};
    if (r.ok && data?.is_valid) {
      tokenScopes = Array.isArray(data?.scopes) ? data.scopes : [];
      tokenUserId = data?.user_id ?? null;
      const required = ["ads_management", "business_management", "instagram_basic", "pages_show_list"];
      const missing = required.filter((s) => !tokenScopes.includes(s));
      checks.push({
        name: "1_token_valid_and_scoped",
        ok: missing.length === 0,
        detail: missing.length === 0
          ? `Token valid. user_id=${tokenUserId}. Has all required scopes: ${required.join(", ")}.`
          : `Token valid but MISSING scopes: ${missing.join(", ")}. Has: ${tokenScopes.join(", ") || "(none)"}.`,
        raw: { scopes: tokenScopes, user_id: tokenUserId, app_id: data?.app_id, expires_at: data?.expires_at },
      });
    } else {
      const errMsg = r.body?.error?.message ?? r.body?.data?.error?.message ?? `http_${r.status}`;
      checks.push({
        name: "1_token_valid_and_scoped",
        ok: false,
        detail: `Token invalid or unable to introspect: ${errMsg}. Re-mint META_ACCESS_TOKEN.`,
        raw: r.body,
      });
      // Bail early — every downstream check needs a working token.
      return json(200, { success: false, config, checks, verdict: "Token is the blocker. Fix step 1 first." });
    }
  }

  // 2. Page reachable + IG linked.
  let pageLinkedIgId: string | null = null;
  let pageName: string | null = null;
  {
    const r = await graphGet(`/${pageId}`, accessToken, { fields: "name,instagram_business_account" });
    if (!r.ok) {
      const errMsg = r.body?.error?.message ?? `http_${r.status}`;
      checks.push({
        name: "2_page_reachable",
        ok: false,
        detail: `Cannot fetch Page ${pageId}: ${errMsg}. Token may not have access to this Page (Business Settings → Pages must include it).`,
        raw: r.body,
      });
    } else {
      pageName = r.body?.name ?? null;
      pageLinkedIgId = r.body?.instagram_business_account?.id ?? null;
      checks.push({
        name: "2_page_reachable",
        ok: pageLinkedIgId !== null,
        detail: pageLinkedIgId
          ? `Page "${pageName}" (${pageId}) reachable. Linked IG account: ${pageLinkedIgId}.`
          : `Page "${pageName}" (${pageId}) reachable but NO instagram_business_account linked. Connect an IG Business account to this Page in Meta Business Suite.`,
        raw: r.body,
      });
    }
  }

  // 3. Configured IG actor matches Page's linked IG.
  const expectedIgActor = igActorEnv || pageLinkedIgId || "";
  if (igActorEnv && pageLinkedIgId) {
    checks.push({
      name: "3_ig_actor_matches_page",
      ok: igActorEnv === pageLinkedIgId,
      detail: igActorEnv === pageLinkedIgId
        ? `META_INSTAGRAM_ACTOR_ID (${igActorEnv}) matches the Page's linked IG.`
        : `MISMATCH: META_INSTAGRAM_ACTOR_ID=${igActorEnv} but Page's linked IG=${pageLinkedIgId}. Either update the env var to ${pageLinkedIgId}, or unset it to use the Page fallback.`,
    });
  } else if (igActorEnv && !pageLinkedIgId) {
    checks.push({
      name: "3_ig_actor_matches_page",
      ok: null,
      detail: "Skipped — Page has no linked IG to compare against.",
    });
  } else {
    checks.push({
      name: "3_ig_actor_matches_page",
      ok: true,
      detail: `META_INSTAGRAM_ACTOR_ID is unset. Will fall back to Page's linked IG (${pageLinkedIgId ?? "none"}).`,
    });
  }

  // 4. IG actor assigned to the Ad Account (the most common cause of #100).
  if (expectedIgActor) {
    const r = await graphGet(`/${adAccountId}/instagram_accounts`, accessToken, { fields: "id,username", limit: "200" });
    if (!r.ok) {
      const errMsg = r.body?.error?.message ?? `http_${r.status}`;
      checks.push({
        name: "4_ig_assigned_to_ad_account",
        ok: false,
        detail: `Cannot list IG accounts on ad account ${adAccountId}: ${errMsg}. Token may lack ads_management or access to this ad account.`,
        raw: r.body,
      });
    } else {
      const list: Array<{ id: string; username?: string }> = r.body?.data ?? [];
      const match = list.find((a) => a.id === expectedIgActor);
      checks.push({
        name: "4_ig_assigned_to_ad_account",
        ok: !!match,
        detail: match
          ? `IG ${expectedIgActor} (@${match.username ?? "?"}) IS assigned to ad account ${adAccountId}.`
          : `IG ${expectedIgActor} is NOT assigned to ad account ${adAccountId}. THIS IS THE LIKELY ROOT CAUSE of "(#100) must be a valid Instagram account id". Fix: Business Settings → Accounts → Instagram Accounts → select the IG → Add Assets → assign to ${adAccountId}.`,
        raw: { ad_account_ig_accounts: list, looking_for: expectedIgActor },
      });
    }
  } else {
    checks.push({
      name: "4_ig_assigned_to_ad_account",
      ok: null,
      detail: "Skipped — no IG actor to verify.",
    });
  }

  // 5. Page assigned to the Ad Account.
  {
    const r = await graphGet(`/${adAccountId}/promote_pages`, accessToken, { fields: "id,name", limit: "200" });
    if (!r.ok) {
      // Some accounts don't expose promote_pages; try assigned_pages as a softer fallback.
      const fb = await graphGet(`/${adAccountId}`, accessToken, { fields: "name,account_status" });
      checks.push({
        name: "5_page_assigned_to_ad_account",
        ok: null,
        detail: `Could not list ad-account pages directly (${r.body?.error?.message ?? `http_${r.status}`}). Ad account basic info: ${JSON.stringify(fb.body)}.`,
        raw: r.body,
      });
    } else {
      const list: Array<{ id: string; name?: string }> = r.body?.data ?? [];
      const match = list.find((p) => p.id === pageId);
      checks.push({
        name: "5_page_assigned_to_ad_account",
        ok: !!match,
        detail: match
          ? `Page ${pageId} ("${match.name ?? "?"}") is assigned to ad account ${adAccountId}.`
          : `Page ${pageId} is NOT in the ad account's promote_pages list. Assign it in Business Settings → Accounts → Ad Accounts → People & Assets → Pages.`,
        raw: { ad_account_pages: list, looking_for: pageId },
      });
    }
  }

  // Verdict.
  const failed = checks.filter((c) => c.ok === false);
  let verdict: string;
  if (failed.length === 0) {
    verdict = "All checks pass. If creative still 400s, capture the fbtrace_id and open a Meta support ticket — the asset graph looks correct from here.";
  } else {
    verdict = `${failed.length} check(s) failed: ${failed.map((c) => c.name).join(", ")}. Start with the first failed check.`;
  }

  return json(200, {
    success: failed.length === 0,
    config,
    checks,
    verdict,
  });
});
