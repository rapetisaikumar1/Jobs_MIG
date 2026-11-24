-- Optional "End Client" of a job. Internal to the admin portal; never selected for the job portal.
-- Additive only: existing jobs simply have none. "jobs" already has row level security with no
-- policies and no API grants, which cover the new column too.
ALTER TABLE "jobs" ADD COLUMN "end_client" TEXT;
