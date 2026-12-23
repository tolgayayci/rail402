-- Totals grow by a committed ledger's rows instead of being recomputed from an account's whole history.
-- A seller's distinct payers then need one lookup per new pair of seller and payer.
CREATE INDEX settlements_pair ON settlements (network, epoch, pay_to, payer, ledger);

-- Payments to one muxed id of an account, newest first.
CREATE INDEX settlements_pay_to_muxed ON settlements (network, pay_to, pay_to_muxed_id, ledger DESC, tx_index DESC)
  WHERE pay_to_muxed_id IS NOT NULL;

-- The part of each total a registered facilitator settled between two accounts. Anyone can make
-- payments that only look like x402, or pay themselves, so rankings and headline tiles use these.
ALTER TABLE account_totals
  ADD COLUMN attributed_payments bigint NOT NULL DEFAULT 0,
  ADD COLUMN attributed_volume numeric(48, 0) NOT NULL DEFAULT 0;

UPDATE account_totals t
   SET attributed_payments = s.payments, attributed_volume = s.volume
  FROM (
    SELECT network, epoch, address, role, asset_contract, count(*) AS payments, sum(amount) AS volume
      FROM (
        SELECT network, epoch, payer AS address, 'payer' AS role, asset_contract, amount FROM settlements
         WHERE tier IN ('rail402', 'facilitator') AND payer <> pay_to
        UNION ALL
        SELECT network, epoch, pay_to, 'payTo', asset_contract, amount FROM settlements
         WHERE tier IN ('rail402', 'facilitator') AND payer <> pay_to
      ) sides
     GROUP BY 1, 2, 3, 4, 5
  ) s
 WHERE t.network = s.network AND t.epoch = s.epoch AND t.address = s.address AND t.role = s.role
   AND t.asset_contract = s.asset_contract;
