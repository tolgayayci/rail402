-- Whether a settlement's success may still be given to one more settle request: set when the request that
-- started it was answered settlement_pending, cleared by the one request that receives the success. Every
-- other repeat of a settled payment is refused. Records written before this migration owe nothing.
ALTER TABLE settlements ADD COLUMN success_owed boolean NOT NULL DEFAULT false;
