-- Who holds a channel lease (`lease_id`, one per settlement attempt) and for whom (`lease_caller`): only
-- the holder of a lease gives the channel back, and one caller never holds every channel of a network.
ALTER TABLE channels
  ADD COLUMN lease_id text,
  ADD COLUMN lease_caller text;

ALTER TABLE settlements
  -- Whether the payer caused an included failure the sponsor paid for, known as soon as the failure is
  -- seen, before the settlement finishes: what the failed-settlement cooldown counts.
  ADD COLUMN payer_failed boolean NOT NULL DEFAULT false,
  -- SHA-256 of the resource and discovery metadata of the request that started the settlement: a repeat
  -- is cataloged only for the same resource.
  ADD COLUMN resource_hash text;

UPDATE settlements SET payer_failed = true
WHERE state = 'failed' AND fee_charged_stroops > 0
  AND updated_at > now() - interval '1 hour'
  AND coalesce(response->>'errorReason', '') NOT LIKE '%\_recipient\_%';

DROP INDEX settlements_payer_failures;
CREATE INDEX settlements_payer_failures ON settlements (network, payer, updated_at) WHERE payer_failed;

-- Off-chain zeros, removed some time after their authorization expired.
CREATE INDEX settlements_offchain_zeros ON settlements (updated_at)
  WHERE state = 'succeeded' AND envelope_xdr IS NULL;

-- The largest maxTimeoutSeconds each network ever accepted: the hold after a restore lasts at least as
-- long as an authorization accepted under it, even when the setting was lowered since.
CREATE TABLE longest_timeouts (
  network text    PRIMARY KEY,
  seconds integer NOT NULL CHECK (seconds > 0)
);
