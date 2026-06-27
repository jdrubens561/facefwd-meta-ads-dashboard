# FaceFWD Meta Ads Engine

A closed-loop Meta (Facebook/Instagram) ads system built to be run by one person
instead of a media-buying team. It measures every ad's full funnel, decides what to
do with each one, generates new creative, and launches it straight into Meta Ads
Manager — then re-links the live performance back to where it came from.

> This repo is an **extract** of the Meta ads module from a larger private product
> (FaceFWD). It's shared to show how the system works, not as a standalone app — the
> dashboard depends on shared UI and infra (shadcn/ui, the Supabase client, generated
> DB types) that live in the main app and aren't included here. All secrets are read
> from environment variables; none are committed.

## The loop

```
        ┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
        │  1 MEASURE  │ ──▶ │   2 DECIDE   │ ──▶ │   3 CREATE   │ ──▶ │   4 LAUNCH   │
        │ pull funnel │     │ rules+Claude │     │ AI variations│     │ → Ads Manager│
        └─────────────┘     └──────────────┘     └──────────────┘     └──────────────┘
               ▲                                                              │
               └──────────────────────  ?ad_id=N re-links  ◀─────────────────┘
```

### 1. Measure — pull each ad's full conversion funnel
- **`supabase/functions/meta-pull-insights/`** — daily job; calls the Meta Marketing
  API and writes per-ad daily stats (spend, impressions, video quartiles, raw
  `actions`) into `meta_insights_daily`.
- **`get_ad_performance_signals` SQL function** — turns the raw `actions` into a
  per-ad funnel: landing-page view → view content → **start trial** → lead →
  purchase. Defined in `supabase/migrations/20260428010000_parameterize_ad_performance_signals.sql`
  and `..._ad_performance_signals_full_funnel.sql`. Handles a real gotcha: this
  account fires `StartTrial` as a **custom** pixel event (the standard one reports 0),
  so results are mapped by `custom_event_type`
  (`..._fix_ad_performance_signals_custom_event_overcount.sql`).
- **`src/pages/AdminAds.tsx`** + **`src/hooks/useAdBacklogPerformance.ts`** — the
  dashboard: per-stage drop-off and cost-per-result by ad set.

### 2. Decide — keep / kill / iterate
- **`supabase/functions/meta-generate-recommendations/`** — daily, idempotent per UTC
  day. Runs a deterministic rules engine (min spend / min age thresholds, watch
  flags), then one Claude (Opus) call per flagged ad to classify it and explain why.
  Writes `ad_recommendations`. Claude failures are non-fatal (rules-only recs still
  write); admin-dismissed items survive re-runs.
- Cron wiring: `supabase/migrations/20260420000000_meta_recs_cron_schedule.sql`
  (uses Supabase Vault for the cron secret — no secret in SQL).

### 3. Create — generate the new creative
For "iterate", the same pass writes concrete variations (angle / hook / body / CTA +
rationale) into `ad_variant_proposals`, which feed `ad_backlog`. Because the parent
product turns a script into an AI-twin talking-head video, a variation can be filmed
by the product — no editor:
- **`admin-ads-generate-variations/`** — AI variation generation
- **`admin-ads-generate-static-image/`**, **`admin-ads-render-template/`** — static creative
- **`admin-ads-generate-video/`**, **`admin-ads-finalize-video/`**, **`admin-ads-list-scenes/`** — video creative

### 4. Launch — push directly into Meta Ads Manager
Over the Meta Marketing API:
- **`admin-meta-create-campaign/`** → **`admin-meta-create-adset/`** →
  **`admin-meta-launch-ad/`** (creates the ad creative via `/act_{id}/adcreatives`, then the ad).
- Supporting: **`admin-meta-list-campaigns/`**, **`-list-ad-sets/`**,
  **`-get-adset/`**, **`-edit-campaign/`**, **`-edit-adset/`**, **`-duplicate-adset/`**,
  **`-list-custom-audiences/`**, **`-mutate/`**, **`admin-ads-meta-diagnose/`**.
- The launched ad's destination URL carries `?ad_id=N`, which is how step 1 later
  re-links live performance to the `ad_backlog` row it came from — closing the loop.
- Shared Marketing API client: **`supabase/functions/_shared/meta_client.ts`**;
  credential resolution: **`_shared/meta-credentials.ts`**.

### Plus: competitor intelligence & connection
- **`fetch-competitor-ads/`** — ingests rivals' live ads from the Meta Ad Library into
  `competitor_ads` to mine angles (schema: `..._competitor_ads_tracking.sql`).
- **`meta-ads-auth/`** — Meta OAuth connect; **`meta-data-deletion-callback/`** — the
  Facebook data-deletion compliance callback.

## Stack
- **Dashboard:** React 18 + TypeScript + Vite (`src/`)
- **Backend:** Supabase — Postgres + Deno edge functions (`supabase/functions/`)
- **APIs:** Meta Marketing API (read insights + write campaigns/ad sets/creatives), Meta Ad Library
- **AI:** Claude (Opus) as the ad strategist in the decide step

## Auth model
Edge functions accept either an **admin JWT** (`profiles.user_type = 'admin'`) or a
**cron secret** (`x-cron-secret`) for scheduled runs. All API keys and tokens are read
from environment variables (Supabase secrets / `Deno.env`).

## Layout
```
src/
  pages/AdminAds.tsx              # the dashboard (insights, backlog, recs, launch UI)
  hooks/useAdBacklogPerformance.ts
  hooks/useFacebookAdsSDK.ts
supabase/
  functions/                      # 24 Deno edge functions (the pipeline above)
    _shared/meta_client.ts        # Meta Marketing API client
    _shared/meta-credentials.ts
  migrations/                     # the ad/meta schema: ad_backlog, meta_insights_daily,
                                  # ad_recommendations, ad_variant_proposals,
                                  # competitor_ads, get_ad_performance_signals, RLS
```
