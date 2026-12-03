-- The identity chain (ADR-0007): the latest block of the app's identity chain at
-- which the server found a key set's ownership proof accepted by its account's
-- code (ERC-1271), so a reader whose check fails now can ask the chain whether it
-- was accepted then. NULL for a proof checked by ecrecover (a wallet), and for
-- every key set registered before this migration.
ALTER TABLE KeySets ADD COLUMN verifiedAtBlock INTEGER;
