-- The access key that settles the upto payments made to an account, as the account's own signature named
-- it. A released claim keeps its row without a key for a while, so an older signature cannot bring it back.
CREATE TABLE payee_claims (
  network    text        NOT NULL,
  address    text        NOT NULL,
  key_id     text,
  -- When the account signed the claim, or when its key released it.
  signed_at  timestamptz NOT NULL,
  PRIMARY KEY (network, address)
);

-- The claims of one key, for its list and its limit.
CREATE INDEX payee_claims_key ON payee_claims (key_id, network) WHERE key_id IS NOT NULL;
