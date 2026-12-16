-- Sandbox TMS schema.
--
-- Every table carries `dataset` as the first column of its primary key and of every foreign key, so a row of one
-- dataset cannot reference a row of another and every lookup is scoped by construction.
-- Weights are whole kilograms. Money is integer minor units with a currency code, never a decimal.

CREATE TABLE consignees (
  dataset            text    NOT NULL,
  code               text    NOT NULL,
  name               text    NOT NULL,
  city               text    NOT NULL,
  country            text    NOT NULL CHECK (char_length(country) = 2),
  contact_email      text    NOT NULL,
  payment_terms      text    NOT NULL,
  credit_limit_minor integer NOT NULL CHECK (credit_limit_minor >= 0),
  currency           text    NOT NULL CHECK (currency IN ('EUR', 'USD')),
  PRIMARY KEY (dataset, code)
);

CREATE TABLE carriers (
  dataset text NOT NULL,
  scac    text NOT NULL CHECK (char_length(scac) = 4),
  name    text NOT NULL,
  PRIMARY KEY (dataset, scac)
);

CREATE TABLE shipments (
  dataset           text NOT NULL,
  reference         text NOT NULL,
  status            text NOT NULL
    CHECK (status IN ('BOOKED', 'GATED_IN', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'CANCELLED')),
  consignee_code    text NOT NULL,
  carrier_scac      text NOT NULL,
  origin_port       text NOT NULL,
  destination_port  text NOT NULL,
  vessel            text NOT NULL,
  voyage            text NOT NULL,
  eta               date NOT NULL,
  goods_description text NOT NULL,
  cancel_reason     text,
  cancelled_at      timestamptz,
  PRIMARY KEY (dataset, reference),
  FOREIGN KEY (dataset, consignee_code) REFERENCES consignees (dataset, code),
  FOREIGN KEY (dataset, carrier_scac) REFERENCES carriers (dataset, scac),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);

CREATE INDEX shipments_by_consignee ON shipments (dataset, consignee_code);

CREATE TABLE containers (
  dataset      text    NOT NULL,
  reference    text    NOT NULL,
  container_no text    NOT NULL,
  iso_type     text    NOT NULL,
  declared_kg  integer NOT NULL CHECK (declared_kg > 0),
  corrected_kg integer CHECK (corrected_kg > 0),
  seal_no      text    NOT NULL,
  PRIMARY KEY (dataset, reference, container_no),
  FOREIGN KEY (dataset, reference) REFERENCES shipments (dataset, reference)
);

CREATE TABLE container_events (
  dataset      text        NOT NULL,
  event_id     text        NOT NULL,
  reference    text        NOT NULL,
  container_no text        NOT NULL,
  event_type   text        NOT NULL
    CHECK (event_type IN ('GATE_IN', 'WEIGHBRIDGE', 'LOADED', 'DISCHARGED', 'CUSTOMS_RELEASE', 'GATE_OUT')),
  occurred_at  timestamptz NOT NULL,
  location     text        NOT NULL,
  measured_kg  integer CHECK (measured_kg > 0),
  note         text,
  PRIMARY KEY (dataset, event_id),
  FOREIGN KEY (dataset, reference, container_no) REFERENCES containers (dataset, reference, container_no),
  -- A weighbridge event without a reading would be useless as evidence.
  CHECK (event_type <> 'WEIGHBRIDGE' OR measured_kg IS NOT NULL)
);

CREATE INDEX container_events_by_container ON container_events (dataset, reference, container_no, occurred_at);

CREATE TABLE charges (
  dataset      text        NOT NULL,
  charge_id    text        NOT NULL,
  reference    text        NOT NULL,
  container_no text        NOT NULL,
  charge_type  text        NOT NULL CHECK (charge_type IN ('REWEIGH_FEE', 'DEMURRAGE', 'HANDLING')),
  amount_minor integer     NOT NULL CHECK (amount_minor > 0),
  currency     text        NOT NULL CHECK (currency IN ('EUR', 'USD')),
  status       text        NOT NULL CHECK (status IN ('POSTED', 'VOID')),
  posted_at    timestamptz NOT NULL DEFAULT now(),
  voided_at    timestamptz,
  void_reason  text,
  PRIMARY KEY (dataset, charge_id),
  FOREIGN KEY (dataset, reference, container_no) REFERENCES containers (dataset, reference, container_no),
  CHECK ((status = 'VOID') = (voided_at IS NOT NULL))
);

CREATE INDEX charges_by_shipment ON charges (dataset, reference, posted_at);

CREATE TABLE exceptions (
  dataset      text        NOT NULL,
  exception_id text        NOT NULL,
  reference    text        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('WEIGHT_DISCREPANCY', 'DOCUMENT_MISMATCH', 'OTHER')),
  summary      text        NOT NULL,
  evidence     jsonb       NOT NULL,
  status       text        NOT NULL CHECK (status IN ('OPEN')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dataset, exception_id),
  FOREIGN KEY (dataset, reference) REFERENCES shipments (dataset, reference)
);

CREATE INDEX exceptions_by_shipment ON exceptions (dataset, reference);

-- The sandbox's fault switch. It is a table, not process memory, because Lambda instances share nothing.
CREATE TABLE faults (
  dataset    text        NOT NULL,
  operation  text        NOT NULL,
  mode       text        NOT NULL CHECK (mode IN ('commit_then_drop_response')),
  remaining  integer     NOT NULL CHECK (remaining >= 0),
  delay_ms   integer     NOT NULL CHECK (delay_ms >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dataset, operation)
);

-- One row per write, inserted in the same transaction as the write.
-- `client_ref` holds the caller's clientRef or idempotencyKey. The unique constraint is what guarantees that one
-- reference is applied at most once, whatever the application code does. Rows without a reference (cancellations
-- and admin actions) are not constrained, because NULLs are distinct in a unique index.
-- `reference` has no foreign key on purpose: the log outlives a reset of the business tables.
CREATE TABLE change_log (
  seq          bigint GENERATED ALWAYS AS IDENTITY,
  dataset      text        NOT NULL,
  id           text        NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT now(),
  operation    text        NOT NULL,
  reference    text,
  client_ref   text,
  request_hash text,
  actor        text        NOT NULL,
  before_state jsonb,
  after_state  jsonb,
  PRIMARY KEY (dataset, id),
  UNIQUE (dataset, client_ref)
);

CREATE INDEX change_log_by_reference ON change_log (dataset, reference, seq);
CREATE INDEX change_log_by_seq ON change_log (dataset, seq);

CREATE FUNCTION change_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'change_log is append-only, % is not allowed', TG_OP;
END;
$$;

-- Statement-level so that an UPDATE or DELETE is refused even when it would match no row, and so that TRUNCATE,
-- which fires no row trigger, is refused too.
CREATE TRIGGER change_log_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON change_log
  FOR EACH STATEMENT EXECUTE FUNCTION change_log_append_only();
