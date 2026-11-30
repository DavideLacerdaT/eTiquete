CREATE TABLE IF NOT EXISTS message_inbox (
  message_id uuid PRIMARY KEY,
  envelope jsonb NOT NULL,
  failure jsonb,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS message_outbox (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL UNIQUE,
  topic text NOT NULL,
  envelope jsonb NOT NULL,
  published_at timestamptz
);

CREATE INDEX IF NOT EXISTS message_outbox_pending
  ON message_outbox (position) WHERE published_at IS NULL;
