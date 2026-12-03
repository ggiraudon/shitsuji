-- 0011: one notice per limit per owner per month, so a refusal is reported once (F22, #28).
-- The claim is the notice: the primary key makes the insert atomic, so a second core, or a repeated
-- refusal, finds the row already there and stays silent. Delivery on a channel follows in #28 (b).
-- Forward-only: never edit this file once committed; add a new migration instead.

CREATE TABLE budget_limit_notices (
  owner_id     text NOT NULL REFERENCES owners(id),
  period_start timestamptz NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('monthly_limit', 'background_allowance')),
  noticed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, period_start, kind)
);
