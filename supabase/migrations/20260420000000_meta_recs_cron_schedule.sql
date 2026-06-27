-- Meta Ads Dashboard — pg_cron schedule for daily recommendations.
-- Runs at 10:45 UTC daily (06:45 EDT / 05:45 EST) — 45 min after insights pull at 10:00.
-- The function internally re-checks meta_cron_runs for today's insights
-- completion and returns skipped:insights_not_ready if not yet done.
-- pg_cron will retry in the next tick if insights weren't ready (but since we
-- only fire once/day, the function itself is the single attempt; manual
-- refresh via the dashboard covers the retry case).
do $$
begin
  if exists (select 1 from cron.job where jobname = 'meta-generate-recommendations-daily') then
    perform cron.unschedule('meta-generate-recommendations-daily');
  end if;
end$$;

select cron.schedule(
  'meta-generate-recommendations-daily',
  '45 10 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url' limit 1) || '/functions/v1/meta-generate-recommendations',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'meta_cron_secret' limit 1)
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 180000
  );
  $$
);
