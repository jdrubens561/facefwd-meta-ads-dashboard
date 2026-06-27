// meta-ads-auth — separate Meta OAuth flow for the Ads dashboard.
//
// Why separate from facebook-auth:
//   The autopilot OAuth (facebook-auth) requests page + IG scopes only.
//   This function handles the additional ads_read + ads_management scopes
//   so a regular user connecting autopilot never sees the ads consent
//   dialog. The two flows write to different tables and can be revoked
//   independently.
//
// Actions:
//   exchange_token  — short-lived → long-lived user token, verify ads scopes,
//                     list ad accounts via /me/adaccounts, return them so the
//                     UI can show a picker. Does NOT yet store an ad-account
//                     row — caller follows up with `select_account`.
//   select_account  — write the picked ad account into meta_ads_integrations
//                     and mark it primary.
//   disconnect      — delete all rows for this user.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-application-name",
};

const FACEBOOK_APP_ID = Deno.env.get("FACEBOOK_APP_ID");
const FACEBOOK_APP_SECRET = Deno.env.get("FACEBOOK_APP_SECRET");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const REQUIRED_ADS_SCOPES = ["ads_read", "ads_management"];

async function loggedFetch(label: string, url: string): Promise<any> {
  const safeUrl = url
    .replace(/access_token=[^&]+/g, "access_token=***")
    .replace(/fb_exchange_token=[^&]+/g, "fb_exchange_token=***")
    .replace(/client_secret=[^&]+/g, "client_secret=***");
  console.log(`[FETCH] ${label} → ${safeUrl}`);
  const resp = await fetch(url);
  console.log(`[FETCH] ${label} ← HTTP ${resp.status}`);
  const json = await resp.json();
  if (!resp.ok || json?.error) {
    console.error(`[FETCH ERROR] ${label}:`, JSON.stringify(json));
  }
  return json;
}

async function fetchAllPages(label: string, startUrl: string): Promise<any[]> {
  let all: any[] = [];
  let nextUrl: string | null = startUrl;
  let page = 0;
  while (nextUrl) {
    page++;
    const data = await loggedFetch(`${label} [page ${page}]`, nextUrl);
    if (data.error) break;
    const items: any[] = data.data || [];
    all = all.concat(items);
    nextUrl = data.paging?.next || null;
  }
  console.log(`[PAGINATE] ${label} TOTAL: ${all.length} items across ${page} page(s)`);
  return all;
}

interface RequestBody {
  action: "exchange_token" | "select_account" | "disconnect";
  user_id: string;
  short_lived_token?: string;
  ad_account_id?: string;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const body = (await req.json()) as RequestBody;
    const { action, user_id } = body;

    if (!user_id) {
      return new Response(JSON.stringify({ error: "user_id is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // ── Disconnect ────────────────────────────────────────────────────────────
    if (action === "disconnect") {
      console.log(`[ADS-DISCONNECT] user: ${user_id}`);
      const { error } = await supabase
        .from("meta_ads_integrations")
        .delete()
        .eq("user_id", user_id);
      if (error) {
        console.error("[ADS-DISCONNECT] error:", JSON.stringify(error));
        return new Response(
          JSON.stringify({ error: "Failed to disconnect Meta Ads" }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ── Select account (after picker) ─────────────────────────────────────────
    if (action === "select_account") {
      const { ad_account_id } = body;
      if (!ad_account_id) {
        return new Response(
          JSON.stringify({ error: "ad_account_id is required" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      console.log(
        `[ADS-SELECT] user: ${user_id} ad_account: ${ad_account_id}`,
      );

      const { data: row, error: lookupErr } = await supabase
        .from("meta_ads_integrations")
        .select("id")
        .eq("user_id", user_id)
        .eq("ad_account_id", ad_account_id)
        .maybeSingle();

      if (lookupErr) {
        console.error("[ADS-SELECT] lookup error:", JSON.stringify(lookupErr));
        return new Response(JSON.stringify({ error: lookupErr.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (!row) {
        return new Response(
          JSON.stringify({
            error:
              "Ad account not found for this user — re-run exchange_token first",
          }),
          {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      const { error: updateErr } = await supabase
        .from("meta_ads_integrations")
        .update({ is_primary: true })
        .eq("id", row.id);

      if (updateErr) {
        console.error("[ADS-SELECT] update error:", JSON.stringify(updateErr));
        return new Response(JSON.stringify({ error: updateErr.message }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      return new Response(
        JSON.stringify({ success: true, ad_account_id }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    // ── Exchange token ────────────────────────────────────────────────────────
    if (action === "exchange_token") {
      const { short_lived_token } = body;
      if (!short_lived_token) {
        return new Response(
          JSON.stringify({ error: "short_lived_token is required" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      if (!FACEBOOK_APP_ID || !FACEBOOK_APP_SECRET) {
        console.error("[ADS-EXCHANGE] Facebook App credentials not configured");
        return new Response(
          JSON.stringify({ error: "Facebook App credentials not configured" }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      console.log(`[ADS-EXCHANGE] user: ${user_id}`);

      // Step 1: short-lived → long-lived user token
      const exchangeUrl =
        `https://graph.facebook.com/v24.0/oauth/access_token?grant_type=fb_exchange_token` +
        `&client_id=${FACEBOOK_APP_ID}` +
        `&client_secret=${FACEBOOK_APP_SECRET}` +
        `&fb_exchange_token=${short_lived_token}`;
      const exchangeData = await loggedFetch("token_exchange", exchangeUrl);

      if (exchangeData.error) {
        return new Response(
          JSON.stringify({
            error: exchangeData.error.message || "Token exchange failed",
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      const longLivedUserToken: string = exchangeData.access_token;
      const tokenExpiresIn: number = exchangeData.expires_in || 5184000;
      const tokenExpiresAt = new Date(
        Date.now() + tokenExpiresIn * 1000,
      ).toISOString();

      // Step 2: verify ads scopes via /debug_token
      const appAccessToken = `${FACEBOOK_APP_ID}|${FACEBOOK_APP_SECRET}`;
      const debug = await loggedFetch(
        "debug_token",
        `https://graph.facebook.com/debug_token?input_token=${encodeURIComponent(longLivedUserToken)}` +
          `&access_token=${encodeURIComponent(appAccessToken)}`,
      );

      const tokenScopes: string[] = debug?.data?.scopes || [];
      const facebookUserId: string | null = debug?.data?.user_id || null;
      const missingAds = REQUIRED_ADS_SCOPES.filter(
        (s) => !tokenScopes.includes(s),
      );

      if (missingAds.length > 0) {
        console.error(
          "[ADS-EXCHANGE] missing required ads scopes:",
          missingAds,
          "have:",
          tokenScopes,
        );
        return new Response(
          JSON.stringify({
            error: `Missing required Meta Ads permissions: ${missingAds.join(", ")}. Approve them in the consent dialog and try again.`,
            missing_scopes: missingAds,
            granted_scopes: tokenScopes,
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      // Step 3: list ad accounts the user has access to
      const adAccounts = await fetchAllPages(
        "me/adaccounts",
        `https://graph.facebook.com/v24.0/me/adaccounts` +
          `?fields=id,account_id,name,account_status,currency,business{id,name}` +
          `&access_token=${encodeURIComponent(longLivedUserToken)}` +
          `&limit=100`,
      );

      if (adAccounts.length === 0) {
        return new Response(
          JSON.stringify({
            error:
              "No ad accounts found for this user. Make sure you have access to at least one ad account in Meta Business Manager.",
          }),
          {
            status: 404,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      // Step 4: clear any existing rows for this user, then upsert one row
      // per ad account. The picker UI will call select_account to mark one
      // primary. If only one account exists, we mark it primary up front.
      console.log(
        `[ADS-EXCHANGE] storing ${adAccounts.length} ad account(s) for user ${user_id}`,
      );

      const { error: deleteErr } = await supabase
        .from("meta_ads_integrations")
        .delete()
        .eq("user_id", user_id);
      if (deleteErr) {
        console.error("[ADS-EXCHANGE] delete error:", JSON.stringify(deleteErr));
      }

      const onlyOne = adAccounts.length === 1;
      const rowsToInsert = adAccounts.map((acc: any) => ({
        user_id,
        facebook_user_id: facebookUserId,
        user_access_token: longLivedUserToken,
        token_expires_at: tokenExpiresAt,
        granted_scopes: tokenScopes,
        ad_account_id: acc.id, // e.g. "act_1234567890"
        ad_account_name: acc.name || null,
        business_id: acc.business?.id || null,
        business_name: acc.business?.name || null,
        currency: acc.currency || null,
        account_status: typeof acc.account_status === "number"
          ? acc.account_status
          : null,
        is_primary: onlyOne,
        is_active: true,
      }));

      const { error: insertErr } = await supabase
        .from("meta_ads_integrations")
        .insert(rowsToInsert);

      if (insertErr) {
        console.error("[ADS-EXCHANGE] insert error:", JSON.stringify(insertErr));
        return new Response(
          JSON.stringify({ error: insertErr.message }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          facebook_user_id: facebookUserId,
          token_expires_at: tokenExpiresAt,
          granted_scopes: tokenScopes,
          ad_accounts: adAccounts.map((acc: any) => ({
            id: acc.id,
            name: acc.name,
            business_name: acc.business?.name || null,
            currency: acc.currency || null,
            account_status: acc.account_status ?? null,
          })),
          auto_selected_ad_account_id: onlyOne ? adAccounts[0].id : null,
        }),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    return new Response(JSON.stringify({ error: "Unknown action" }), {
      status: 400,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("[ADS-AUTH] uncaught:", err);
    const message = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
