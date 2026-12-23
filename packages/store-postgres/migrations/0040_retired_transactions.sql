-- The settlements observed for listings that were removed since. Removing a listing removes its
-- observations; without this a settlement that already cataloged one resource could catalog another.
CREATE TABLE retired_transactions (
  transaction text        PRIMARY KEY,
  retired_at  timestamptz NOT NULL DEFAULT now()
);
