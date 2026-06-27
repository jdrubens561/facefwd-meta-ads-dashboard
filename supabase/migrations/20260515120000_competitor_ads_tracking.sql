-- Competitor Meta-ad tracking.
--
-- Background: Meta's official Ad Library API rejects FaceFWD's app for
-- commercial competitor research (only journalists / civil society get
-- access; commercial intel is denied). The pivot is to use Apify's
-- Facebook Ads Library Scraper, which scrapes the public Ad Library web
-- pages and returns the same structured data the API would have given us.
-- See supabase/functions/fetch-competitor-ads for the integration.
--
-- Two tables:
--   competitor_pages — which competitors we're tracking + their Ad Library URLs
--   competitor_ads   — every distinct ad we've ever seen, with first/last-seen
--                      timestamps so we can diff between scrapes (new ads
--                      launched, ads stopped running).

CREATE TABLE IF NOT EXISTS public.competitor_pages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  page_name TEXT NOT NULL,                -- HeyGen, Synthesia, etc.
  search_url TEXT NOT NULL,               -- Ad Library URL we pass to Apify
  fb_page_id TEXT,                        -- filled after first scrape (if available)
  is_active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_scraped_at TIMESTAMPTZ,
  last_ad_count INTEGER,
  UNIQUE (page_name)
);

CREATE TABLE IF NOT EXISTS public.competitor_ads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Meta's stable archive id for the ad. Some scrapers return it as a long
  -- numeric string; we store as text to avoid bigint overflow risk.
  ad_archive_id TEXT NOT NULL,
  competitor_page_id UUID REFERENCES public.competitor_pages(id) ON DELETE SET NULL,
  fb_page_id TEXT,
  fb_page_name TEXT,
  -- Creative copy. Apify returns these as arrays when an ad has variants;
  -- we collapse to the first non-empty value to keep queries simple. The
  -- full array survives in raw_data for anyone who needs it.
  body_text TEXT,
  link_title TEXT,
  link_description TEXT,
  link_url TEXT,
  snapshot_url TEXT,
  -- Format / CTA hints from the scraper
  display_format TEXT,                    -- VIDEO, IMAGE, CAROUSEL, DCO
  cta_type TEXT,
  cta_text TEXT,
  -- Run window
  start_date DATE,
  end_date DATE,                          -- null while ad is still active
  is_active BOOLEAN NOT NULL DEFAULT true,
  -- Distribution
  publisher_platforms JSONB,              -- ["facebook","instagram",...]
  target_locations JSONB,
  languages JSONB,
  -- Diff tracking
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Full Apify record for forensics
  raw_data JSONB,
  UNIQUE (ad_archive_id)
);

-- Common queries:
--   "What ads is HeyGen running right now?" — by page + is_active
--   "Which ads launched this week?" — by start_date or first_seen_at
--   "Which ads stopped this week?" — by last_seen_at vs now AND is_active=true at last scrape
CREATE INDEX IF NOT EXISTS competitor_ads_page_active_idx
  ON public.competitor_ads (fb_page_id, is_active, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS competitor_ads_competitor_active_idx
  ON public.competitor_ads (competitor_page_id, is_active, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS competitor_ads_first_seen_idx
  ON public.competitor_ads (first_seen_at DESC);

-- RLS locked. Only service-role reads / writes. Admins query via SQL.
ALTER TABLE public.competitor_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.competitor_ads   ENABLE ROW LEVEL SECURITY;

-- Seed the initial competitor set. Keyword-based Ad Library search URLs;
-- the scraper can also take view_all_page_id=<id> URLs once we know exact
-- page IDs (Apify returns them, so the next pass can be page-id-pinned).
INSERT INTO public.competitor_pages (page_name, search_url, notes) VALUES
  ('HeyGen',    'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=heygen&search_type=keyword_unordered',    'Closest direct comp — AI avatar videos for B2B'),
  ('Synthesia', 'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=synthesia&search_type=keyword_unordered', 'Enterprise / corporate training AI avatars'),
  ('Argil',     'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=argil&search_type=keyword_unordered',     'Direct comp — AI avatar + posting bundle'),
  ('Captions',  'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=captions+ai&search_type=keyword_unordered','Editing tool that pivoted into AI avatars'),
  ('Vidnoz',    'https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=vidnoz&search_type=keyword_unordered',    'Cheap competitor, freemium tier')
ON CONFLICT (page_name) DO NOTHING;
