/**
 * Schema migrations, applied in order. Entry N (1-based) upgrades the database to schema version N.
 * Never edit an applied migration; append a new one instead.
 *
 * Conventions: ids are lower-case UUID text; timestamps are ISO 8601 UTC text; `*_key` columns hold the
 * case-folded form of a user-facing name and carry the uniqueness constraints (spec §4-1).
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE repositories (
    id          TEXT PRIMARY KEY,
    visibility  TEXT NOT NULL CHECK (visibility IN ('private', 'public')),
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    deleted_at  TEXT
  ) STRICT;

  CREATE TABLE projects (
    id                    TEXT PRIMARY KEY,
    description           TEXT NOT NULL DEFAULT '',
    default_repository_id TEXT NOT NULL REFERENCES repositories (id),
    created_at            TEXT NOT NULL
  ) STRICT;

  CREATE TABLE grants (
    project_id    TEXT NOT NULL REFERENCES projects (id),
    repository_id TEXT NOT NULL REFERENCES repositories (id),
    access        TEXT NOT NULL CHECK (access IN ('read', 'write')),
    created_at    TEXT NOT NULL,
    PRIMARY KEY (project_id, repository_id)
  ) STRICT;

  CREATE TABLE items (
    id                        TEXT PRIMARY KEY,
    repository_id             TEXT NOT NULL REFERENCES repositories (id),
    kind                      TEXT NOT NULL CHECK (kind IN ('skill', 'reference', 'guidance')),
    forked_from_repository_id TEXT,
    forked_from_item_id       TEXT,
    forked_from_rev           INTEGER,
    created_at                TEXT NOT NULL,
    deleted_at                TEXT,
    CHECK ((forked_from_item_id IS NULL) = (forked_from_rev IS NULL)
       AND (forked_from_item_id IS NULL) = (forked_from_repository_id IS NULL))
  ) STRICT;
  CREATE INDEX items_repository ON items (repository_id);

  CREATE TABLE repository_aliases (
    repository_id TEXT NOT NULL REFERENCES repositories (id),
    alias         TEXT NOT NULL,
    alias_key     TEXT NOT NULL,
    PRIMARY KEY (repository_id, alias_key)
  ) STRICT;
  CREATE INDEX repository_aliases_key ON repository_aliases (alias_key);

  CREATE TABLE item_aliases (
    item_id   TEXT NOT NULL REFERENCES items (id),
    alias     TEXT NOT NULL,
    alias_key TEXT NOT NULL,
    PRIMARY KEY (item_id, alias_key)
  ) STRICT;
  CREATE INDEX item_aliases_key ON item_aliases (alias_key);

  CREATE TABLE project_aliases (
    project_id TEXT NOT NULL REFERENCES projects (id),
    alias      TEXT NOT NULL,
    alias_key  TEXT NOT NULL,
    PRIMARY KEY (project_id, alias_key)
  ) STRICT;
  CREATE INDEX project_aliases_key ON project_aliases (alias_key);

  CREATE TABLE blobs (
    sha256 TEXT PRIMARY KEY,
    size   INTEGER NOT NULL,
    body   TEXT NOT NULL
  ) STRICT;

  CREATE TABLE tokens (
    id           TEXT PRIMARY KEY,
    hash         TEXT NOT NULL UNIQUE,
    scope        TEXT NOT NULL CHECK (scope IN ('admin', 'project')),
    project_id   TEXT REFERENCES projects (id),
    access       TEXT CHECK (access IN ('read', 'write')),
    label        TEXT NOT NULL DEFAULT '',
    source       TEXT NOT NULL CHECK (source IN ('issued', 'admin_login')),
    created_at   TEXT NOT NULL,
    expires_at   TEXT,
    revoked_at   TEXT,
    last_used_at TEXT,
    CHECK ((scope = 'admin' AND project_id IS NULL AND access IS NULL AND source = 'admin_login')
        OR (scope = 'project' AND project_id IS NOT NULL AND access IS NOT NULL AND source = 'issued'))
  ) STRICT;

  CREATE TABLE revisions (
    item_id         TEXT NOT NULL REFERENCES items (id),
    rev             INTEGER NOT NULL CHECK (rev >= 1),
    attributes      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(attributes)),
    message         TEXT NOT NULL DEFAULT '',
    author_token_id TEXT REFERENCES tokens (id),
    created_at      TEXT NOT NULL,
    PRIMARY KEY (item_id, rev)
  ) STRICT;

  CREATE TABLE revision_files (
    item_id     TEXT NOT NULL,
    rev         INTEGER NOT NULL,
    path        TEXT NOT NULL,
    path_key    TEXT NOT NULL,
    sha256      TEXT NOT NULL REFERENCES blobs (sha256),
    size        INTEGER NOT NULL,
    script_lang TEXT,
    PRIMARY KEY (item_id, rev, path_key),
    FOREIGN KEY (item_id, rev) REFERENCES revisions (item_id, rev)
  ) STRICT;

  CREATE TABLE revision_tags (
    item_id TEXT NOT NULL,
    rev     INTEGER NOT NULL,
    tag     TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    PRIMARY KEY (item_id, rev, tag_key),
    FOREIGN KEY (item_id, rev) REFERENCES revisions (item_id, rev)
  ) STRICT;
  CREATE INDEX revision_tags_key ON revision_tags (tag_key);

  CREATE TABLE version_tags (
    item_id    TEXT NOT NULL,
    name       TEXT NOT NULL,
    name_key   TEXT NOT NULL,
    rev        INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (item_id, name_key),
    FOREIGN KEY (item_id, rev) REFERENCES revisions (item_id, rev)
  ) STRICT;

  CREATE TABLE audit (
    id          INTEGER PRIMARY KEY,
    at          TEXT NOT NULL,
    token_id    TEXT,
    action      TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_id   TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
  ) STRICT;
  `,
  // 2: the frontmatter `version` label of each revision (spec §4-1), kept so version-tag automation can
  // tell whether it changed. NULL when the revision has no `version`.
  `
  ALTER TABLE revisions ADD COLUMN version TEXT;
  `,
];
