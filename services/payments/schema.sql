CREATE TABLE IF NOT EXISTS payments (
  payment_id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE,
  reservation_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  currency text NOT NULL CHECK (currency = 'BRL'),
  method text NOT NULL CHECK (method = 'SIMULATED'),
  status text NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_PENDING', 'REFUNDED')),
  paid_at timestamptz,
  failed_at timestamptz,
  failure_code text,
  CHECK ((status = 'FAILED') = (failure_code IS NOT NULL AND failed_at IS NOT NULL)),
  CHECK ((status IN ('SUCCEEDED', 'REFUND_PENDING', 'REFUNDED')) = (paid_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS refunds (
  refund_id uuid PRIMARY KEY,
  payment_id uuid NOT NULL UNIQUE REFERENCES payments (payment_id),
  refunded_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_idempotency (
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  fingerprint text NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (operation, idempotency_key)
);
