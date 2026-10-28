-- Scheduled Maintenance: Purge pg_cron History
-- Supabase pg_cron retains all job run rows in cron.job_run_details.
-- When jobs run every minute (or faster), this table accumulates millions of rows,
-- degrading performance and consuming table storage.

-- 1. One-off cleanup query: delete execution history older than 3 days
DELETE FROM cron.job_run_details
WHERE start_time < (NOW() - INTERVAL '3 days');

-- 2. Optional: Schedule an autonomous daily cleanup job via pg_cron (at 03:00 AM UTC every day)
-- DO NOT EXECUTE AUTOMATICALLY - for administrative setup only:
/*
SELECT cron.schedule(
  'purge_old_cron_job_run_details',
  '0 3 * * *',
  $$DELETE FROM cron.job_run_details WHERE start_time < (NOW() - INTERVAL '3 days');$$
);
*/
