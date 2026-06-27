// meta-data-deletion-callback — Facebook calls this endpoint when a user
// removes our app from their Facebook account. We verify the signed_request,
// look up our internal user_id by the Facebook user id, delete every row
// holding their Meta-derived data, and return a JSON envelope with a status
// URL + confirmation code.
//
// Reference: https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback
//
// signed_request format:
//   "<base64url-encoded HMAC-SHA256 signature>.<base64url-encoded JSON payload>"
//   payload contains: { algorithm: "HMAC-SHA256", issued_at, user_id }
//
// Required JSON response:
//   { url: "<status page>", confirmation_code: "<unique code>" }
//
// Public — Facebook posts to this without any of our auth headers. Security
// comes from the HMAC signature using FACEBOOK_APP_SECRET, not from JWT.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-fb-signature",
};

const FACEBOOK_APP_SECRET = Deno.env.get("FACEBOOK_APP_SECRET");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PUBLIC_APP_ORIGIN = Deno.env.get("PUBLIC_APP_ORIGIN") ?? "https://facefwd.ai";

const LOG = "[meta-data-deletion-callback]";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// base64url decode → Uint8Array. Facebook uses URL-safe base64 without padding.
function base64UrlDecode(input: string): Uint8Array {
  let s = input.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time comparison. Returns false on length mismatch.
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

interface DeletionPayload {
  algorithm?: string;
  issued_at?: number;
  user_id?: string;
}

async function verifyAndParse(signedRequest: string, appSecret: string): Promise<DeletionPayload> {
  const parts = signedRequest.split(".");
  if (parts.length !== 2) throw new Error("malformed signed_request — expected sig.payload");
  const [encodedSig, encodedPayload] = parts;

  const expectedSig = base64UrlDecode(encodedSig);
  const payloadBytes = base64UrlDecode(encodedPayload);

  // Compute HMAC-SHA256 of the *encoded* payload (raw string), not the decoded JSON.
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(encodedPayload));
  const actualSig = new Uint8Array(signature);

  if (!timingSafeEqual(expectedSig, actualSig)) {
    throw new Error("signed_request signature mismatch");
  }

  const decoded = new TextDecoder().decode(payloadBytes);
  const json = JSON.parse(decoded) as DeletionPayload;
  if (json.algorithm !== "HMAC-SHA256") {
    throw new Error(`unsupported algorithm: ${json.algorithm}`);
  }
  return json;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  // Facebook requires POST. Accept GET only as a health check.
  if (req.method === "GET") {
    return jsonResponse(200, { ok: true, name: "meta-data-deletion-callback" });
  }
  if (req.method !== "POST") {
    return jsonResponse(405, { error: "method_not_allowed" });
  }

  if (!FACEBOOK_APP_SECRET) {
    console.error(`${LOG} FACEBOOK_APP_SECRET not configured`);
    return jsonResponse(500, { error: "app_secret_not_configured" });
  }

  // Facebook posts as application/x-www-form-urlencoded with a single field.
  let signedRequest: string | null = null;
  const ct = req.headers.get("content-type") ?? "";
  try {
    if (ct.includes("application/x-www-form-urlencoded")) {
      const form = await req.formData();
      const v = form.get("signed_request");
      if (typeof v === "string") signedRequest = v;
    } else if (ct.includes("application/json")) {
      const body = await req.json().catch(() => ({}));
      if (typeof body?.signed_request === "string") signedRequest = body.signed_request;
    } else {
      // Fallback — read raw body and look for signed_request=...
      const raw = await req.text();
      const m = raw.match(/signed_request=([^&]+)/);
      if (m) signedRequest = decodeURIComponent(m[1]);
    }
  } catch (err) {
    console.error(`${LOG} body parse failed:`, err);
    return jsonResponse(400, { error: "body_parse_failed" });
  }

  if (!signedRequest) {
    return jsonResponse(400, { error: "signed_request required" });
  }

  let payload: DeletionPayload;
  try {
    payload = await verifyAndParse(signedRequest, FACEBOOK_APP_SECRET);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${LOG} signature verification failed:`, msg);
    return jsonResponse(400, { error: `signature_verification_failed: ${msg}` });
  }

  const facebookUserId = payload.user_id;
  if (!facebookUserId) {
    return jsonResponse(400, { error: "user_id missing from payload" });
  }

  console.log(`${LOG} processing deletion for facebook_user_id=${facebookUserId}`);

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  // Resolve our internal user_id by joining either integration table on the
  // facebook_user_id. Some users only autopilot, some only ads, some both —
  // any matching row is fine.
  let internalUserId: string | null = null;
  {
    const { data: fbRow } = await supabase
      .from("facebook_integrations")
      .select("user_id")
      .eq("facebook_user_id", facebookUserId)
      .maybeSingle();
    if (fbRow?.user_id) internalUserId = fbRow.user_id;
  }
  if (!internalUserId) {
    const { data: adsRow } = await supabase
      .from("meta_ads_integrations")
      .select("user_id")
      .eq("facebook_user_id", facebookUserId)
      .maybeSingle();
    if (adsRow?.user_id) internalUserId = adsRow.user_id;
  }

  // Whether or not we found a matching account, delete by facebook_user_id.
  // (User could have signed up, deleted their FaceFwd account first, then
  // removed the FB app — no internal user remains, but historical rows tied
  // to that FB user should still be wiped.)
  const facebookDeletes = await Promise.all([
    supabase.from("facebook_integrations").delete().eq("facebook_user_id", facebookUserId),
    supabase.from("meta_ads_integrations").delete().eq("facebook_user_id", facebookUserId),
  ]);
  for (const r of facebookDeletes) {
    if (r.error) console.error(`${LOG} delete by facebook_user_id failed:`, r.error.message);
  }

  // If we found an internal user, also clean up any auto_post toggles + scoped
  // automation prefs that reference Facebook/Instagram. Tokens are gone; the
  // toggles are now no-ops, but we flip them off explicitly so the UI doesn't
  // claim "Facebook auto-post on" with no token behind it.
  if (internalUserId) {
    const { error: settingsErr } = await supabase
      .from("automation_settings")
      .update({
        auto_post_facebook: false,
        auto_post_instagram: false,
        facebook_enabled: false,
        instagram_enabled: false,
        facebook_page_id: null,
        instagram_account_id: null,
        instagram_username: null,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", internalUserId);
    if (settingsErr) {
      console.warn(`${LOG} automation_settings cleanup failed (non-fatal):`, settingsErr.message);
    }
  }

  // Generate a confirmation code Facebook shows the user. Random hex from
  // crypto.getRandomValues — no DB persistence required for App Review;
  // the code is just a token the user can quote if they contact us.
  const codeBytes = new Uint8Array(16);
  crypto.getRandomValues(codeBytes);
  const confirmationCode = bytesToHex(codeBytes);

  console.log(
    `${LOG} done facebook_user_id=${facebookUserId} internal_user_id=${internalUserId ?? "none"} code=${confirmationCode}`,
  );

  return jsonResponse(200, {
    url: `${PUBLIC_APP_ORIGIN}/data-deletion?id=${confirmationCode}`,
    confirmation_code: confirmationCode,
  });
});
