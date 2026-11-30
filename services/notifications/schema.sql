CREATE TABLE IF NOT EXISTS notifications (
  notification_id uuid PRIMARY KEY,
  order_id uuid NOT NULL,
  username text NOT NULL,
  template text NOT NULL CHECK (template IN ('ORDER_CONFIRMED', 'ORDER_CANCELLED')),
  title text NOT NULL,
  message text NOT NULL,
  status text NOT NULL CHECK (status IN ('SENT', 'FAILED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  failure_code text,
  UNIQUE (order_id, template),
  CHECK ((status = 'SENT' AND sent_at IS NOT NULL AND failure_code IS NULL)
    OR (status = 'FAILED' AND sent_at IS NULL AND failure_code IS NOT NULL))
);
