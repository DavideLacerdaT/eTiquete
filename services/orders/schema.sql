CREATE TABLE IF NOT EXISTS orders (
  order_id uuid PRIMARY KEY,
  saga_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  payment_id uuid,
  username text NOT NULL CHECK (length(btrim(username)) BETWEEN 2 AND 80),
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  status text NOT NULL CHECK (
    status IN (
      'PENDING',
      'RESERVED',
      'PAYMENT_PENDING',
      'PAID',
      'CONFIRMED',
      'CANCELLED',
      'FAILED',
      'REFUND_PENDING'
    )
  ),
  saga_status text NOT NULL CHECK (
    saga_status IN (
      'RUNNING',
      'COMPENSATING',
      'COMPLETED',
      'COMPENSATED',
      'MANUAL_INTERVENTION'
    )
  ),
  current_step text NOT NULL CHECK (
    current_step IN (
      'created',
      'reserved',
      'payment_pending',
      'paid',
      'confirmed',
      'compensating',
      'compensated',
      'failed',
      'manual_intervention'
    )
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  failure_code text,
  cancel_reason text,
  notification_error text,
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_saga_id_matches_order CHECK (saga_id = order_id),
  CONSTRAINT orders_reservation_unique UNIQUE (reservation_id),
  CONSTRAINT orders_confirmed_complete CHECK (
    status <> 'CONFIRMED'
    OR (saga_status = 'COMPLETED' AND payment_id IS NOT NULL AND confirmed_at IS NOT NULL)
  ),
  CONSTRAINT orders_completed_is_confirmed CHECK (saga_status <> 'COMPLETED' OR status = 'CONFIRMED'),
  CONSTRAINT orders_compensated_is_cancelled CHECK (
    saga_status <> 'COMPENSATED' OR status = 'CANCELLED'
  ),
  CONSTRAINT orders_refund_saga CHECK (
    status <> 'REFUND_PENDING'
    OR saga_status IN ('COMPENSATING', 'MANUAL_INTERVENTION')
  )
);

CREATE TABLE IF NOT EXISTS order_timeline (
  order_id uuid NOT NULL REFERENCES orders (order_id),
  position integer NOT NULL CHECK (position >= 1),
  status text NOT NULL CHECK (
    status IN (
      'PENDING',
      'RESERVED',
      'PAYMENT_PENDING',
      'PAID',
      'CONFIRMED',
      'CANCELLED',
      'FAILED',
      'REFUND_PENDING'
    )
  ),
  label text NOT NULL,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (order_id, position)
);

CREATE TABLE IF NOT EXISTS order_idempotency (
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  fingerprint text NOT NULL,
  response jsonb NOT NULL,
  PRIMARY KEY (operation, idempotency_key)
);
