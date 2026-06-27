import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";

// Separate from useFacebookSDK on purpose. The autopilot hook stays at its
// existing scopes (page + IG posting) so a regular user connecting autopilot
// never sees ads_read/ads_management in the consent dialog. This hook is
// only mounted on the AdminAds dashboard.

declare global {
  interface Window {
    FB: any;
    fbAsyncInit: () => void;
  }
}

const FACEBOOK_APP_ID = "1618885435718386";
const SUPABASE_URL = "https://YOUR_PROJECT.supabase.co";

// All scopes needed for the ads dashboard. Includes the autopilot scopes
// because Meta's consent dialog dedupes against what the user already
// granted — they'll only see ads_read/ads_management as new if they've
// already connected autopilot. New connections see everything.
const ADS_SCOPES = [
  "email",
  "public_profile",
  "pages_show_list",
  "pages_read_engagement",
  "business_management",
  "ads_read",
  "ads_management",
].join(",");

export interface MetaAdAccount {
  id: string; // e.g. "act_1234567890"
  name: string | null;
  business_name: string | null;
  currency: string | null;
  account_status: number | null;
  is_primary: boolean;
}

interface State {
  isLoaded: boolean;
  isLoading: boolean;
  isConnecting: boolean;
  isConnected: boolean;
  adAccounts: MetaAdAccount[];
  primaryAdAccountId: string | null;
  facebookUserId: string | null;
  tokenExpiresAt: string | null;
  grantedScopes: string[];
  error: string | null;
}

const INITIAL_STATE: State = {
  isLoaded: false,
  isLoading: true,
  isConnecting: false,
  isConnected: false,
  adAccounts: [],
  primaryAdAccountId: null,
  facebookUserId: null,
  tokenExpiresAt: null,
  grantedScopes: [],
  error: null,
};

export function useFacebookAdsSDK() {
  const { user } = useAuth();
  const [state, setState] = useState<State>(INITIAL_STATE);
  const sdkLoadAttempted = useRef(false);

  // Load existing meta_ads_integrations rows for this user.
  const refreshFromDb = useCallback(async () => {
    if (!user) {
      setState((prev) => ({ ...prev, isLoading: false }));
      return;
    }

    const { data, error } = await supabase
      .from("meta_ads_integrations")
      .select(
        "ad_account_id, ad_account_name, business_name, currency, account_status, is_primary, facebook_user_id, token_expires_at, granted_scopes",
      )
      .eq("user_id", user.id)
      .eq("is_active", true);

    if (error) {
      console.error("[useFacebookAdsSDK] load error:", error);
      setState((prev) => ({ ...prev, isLoading: false, error: error.message }));
      return;
    }

    if (!data || data.length === 0) {
      setState((prev) => ({
        ...prev,
        isLoading: false,
        isConnected: false,
        adAccounts: [],
        primaryAdAccountId: null,
      }));
      return;
    }

    const adAccounts: MetaAdAccount[] = data.map((r) => ({
      id: r.ad_account_id,
      name: r.ad_account_name ?? null,
      business_name: r.business_name ?? null,
      currency: r.currency ?? null,
      account_status: r.account_status ?? null,
      is_primary: !!r.is_primary,
    }));
    const primary = adAccounts.find((a) => a.is_primary);
    const first = data[0];

    setState((prev) => ({
      ...prev,
      isLoading: false,
      isConnected: true,
      adAccounts,
      primaryAdAccountId: primary?.id ?? null,
      facebookUserId: first.facebook_user_id ?? null,
      tokenExpiresAt: first.token_expires_at ?? null,
      grantedScopes: Array.isArray(first.granted_scopes)
        ? (first.granted_scopes as string[])
        : [],
      error: null,
    }));
  }, [user]);

  // Load FB SDK. Defensive — multiple paths to flip isLoaded so blockers
  // surface as a useful error instead of a silent never-loaded state:
  //   1. fbAsyncInit (the canonical FB-callback entrypoint)
  //   2. script.onload + 250ms grace (some envs skip fbAsyncInit)
  //   3. polling window.FB every 200ms for 15s
  //   4. script.onerror → explicit error state
  //   5. 15s timeout → explicit error state
  useEffect(() => {
    if (window.FB) {
      console.log("[useFacebookAdsSDK] window.FB already present, marking loaded");
      setState((prev) => ({ ...prev, isLoaded: true }));
      return;
    }

    if (sdkLoadAttempted.current) {
      console.log("[useFacebookAdsSDK] SDK load already attempted, skipping");
      return;
    }
    sdkLoadAttempted.current = true;

    const initFB = () => {
      if (!window.FB) return false;
      try {
        window.FB.init({
          appId: FACEBOOK_APP_ID,
          cookie: true,
          xfbml: false,
          version: "v24.0",
        });
        console.log("[useFacebookAdsSDK] FB.init OK");
        setState((prev) => ({ ...prev, isLoaded: true, error: null }));
        return true;
      } catch (err) {
        console.error("[useFacebookAdsSDK] FB.init threw:", err);
        return false;
      }
    };

    // Path 1: canonical FB callback.
    window.fbAsyncInit = () => {
      console.log("[useFacebookAdsSDK] fbAsyncInit fired");
      initFB();
    };

    // Path 3: poll window.FB. Catches cases where fbAsyncInit gets
    // overwritten by another hook before it fires, or where the SDK
    // exposes window.FB without invoking the callback.
    const pollStart = Date.now();
    const pollInterval = setInterval(() => {
      if (window.FB) {
        clearInterval(pollInterval);
        if (initFB()) console.log("[useFacebookAdsSDK] caught via poll");
      } else if (Date.now() - pollStart > 15_000) {
        clearInterval(pollInterval);
        console.error(
          "[useFacebookAdsSDK] timed out waiting for window.FB after 15s — likely an ad blocker or network issue",
        );
        setState((prev) => ({
          ...prev,
          isLoaded: false,
          error:
            "Facebook SDK did not load within 15s. Check your ad blocker, Brave Shields, or browser extensions blocking connect.facebook.net.",
        }));
      }
    }, 200);

    // Reuse an existing script tag if any (autopilot's useFacebookSDK
    // mounted it on a previous page). Match SDK only — be careful not to
    // match the Meta Pixel (fbevents.js), which is loaded site-wide for
    // ad tracking and exposes fbq, not window.FB. Without this distinction
    // we'd see the Pixel script tag, assume the SDK is loading, poll for
    // window.FB forever, and time out.
    const existingScript = document.querySelector(
      'script[src*="connect.facebook.net/en_US/sdk.js"]',
    ) as HTMLScriptElement | null;

    if (existingScript) {
      console.log("[useFacebookAdsSDK] script tag already in DOM, polling…");
      // Polling above will pick up window.FB once it's ready.
      return () => clearInterval(pollInterval);
    }

    const script = document.createElement("script");
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    // Path 2: load handler — small grace period for the SDK to expose window.FB.
    script.onload = () => {
      console.log("[useFacebookAdsSDK] sdk.js loaded");
      setTimeout(() => {
        if (window.FB && !window.FB._init_run) initFB();
      }, 250);
    };
    // Path 4: explicit failure.
    script.onerror = () => {
      clearInterval(pollInterval);
      console.error(
        "[useFacebookAdsSDK] sdk.js failed to load — likely blocked by extension or network",
      );
      setState((prev) => ({
        ...prev,
        isLoaded: false,
        error:
          "Facebook SDK script blocked. Disable ad blockers / Brave Shields for this site, then refresh.",
      }));
    };
    document.body.appendChild(script);

    return () => clearInterval(pollInterval);
  }, []);

  // Initial DB sync.
  useEffect(() => {
    refreshFromDb();
  }, [refreshFromDb]);

  // Initiate the OAuth flow with ads scopes.
  const connectAds = useCallback(async (): Promise<{
    adAccounts: MetaAdAccount[];
    autoSelectedAdAccountId: string | null;
  }> => {
    if (!window.FB) throw new Error("Facebook SDK not loaded yet");
    if (!user) throw new Error("Not signed in");

    setState((prev) => ({ ...prev, isConnecting: true, error: null }));

    const shortLivedToken = await new Promise<string>((resolve, reject) => {
      window.FB.login(
        (response: any) => {
          if (response.authResponse?.accessToken) {
            resolve(response.authResponse.accessToken);
          } else {
            reject(new Error("Facebook login was cancelled or denied"));
          }
        },
        {
          scope: ADS_SCOPES,
          return_scopes: true,
          // Re-request so users who already granted autopilot scopes get
          // prompted for the new ads ones explicitly instead of FB silently
          // skipping the dialog.
          auth_type: "rerequest",
        },
      );
    });

    const resp = await fetch(`${SUPABASE_URL}/functions/v1/meta-ads-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "exchange_token",
        user_id: user.id,
        short_lived_token: shortLivedToken,
      }),
    });

    const data = await resp.json();

    if (!resp.ok || data.error) {
      const message = data.error || "Token exchange failed";
      setState((prev) => ({
        ...prev,
        isConnecting: false,
        error: message,
      }));
      throw new Error(message);
    }

    await refreshFromDb();
    setState((prev) => ({ ...prev, isConnecting: false }));

    return {
      adAccounts: (data.ad_accounts || []) as MetaAdAccount[],
      autoSelectedAdAccountId: data.auto_selected_ad_account_id ?? null,
    };
  }, [user, refreshFromDb]);

  const selectAdAccount = useCallback(
    async (adAccountId: string): Promise<void> => {
      if (!user) throw new Error("Not signed in");

      const resp = await fetch(`${SUPABASE_URL}/functions/v1/meta-ads-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "select_account",
          user_id: user.id,
          ad_account_id: adAccountId,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || data.error) {
        throw new Error(data.error || "Failed to select ad account");
      }
      await refreshFromDb();
    },
    [user, refreshFromDb],
  );

  const disconnect = useCallback(async (): Promise<void> => {
    if (!user) return;
    const resp = await fetch(`${SUPABASE_URL}/functions/v1/meta-ads-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "disconnect",
        user_id: user.id,
      }),
    });
    const data = await resp.json();
    if (!resp.ok || data.error) {
      throw new Error(data.error || "Failed to disconnect Meta Ads");
    }
    setState({ ...INITIAL_STATE, isLoaded: state.isLoaded, isLoading: false });
  }, [user, state.isLoaded]);

  return {
    ...state,
    connectAds,
    selectAdAccount,
    disconnect,
    refresh: refreshFromDb,
  };
}
