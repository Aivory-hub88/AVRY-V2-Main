-- Shared daily budget for the paid prospect tools (prospect.mjs). One row per day,
-- Jakarta time, in millionths of a US dollar. Safe to run again.
CREATE TABLE IF NOT EXISTS aivory_ops.prospect_spend (
  day         date   PRIMARY KEY,
  spent_micro bigint NOT NULL DEFAULT 0 CHECK (spent_micro >= 0)
);
