-- Users log in with a username and password (scrypt hash).
CREATE TABLE users (
  id            bigserial PRIMARY KEY,
  username      text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title          text NOT NULL,
  language       text NOT NULL DEFAULT 'javascript',
  -- CRDT client ids are allocated per document from this counter, so they
  -- are unique within the document (and stay small: they're packed into
  -- 21 bits; see crdt/doc.ts).
  next_client_id integer NOT NULL DEFAULT 1,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Who has opened which document (powers "my documents").
CREATE TABLE doc_members (
  doc_id         uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id        bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, user_id)
);
CREATE INDEX doc_members_user ON doc_members (user_id, last_opened_at DESC);

-- Append-only log of CRDT operations. Every edit is stored here before the
-- author gets an ack. Compaction folds old rows into doc_snapshots.
CREATE TABLE doc_updates (
  id         bigserial PRIMARY KEY,
  doc_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ops        jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX doc_updates_doc ON doc_updates (doc_id, id);

-- The compacted state. Compaction folds a set of doc_updates rows into it
-- and deletes exactly those rows, in one transaction. A document's state is
-- always: snapshot + ALL remaining doc_updates rows.
--
-- (Not "rows with id > last folded id": bigserial ids are assigned at
-- INSERT time but transactions can commit in a different order, so a row
-- with a smaller id can become visible after a compaction that folded a
-- larger id. Filtering by id would skip it forever.)
CREATE TABLE doc_snapshots (
  doc_id         uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  state          jsonb NOT NULL,
  folded_updates bigint NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Named versions (history). Stored as plain text; restoring one is applied
-- as ordinary CRDT edits so it merges with concurrent typing.
CREATE TABLE doc_versions (
  id         bigserial PRIMARY KEY,
  doc_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  label      text NOT NULL,
  content    text NOT NULL,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX doc_versions_doc ON doc_versions (doc_id, id DESC);
