-- The URL each claimant of an origin check paid, by payTo: a listing its origin never confirmed is
-- weighed for a claimant at the claimant's own path too.
ALTER TABLE origin_checks ADD COLUMN claim_urls jsonb NOT NULL DEFAULT '{}'::jsonb;
