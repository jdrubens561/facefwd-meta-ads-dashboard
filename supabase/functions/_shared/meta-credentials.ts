// Resolves the Meta (Marketing API) credentials to use for a given request.
//
// Resolution order:
//   1. If userId is provided, look up the user's primary meta_ads_integrations
//      row. If found and active, use that token + ad account.
//   2. Fall back to env vars (META_ACCESS_TOKEN + META_AD_ACCOUNT_ID). This
//      keeps the existing single-tenant cron path working unchanged.
//   3. If neither is available, throw.
//
// Why this exists: each Meta edge function used to read env vars directly.
// As we onboard external users to the Ads dashboard via the Connect Meta
// flow (see meta-ads-auth + useFacebookAdsSDK), we want their connected
// token to drive insight pulls and mutations — not the founder's hardcoded
// env-var token. The fallback keeps the cron and existing dashboard path
// intact while user connections roll in.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export interface MetaCreds {
  accessToken: string;
  adAccountId: string;
  source: "user" | "env";
  userId: string | null;
}

export async function resolveMetaCredentials(
  supabase: SupabaseClient,
  userId: string | null,
): Promise<MetaCreds> {
  if (userId) {
    const { data, error } = await supabase
      .from("meta_ads_integrations")
      .select("user_access_token, ad_account_id")
      .eq("user_id", userId)
      .eq("is_primary", true)
      .eq("is_active", true)
      .maybeSingle();

    if (error) {
      console.warn(
        `[meta-credentials] lookup error for user=${userId}: ${error.message}`,
      );
    } else if (data?.user_access_token && data?.ad_account_id) {
      console.log(
        `[meta-credentials] using user connection for user=${userId} ad_account=${data.ad_account_id}`,
      );
      return {
        accessToken: data.user_access_token,
        adAccountId: data.ad_account_id,
        source: "user",
        userId,
      };
    }
  }

  const envToken = Deno.env.get("META_ACCESS_TOKEN");
  const envAdAccount = Deno.env.get("META_AD_ACCOUNT_ID");
  if (!envToken || !envAdAccount) {
    throw new Error(
      "No Meta credentials available — connect a Meta Ads account or set META_ACCESS_TOKEN + META_AD_ACCOUNT_ID env vars",
    );
  }
  console.log(
    `[meta-credentials] using env fallback (user=${userId ?? "cron"})`,
  );
  return {
    accessToken: envToken,
    adAccountId: envAdAccount,
    source: "env",
    userId: null,
  };
}
