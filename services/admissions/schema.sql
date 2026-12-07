CREATE TABLE IF NOT EXISTS admissions (
  admission_id uuid PRIMARY KEY,
  queue_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  event_id uuid NOT NULL,
  session_id uuid NOT NULL,
  idempotency_key text UNIQUE,
  token uuid UNIQUE,
  ready_at bigint NOT NULL,
  deadline bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS admissions_waiting_idx ON admissions (queue_sequence)
  WHERE token IS NULL;

CREATE INDEX IF NOT EXISTS admissions_active_idx ON admissions (deadline)
  WHERE token IS NOT NULL;

CREATE INDEX IF NOT EXISTS admissions_deadline_idx ON admissions (deadline);
