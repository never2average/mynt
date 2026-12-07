// The tables behind legal entities' drives and secretarial calendars (entity-drive.ts, secretarial.ts), on their own
// so the store creates them without importing the tools.

const T = "financial_products";

export const OBLIGATION_FREQUENCIES = ["once", "monthly", "quarterly", "semiannual", "annual", "biennial", "as_needed"] as const;
export const SCAN_STATUSES = ["not_scanned", "clean", "infected", "scan_failed"] as const;

export const ENTITY_DRIVE_TABLES = `
  -- The legal entities (firms) a workspace acts for. Linked by a workspace owner or admin who is a member of that firm,
  -- or by a Mynt admin; unlinking removes the row (the audit trail keeps both). Firms are still added by admins by hand.
  CREATE TABLE IF NOT EXISTS ${T}.workspace_entities (
    workspace_id uuid NOT NULL REFERENCES ${T}.workspaces(id),
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    linked_by uuid REFERENCES ${T}.users(id),
    linked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, entity_id)
  );
  CREATE INDEX IF NOT EXISTS workspace_entities_entity_idx ON ${T}.workspace_entities (entity_id);
  -- An entity's drive exists once (its default folders are made then, and never again: a default folder someone
  -- deleted stays deleted).
  CREATE TABLE IF NOT EXISTS ${T}.entity_drives (
    entity_id uuid PRIMARY KEY REFERENCES ${T}.entities(id),
    created_at timestamptz NOT NULL DEFAULT now()
  );
  -- A folder in an entity's drive (parent null: at the top). shared_with_sponsors: the licence providers sponsoring the
  -- entity's products read this folder and everything under it. Deleting is soft (deleted_at) and audited.
  CREATE TABLE IF NOT EXISTS ${T}.entity_folders (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    parent_id uuid REFERENCES ${T}.entity_folders(id),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    default_key text,
    shared_with_sponsors boolean NOT NULL DEFAULT false,
    created_by uuid REFERENCES ${T}.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    deleted_by uuid REFERENCES ${T}.users(id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS entity_folders_name_idx ON ${T}.entity_folders (entity_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS entity_folders_entity_idx ON ${T}.entity_folders (entity_id);
  -- A document: its name in its folder, what it is (a type from schemas/entity-drive/document-types.json), when it
  -- takes effect and expires, the secretarial obligation it evidences, and its current version. Uploading a file of
  -- the same name into the same folder adds a version; the old ones are kept.
  CREATE TABLE IF NOT EXISTS ${T}.entity_files (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    folder_id uuid NOT NULL REFERENCES ${T}.entity_folders(id),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    document_type text NOT NULL,
    effective_date date,
    expiry_date date,
    obligation_id uuid,
    current_version integer NOT NULL DEFAULT 1,
    created_by uuid REFERENCES ${T}.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    deleted_by uuid REFERENCES ${T}.users(id),
    delete_reason text,
    purged_at timestamptz,
    purged_by uuid REFERENCES ${T}.users(id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS entity_files_name_idx ON ${T}.entity_files (folder_id, lower(name)) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS entity_files_entity_idx ON ${T}.entity_files (entity_id, deleted_at);
  -- Each version of a document as stored: its object (a key Mynt made from ids), size, type, digest and malware scan.
  CREATE TABLE IF NOT EXISTS ${T}.entity_file_versions (
    file_id uuid NOT NULL REFERENCES ${T}.entity_files(id),
    version integer NOT NULL,
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    object_key text NOT NULL,
    size_bytes bigint NOT NULL,
    content_type text NOT NULL,
    sha256 text NOT NULL,
    scan_status text NOT NULL CHECK (scan_status IN ('not_scanned', 'clean', 'infected', 'scan_failed')),
    scan_detail text,
    uploaded_by uuid REFERENCES ${T}.users(id),
    uploaded_at timestamptz NOT NULL DEFAULT now(),
    purged_at timestamptz,
    PRIMARY KEY (file_id, version)
  );
  -- An upload in flight: Mynt handed out a link that stores one object, and records the document only once
  -- complete_entity_document_upload has checked what arrived. Expired ones are swept (their object deleted).
  CREATE TABLE IF NOT EXISTS ${T}.entity_uploads (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    folder_id uuid NOT NULL REFERENCES ${T}.entity_folders(id),
    file_id uuid NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    file_type text NOT NULL,
    size_bytes bigint NOT NULL,
    meta jsonb NOT NULL DEFAULT '{}',
    object_key text NOT NULL,
    created_by uuid REFERENCES ${T}.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    completed_at timestamptz,
    outcome text
  );
  CREATE INDEX IF NOT EXISTS entity_uploads_open_idx ON ${T}.entity_uploads (expires_at) WHERE completed_at IS NULL;
  -- The drive's and the secretarial calendar's trail is found by the entity each event names.
  CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON ${T}.audit_log ((details->>'entity_id'), created_at DESC);

  -- Secretarial obligation types admins add to the seed catalogue (schemas/entity-drive/secretarial-obligation-types.json).
  CREATE TABLE IF NOT EXISTS ${T}.secretarial_obligation_types (
    id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{2,60}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 3 AND 200),
    description text NOT NULL DEFAULT '',
    category text NOT NULL DEFAULT 'other',
    default_frequency text NOT NULL,
    authority_hint text NOT NULL DEFAULT '',
    added_by uuid REFERENCES ${T}.users(id),
    added_at timestamptz NOT NULL DEFAULT now(),
    retired_at timestamptz
  );
  -- One secretarial obligation of an entity: an instance of a type with the entity's own facts (authority,
  -- jurisdiction, how often, the due-date rule in its own words, the next due date) and who is responsible.
  -- not_applicable: kept, but nothing is due. Each time it is done is a row of secretarial_completions.
  CREATE TABLE IF NOT EXISTS ${T}.secretarial_obligations (
    id uuid PRIMARY KEY,
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    type_id text NOT NULL,
    title text NOT NULL CHECK (length(title) BETWEEN 3 AND 200),
    authority text,
    jurisdiction text,
    frequency text NOT NULL,
    due_rule text,
    next_due date,
    responsible_user_id uuid REFERENCES ${T}.users(id),
    notes text,
    not_applicable boolean NOT NULL DEFAULT false,
    created_by uuid REFERENCES ${T}.users(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    retired_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS secretarial_obligations_entity_idx ON ${T}.secretarial_obligations (entity_id) WHERE retired_at IS NULL;
  CREATE TABLE IF NOT EXISTS ${T}.secretarial_completions (
    id uuid PRIMARY KEY,
    obligation_id uuid NOT NULL REFERENCES ${T}.secretarial_obligations(id),
    entity_id uuid NOT NULL REFERENCES ${T}.entities(id),
    due_on date,
    done_on date NOT NULL,
    evidence_file_ids uuid[] NOT NULL DEFAULT '{}',
    note text,
    recorded_by uuid REFERENCES ${T}.users(id),
    recorded_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS secretarial_completions_obligation_idx ON ${T}.secretarial_completions (obligation_id, done_on DESC);
`;
