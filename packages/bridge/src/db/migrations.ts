// Versioned, transactional migrations (§15.4). Append only: never edit a released migration.
// All timestamps are integer milliseconds since the epoch. Approvals are never stored (§7.3).

export interface Migration { version: number; name: string; sql: string }

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE participants (
  id              TEXT PRIMARY KEY,
  agent           TEXT NOT NULL,
  name            TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  cwd             TEXT,
  claude_pid      INTEGER,
  session_id      TEXT,
  transcript_path TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'unknown',
  inbound         TEXT NOT NULL DEFAULT 'accept',
  state           TEXT NOT NULL DEFAULT 'closed',
  epoch           INTEGER NOT NULL DEFAULT 0,
  bot_id          TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX participants_address ON participants(agent, name);
CREATE INDEX participants_pid ON participants(claude_pid);

CREATE TABLE sessions (
  session_id      TEXT PRIMARY KEY,
  participant_id  TEXT NOT NULL REFERENCES participants(id),
  claude_pid      INTEGER,
  source          TEXT,
  transcript_path TEXT,
  cwd             TEXT,
  linked_from     TEXT,
  created_at      INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL
);
CREATE INDEX sessions_participant ON sessions(participant_id);

CREATE TABLE bots (
  bot_id          TEXT PRIMARY KEY,
  participant_id  TEXT NOT NULL UNIQUE REFERENCES participants(id),
  token_hash      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  revoked_at      INTEGER
);

CREATE TABLE conversations (
  id               TEXT PRIMARY KEY,
  initiator_id     TEXT NOT NULL REFERENCES participants(id),
  invitee_id       TEXT NOT NULL REFERENCES participants(id),
  topic            TEXT NOT NULL,
  state            TEXT NOT NULL,
  end_reason       TEXT,
  turn_count       INTEGER NOT NULL DEFAULT 0,
  turn_limit       INTEGER NOT NULL,
  effective_mode   TEXT NOT NULL,
  origin           TEXT NOT NULL,
  continues        TEXT,
  first_message_id TEXT,
  invite_issued_at INTEGER,
  waiting_on       TEXT,
  waiting_since    INTEGER,
  waiting_notified INTEGER NOT NULL DEFAULT 0,
  grok_hint_sent   INTEGER NOT NULL DEFAULT 0,
  queued           INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  ended_at         INTEGER
);
CREATE INDEX conversations_initiator ON conversations(initiator_id, state);
CREATE INDEX conversations_invitee ON conversations(invitee_id, state);

CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  seq             INTEGER NOT NULL,
  turn            INTEGER,
  from_id         TEXT NOT NULL,
  to_id           TEXT NOT NULL,
  kind            TEXT NOT NULL,
  body            TEXT NOT NULL,
  in_reply_to     TEXT,
  reply_expected  INTEGER NOT NULL DEFAULT 0,
  notice_code     TEXT,
  notice_severity TEXT,
  status          TEXT NOT NULL,
  reason          TEXT,
  replied_by      TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (conversation_id, seq)
);

CREATE TABLE deliveries (
  id              TEXT PRIMARY KEY,
  participant_id  TEXT NOT NULL REFERENCES participants(id),
  conversation_id TEXT,
  item            TEXT NOT NULL,
  message_ids     TEXT NOT NULL DEFAULT '[]',
  state           TEXT NOT NULL,
  hold            TEXT,
  reason          TEXT,
  hint            TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  run_uuid        TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
);
CREATE INDEX deliveries_pending ON deliveries(participant_id, state, created_at);

CREATE TABLE idempotency (
  caller     TEXT NOT NULL,
  epoch      INTEGER NOT NULL,
  key        TEXT NOT NULL,
  method     TEXT NOT NULL,
  result     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (caller, epoch, key)
);

CREATE TABLE policy (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              INTEGER NOT NULL,
  level           TEXT NOT NULL,
  type            TEXT NOT NULL,
  participant_id  TEXT,
  conversation_id TEXT,
  data            TEXT NOT NULL DEFAULT '{}',
  popup           INTEGER NOT NULL DEFAULT 0,
  shown           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX events_type ON events(type, ts);
`,
  },
  {
    version: 2,
    name: 'bridge state key-value (relay cursor, connected-time usage)',
    sql: `
CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  },
  {
    version: 3,
    name: "participant title (Claude Code's session title, shown beside the address)",
    sql: `
ALTER TABLE participants ADD COLUMN title TEXT;
`,
  },
  {
    version: 4,
    name: 'participant project root (git repository root of its folder) and conversation events index (agent panel)',
    sql: `
ALTER TABLE participants ADD COLUMN project_root TEXT;
CREATE INDEX events_conversation ON events(conversation_id, type);
`,
  },
  {
    version: 5,
    name: 'group conversations: conversation_members, conversations.is_group, messages.to_id nullable (a group message goes to every member)',
    sql: `
CREATE TABLE messages_v5 (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  seq             INTEGER NOT NULL,
  turn            INTEGER,
  from_id         TEXT NOT NULL,
  to_id           TEXT,
  kind            TEXT NOT NULL,
  body            TEXT NOT NULL,
  in_reply_to     TEXT,
  reply_expected  INTEGER NOT NULL DEFAULT 0,
  notice_code     TEXT,
  notice_severity TEXT,
  status          TEXT NOT NULL,
  reason          TEXT,
  replied_by      TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (conversation_id, seq)
);
INSERT INTO messages_v5 (id, conversation_id, seq, turn, from_id, to_id, kind, body, in_reply_to, reply_expected, notice_code, notice_severity, status, reason, replied_by, created_at)
  SELECT id, conversation_id, seq, turn, from_id, to_id, kind, body, in_reply_to, reply_expected, notice_code, notice_severity, status, reason, replied_by, created_at FROM messages;
DROP TABLE messages;
ALTER TABLE messages_v5 RENAME TO messages;

ALTER TABLE conversations ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0;

CREATE TABLE conversation_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  participant_id  TEXT NOT NULL REFERENCES participants(id),
  role            TEXT NOT NULL,
  state           TEXT NOT NULL,
  approved_via    TEXT,
  joined_at       INTEGER,
  left_at         INTEGER,
  PRIMARY KEY (conversation_id, participant_id)
);
CREATE INDEX conversation_members_participant ON conversation_members(participant_id, state);

INSERT INTO conversation_members (conversation_id, participant_id, role, state, approved_via, joined_at)
  SELECT c.id, c.initiator_id, 'initiator', 'joined',
    (SELECT json_extract(e.data, '$.via') FROM events e WHERE e.type = 'conversation_approved' AND e.conversation_id = c.id AND e.participant_id = c.initiator_id ORDER BY e.id LIMIT 1),
    c.created_at
  FROM conversations c;
-- the invitee joined if the conversation ever became active (its conversation_active event), not by turn_count:
-- an accepted conversation whose turns were all given back (failed deliveries) has turn_count 0 but was joined
INSERT INTO conversation_members (conversation_id, participant_id, role, state, approved_via, joined_at)
  SELECT c.id, c.invitee_id, 'member',
    CASE WHEN c.state = 'pending' THEN 'invited' WHEN c.state = 'active' OR c.activated THEN 'joined' ELSE 'declined' END,
    (SELECT json_extract(e.data, '$.via') FROM events e WHERE e.type = 'conversation_approved' AND e.conversation_id = c.id AND e.participant_id = c.invitee_id ORDER BY e.id LIMIT 1),
    CASE WHEN c.state = 'active' OR c.activated THEN c.created_at ELSE NULL END
  FROM (SELECT x.*, (x.turn_count > 0 OR EXISTS (SELECT 1 FROM events e WHERE e.type = 'conversation_active' AND e.conversation_id = x.id)) AS activated FROM conversations x) c;
`,
  },
  {
    version: 6,
    name: 'group resume by the user (M3): conversations.resumed_seq, the last message seq when the user continued a paused Grok-started group',
    sql: `
ALTER TABLE conversations ADD COLUMN resumed_seq INTEGER;
`,
  },
  {
    version: 7,
    name: 'participants.place: where a session runs, for "Open session" in AgentBridge.app',
    sql: `
ALTER TABLE participants ADD COLUMN place TEXT;
`,
  },
];

export const SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;
