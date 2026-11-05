// Append-only list of schema migrations. Never edit a released entry; add a new one.
export const MIGRATIONS: string[] = [
  /* 1 — core schema */ `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  default_route TEXT NOT NULL DEFAULT 'last',      -- 'last' | 'all' | 'participant:<id>'
  default_mode TEXT NOT NULL DEFAULT 'manual',     -- manual | auto | settle
  auto_limit INTEGER NOT NULL DEFAULT 4,
  settle_ceiling INTEGER NOT NULL DEFAULT 12,
  approve_each INTEGER NOT NULL DEFAULT 0,
  synthesizer_id TEXT,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);
CREATE INDEX groups_project ON groups(project_id);

CREATE TABLE participants (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  handle TEXT NOT NULL,                  -- used for @mentions, case-insensitive
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT,
  role_title TEXT NOT NULL DEFAULT '',
  role_prompt TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#6b7280',
  position INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  UNIQUE (group_id, handle)
);

CREATE TABLE discussions (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  topic TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',   -- active | wrapping | ended
  mode TEXT NOT NULL,                      -- manual | auto | settle
  auto_limit INTEGER NOT NULL,
  settle_ceiling INTEGER NOT NULL,
  approve_each INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,        -- bumped by Stop; late events from older epochs are dropped
  next_seq INTEGER NOT NULL DEFAULT 1,
  last_addressed_id TEXT,
  overrides TEXT NOT NULL DEFAULT '{}',    -- {participantId: {model, effort}}
  synthesis_message_id TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX discussions_group ON discussions(group_id, created_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author_kind TEXT NOT NULL,               -- owner | agent | system
  participant_id TEXT,
  kind TEXT NOT NULL DEFAULT 'chat',       -- chat | synthesis | notice
  targets TEXT NOT NULL DEFAULT '[]',      -- participant ids this message is routed to
  reply_to_id TEXT,
  cause_id TEXT,                           -- message that caused this one
  root_id TEXT,                            -- owner message that started the chain
  run_id TEXT,
  status TEXT NOT NULL DEFAULT 'complete', -- complete | streaming | stopped | failed | unknown
  text TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',
  client_id TEXT UNIQUE,                   -- idempotency key for owner submissions
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (discussion_id, seq)
);
CREATE INDEX messages_root ON messages(root_id);

CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  trigger_message_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'reply',      -- reply | synthesis
  automatic INTEGER NOT NULL DEFAULT 0,    -- 1 = launched by agent-to-agent routing (counts against budget)
  status TEXT NOT NULL,                    -- queued | awaiting_approval | running | done | failed | cancelled | unknown
  epoch INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model_requested TEXT NOT NULL,
  model_reported TEXT,
  effort TEXT,
  provider_session_id TEXT,
  message_id TEXT,
  partial_text TEXT,                       -- streaming checkpoint for crash recovery
  usage TEXT,                              -- measured tokens (JSON)
  limits TEXT,                             -- provider-reported limits (JSON)
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX runs_discussion ON runs(discussion_id, status);

CREATE TABLE provider_sessions (
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_session_id TEXT,
  model TEXT NOT NULL,
  effort TEXT,
  cursor_seq INTEGER NOT NULL DEFAULT 0,   -- highest message seq delivered to this participant
  fingerprint TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (discussion_id, participant_id)
);

CREATE TABLE budgets (
  root_id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL REFERENCES discussions(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,                      -- policy snapshot at acceptance
  max_auto INTEGER NOT NULL,
  launches INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,       -- 1 = no more automatic launches (settled/stopped/wrapped)
  close_reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  group_id TEXT,
  discussion_id TEXT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'spec',
  head_version_id TEXT,
  approved_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX artifacts_project ON artifacts(project_id);

CREATE TABLE artifact_versions (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  parent_id TEXT,
  content TEXT NOT NULL,
  author_kind TEXT NOT NULL,               -- owner | agent
  participant_id TEXT,
  message_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft',    -- draft | approved
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (artifact_id, number)
);

CREATE TABLE artifact_proposals (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  base_version_id TEXT NOT NULL,
  section_path TEXT NOT NULL,              -- heading path, '' = whole document
  base_hash TEXT NOT NULL,
  new_text TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  participant_id TEXT,
  message_id TEXT,
  run_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | accepted | rejected | stale
  result_version_id TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE kb_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,      -- objective | requirement | constraint | decision | rejected | question | disagreement | discovery | status
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed', -- proposed | approved | rejected | superseded
  superseded_by TEXT,
  evidence TEXT NOT NULL DEFAULT '[]',     -- [{type:'message'|'source'|'artifact'|'repo', ref, note}]
  proposed_by TEXT NOT NULL,               -- 'owner' | participant id
  discussion_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_at TEXT
);
CREATE INDEX kb_project ON kb_items(project_id, status);
CREATE VIRTUAL TABLE kb_fts USING fts5(title, body, content='kb_items', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER kb_ai AFTER INSERT ON kb_items BEGIN
  INSERT INTO kb_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;
CREATE TRIGGER kb_ad AFTER DELETE ON kb_items BEGIN
  INSERT INTO kb_fts(kb_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
END;
CREATE TRIGGER kb_au AFTER UPDATE OF title, body ON kb_items BEGIN
  INSERT INTO kb_fts(kb_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  INSERT INTO kb_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;

CREATE TABLE kb_history (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  before TEXT,
  after TEXT,
  at TEXT NOT NULL
);

CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  group_id TEXT,
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | ready | failed
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE source_chunks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  locator TEXT NOT NULL,                   -- e.g. "p. 12" or "Design > Data model"
  text TEXT NOT NULL
);
CREATE VIRTUAL TABLE source_fts USING fts5(text, content='source_chunks', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER source_chunks_ai AFTER INSERT ON source_chunks BEGIN
  INSERT INTO source_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER source_chunks_ad AFTER DELETE ON source_chunks BEGIN
  INSERT INTO source_fts(source_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

CREATE TABLE repos (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  remote_url TEXT,
  clone_path TEXT NOT NULL,
  branch TEXT,
  synced_sha TEXT,
  synced_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  created_at TEXT NOT NULL
);
`,
  /* 2 — sources & repositories (M5) */ `
ALTER TABLE discussions ADD COLUMN repo_id TEXT REFERENCES repos(id) ON DELETE SET NULL;
ALTER TABLE sources ADD COLUMN note TEXT;            -- e.g. "no extractable text (OCR not available)"
ALTER TABLE sources ADD COLUMN pages INTEGER;        -- PDFs only
ALTER TABLE repos ADD COLUMN origin_kind TEXT NOT NULL DEFAULT 'remote';  -- remote | local
ALTER TABLE repos ADD COLUMN github_repo TEXT;       -- "owner/name" when the origin is on github.com
CREATE INDEX sources_project ON sources(project_id, sha256);
CREATE INDEX source_chunks_source ON source_chunks(source_id, ord);
CREATE INDEX repos_project ON repos(project_id);
CREATE INDEX discussions_repo ON discussions(repo_id);
`,
  /* 3 — Phase 1: document versions record the run that wrote them */ `
ALTER TABLE artifact_versions ADD COLUMN run_id TEXT;
CREATE INDEX artifact_versions_run ON artifact_versions(run_id);
CREATE INDEX artifacts_discussion ON artifacts(discussion_id);
`,
  /* 4 — Phase 2: record why the last wrap-up failed (explicit, for the Finish sheet) */ `
ALTER TABLE discussions ADD COLUMN wrap_error TEXT;
`,
  /* 5 — project roadmap (docs/ORCHESTRATOR.md §2) */ `
CREATE TABLE roadmap_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES roadmap_items(id),
  level TEXT NOT NULL,                      -- phase | feature | subfeature | step
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  position REAL NOT NULL,                   -- order among siblings
  status TEXT NOT NULL DEFAULT 'planned',   -- leaf status; parents' status is derived
  acceptance TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  links TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,                 -- owner | participant id | orchestrator
  created_in_discussion TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX roadmap_items_project ON roadmap_items(project_id, parent_id, position);
CREATE TABLE roadmap_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  actor TEXT NOT NULL,                      -- owner | participant id | orchestrator:<run>
  action TEXT NOT NULL,                     -- create | update | move | status | link | delete | restore
  before TEXT,
  after TEXT,
  reason TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '{}',
  run_id TEXT,
  discussion_id TEXT,
  undo_of TEXT,
  undone_by TEXT,
  at TEXT NOT NULL
);
CREATE INDEX roadmap_events_project ON roadmap_events(project_id, seq);
CREATE INDEX roadmap_events_run ON roadmap_events(run_id);
CREATE TABLE roadmap_seen (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, last_seq INTEGER NOT NULL);
`,
  /* 6 — orchestrator foundations (docs/ORCHESTRATOR.md §8 O1) */ `
ALTER TABLE projects ADD COLUMN work_mode INTEGER NOT NULL DEFAULT 0;
CREATE TABLE agent_nodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL,                    -- the app-owned process this node belongs to (= id for roots)
  parent_id TEXT,
  external_key TEXT NOT NULL,               -- e.g. task_id / thread id, unique per root
  kind TEXT NOT NULL,                       -- cto | worker | reviewer | subagent
  harness TEXT NOT NULL,                    -- claude_code | codex
  location TEXT NOT NULL DEFAULT 'local',   -- local | cloud
  role TEXT,
  name TEXT NOT NULL,
  session_id TEXT,
  spawn_depth INTEGER NOT NULL DEFAULT 0,
  model_requested TEXT,
  model_observed TEXT,
  effort_requested TEXT,
  effort_observed TEXT,
  task_label TEXT NOT NULL DEFAULT '',
  model_summary TEXT,                       -- model-written summary, always labelled as such
  last_tool_name TEXT,
  state TEXT NOT NULL,                      -- queued|starting|running|waiting_input|idle|completed|failed|stopped|interrupted
  waiting_for TEXT,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  tokens_input INTEGER NOT NULL DEFAULT 0,
  tokens_output INTEGER NOT NULL DEFAULT 0,
  tokens_cache_read INTEGER NOT NULL DEFAULT 0,
  tokens_cache_write INTEGER NOT NULL DEFAULT 0,
  tokens_total INTEGER NOT NULL DEFAULT 0,
  tool_uses INTEGER NOT NULL DEFAULT 0,
  ticket_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  cwd TEXT,
  error TEXT,
  cli_version TEXT,
  state_event_seq INTEGER,                  -- agent_events.seq that last set the state
  meta TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (root_id, external_key)
);
CREATE INDEX agent_nodes_project ON agent_nodes(project_id, root_id);
CREATE TABLE agent_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  root_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  subtype TEXT,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX agent_events_root ON agent_events(root_id, seq);
CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  roadmap_item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,                      -- JSON TicketState (attempt procedure)
  escalation TEXT,                          -- JSON package when escalated to the owner
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE ticket_attempts (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  worker_node_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  base_sha TEXT,
  outcome TEXT,                             -- null while active | approved | failed
  failure_reason TEXT,
  findings TEXT NOT NULL DEFAULT '[]',      -- unresolved reviewer findings / check failures per output
  created_at TEXT NOT NULL,
  ended_at TEXT,
  UNIQUE (ticket_id, number)
);
CREATE TABLE ticket_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  at TEXT NOT NULL
);
`,
  /* 7 — the CTO (docs/ORCHESTRATOR.md §3, §8 O2): settings/session, memory tables, wake queue, chat */ `
ALTER TABLE tickets ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
CREATE TABLE cto_state (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  model TEXT NOT NULL DEFAULT 'claude-opus-5-5',
  effort TEXT NOT NULL DEFAULT 'high',
  max_compactions INTEGER,                  -- owner setting; null = never rotate for compactions
  repo_id TEXT,                             -- the project repository the CTO reads and workers branch from
  session_id TEXT,                          -- Claude Code session resumed on every wake
  generation INTEGER NOT NULL DEFAULT 0,    -- number of fresh sessions started
  compactions INTEGER NOT NULL DEFAULT 0,   -- compact_boundary events seen in the current session
  rotate_reason TEXT,                       -- set by an explicit trigger: the next wake starts a fresh session
  done_phases TEXT NOT NULL DEFAULT '[]',   -- roadmap phases already seen Done (milestone trigger)
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE cto_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                       -- owner_message | discussion_mention | worker_finished | worker_failed | worker_waiting | question_answered | ...
  payload TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,                   -- the same underlying fact is queued once
  created_at TEXT NOT NULL,
  turn_id TEXT,                             -- set when delivered (exactly once)
  delivered_at TEXT
);
CREATE INDEX cto_events_pending ON cto_events(project_id, turn_id, seq);
CREATE TABLE cto_turns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL,                    -- agent node (process) that ran the turn
  session_id TEXT NOT NULL,
  fresh INTEGER NOT NULL,                   -- 1 = opened a fresh session with the brief
  start_seq INTEGER NOT NULL,               -- agent_events.seq before the turn's message was sent
  status TEXT NOT NULL,                     -- running | done | failed
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE cto_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                       -- owner | cto | app
  text TEXT NOT NULL,
  turn_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX cto_messages_project ON cto_messages(project_id, created_at);
CREATE TABLE cto_decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  decided_by TEXT NOT NULL,                 -- owner | cto
  pinned INTEGER NOT NULL DEFAULT 0,
  supersedes TEXT,
  superseded_by TEXT,
  turn_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE cto_notes (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_by TEXT NOT NULL,                 -- owner | cto
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, key)
);
CREATE TABLE cto_notes_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  before TEXT,
  after TEXT,
  actor TEXT NOT NULL,
  turn_id TEXT,
  at TEXT NOT NULL
);
CREATE TABLE cto_questions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  blocks_tickets TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',      -- open | answered
  answer_option INTEGER,
  answer_text TEXT,
  turn_id TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE TABLE cto_status_posts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  turn_id TEXT,
  event_seqs TEXT NOT NULL DEFAULT '[]',    -- the wake events delivered in the turn that wrote it
  created_at TEXT NOT NULL
);
CREATE TABLE cto_review_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL,
  harness TEXT NOT NULL,                    -- claude_code | codex | openrouter
  model TEXT NOT NULL,
  effort TEXT,
  status TEXT NOT NULL DEFAULT 'requested', -- executed in O3
  turn_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE cto_discussion_mentions (
  message_id TEXT PRIMARY KEY,              -- the owner's @CTO message
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  discussion_id TEXT NOT NULL,
  reply_message_id TEXT,
  created_at TEXT NOT NULL
);
`,
  /* 8 — Orchestrator O3: owner settings, outputs, checks, reviews, merge readiness */ `
CREATE TABLE orch_settings (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  settings TEXT NOT NULL,                   -- JSON OrchSettings
  updated_at TEXT NOT NULL
);
CREATE TABLE orch_settings_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  at TEXT NOT NULL
);
ALTER TABLE tickets ADD COLUMN needs_owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN resume_action TEXT;      -- JSON: what to redo when a pause ends
ALTER TABLE ticket_attempts ADD COLUMN git_dir TEXT;     -- the worktree's own git dir (never read from the worktree's .git file)
ALTER TABLE ticket_attempts ADD COLUMN harness TEXT;
ALTER TABLE ticket_attempts ADD COLUMN model TEXT;
ALTER TABLE ticket_attempts ADD COLUMN effort TEXT;
ALTER TABLE ticket_attempts ADD COLUMN prompt TEXT;      -- the worker's first message (to restart it after a stop or an app restart)
CREATE TABLE ticket_outputs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  output INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  worker_node_id TEXT,
  report TEXT,                              -- JSON from the worker's typed report, or NULL
  created_at TEXT NOT NULL,
  UNIQUE (ticket_id, attempt, output)
);
CREATE TABLE ticket_checks (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  output INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  status TEXT NOT NULL,                     -- running | passed | failed | not_configured
  results TEXT NOT NULL DEFAULT '[]',       -- JSON [{command, exitCode, timedOut, tail}]
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE ticket_reviews (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  output INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  round TEXT,                               -- the procedure round id; NULL for the CTO's extra (advisory) reviews
  reviewer TEXT NOT NULL,                   -- gpt | claude | openrouter
  model TEXT NOT NULL,
  effort TEXT,
  node_id TEXT,
  status TEXT NOT NULL,                     -- running | approved | changes | failed | skipped | cancelled
  verdict TEXT,                             -- JSON verdict from review_submit / the output schema
  error TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX ticket_reviews_ticket ON ticket_reviews(ticket_id, attempt, output);
CREATE TABLE ticket_merges (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  output INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  eligible INTEGER NOT NULL,
  reasons TEXT NOT NULL,                    -- JSON string[] (empty when eligible)
  status TEXT NOT NULL,                     -- ready_to_merge | awaiting_owner
  created_at TEXT NOT NULL
);
`,
  /* 9 — Orchestrator O4: merging. A merge row is one candidate output; its status moves
     ready_to_merge | awaiting_owner → merging → merged (→ reverted), or refused / rejected / superseded. */ `
ALTER TABLE ticket_merges ADD COLUMN reason_codes TEXT NOT NULL DEFAULT '[]';   -- JSON string[] parallel to reasons
ALTER TABLE ticket_merges ADD COLUMN base_sha TEXT;                             -- the base tip readiness was evaluated against
ALTER TABLE ticket_merges ADD COLUMN changed_paths TEXT NOT NULL DEFAULT '[]';  -- JSON string[]
ALTER TABLE ticket_merges ADD COLUMN diff_stat TEXT;                            -- git diff --shortstat
ALTER TABLE ticket_merges ADD COLUMN requested_by TEXT;                         -- cto | owner (who asked for the merge)
ALTER TABLE ticket_merges ADD COLUMN requested_at TEXT;
ALTER TABLE ticket_merges ADD COLUMN override_codes TEXT;                       -- JSON string[]: reason codes the owner approved over
ALTER TABLE ticket_merges ADD COLUMN note TEXT;                                 -- the owner's approve/reject note
ALTER TABLE ticket_merges ADD COLUMN merge_checks TEXT;                         -- JSON: checks on the merge result
ALTER TABLE ticket_merges ADD COLUMN merge_commit TEXT;
ALTER TABLE ticket_merges ADD COLUMN merged_by TEXT;                            -- cto | owner
ALTER TABLE ticket_merges ADD COLUMN merged_at TEXT;
ALTER TABLE ticket_merges ADD COLUMN outcome TEXT;                              -- why a merge did not happen (refused/rejected)
ALTER TABLE ticket_merges ADD COLUMN revert_commit TEXT;
ALTER TABLE ticket_merges ADD COLUMN reverted_at TEXT;
CREATE INDEX ticket_merges_project ON ticket_merges(project_id, status);
`,
  /* 10 — Work usage: provider-reported token counts for orchestrator agents (CTO, workers, reviewers), one row per report,
     so Work can be counted per project, provider, model and day next to discussion runs. NULL = the provider did not
     report that field. Written from agent_events (event_seq) or an OpenRouter review (review_id); never estimated. */ `
CREATE TABLE work_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  root_id TEXT,                             -- the agent root whose event carried the report
  review_id TEXT,                           -- an OpenRouter review (no agent process)
  event_seq INTEGER,                        -- agent_events.seq of the report
  thread_id TEXT,                           -- Codex thread (its totals are cumulative; rows hold the increase)
  provider TEXT NOT NULL,                   -- claude-cli | chatgpt | openrouter (same ids as runs.provider)
  model TEXT NOT NULL,
  role TEXT,                                -- cto | worker | reviewer
  input INTEGER,                            -- input tokens incl. cached, as reported
  cached INTEGER,                           -- of which cached
  output INTEGER,
  reasoning INTEGER,                        -- of which reasoning (where reported)
  cost_usd REAL,                            -- provider-reported cost (OpenRouter only)
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX work_usage_time ON work_usage(created_at);
CREATE INDEX work_usage_thread ON work_usage(root_id, thread_id);
CREATE TABLE work_usage_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL);
INSERT INTO work_usage_cursor (id, seq) VALUES (1, 0);
`,
  /* 11 — App settings (single owner): appearance and the defaults copied into new groups and projects, with an
     audit log of every change (before/after). */ `
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,                     -- appearance | defaults.discussions | defaults.work
  value TEXT NOT NULL,                      -- JSON
  updated_at TEXT NOT NULL
);
CREATE TABLE app_settings_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  at TEXT NOT NULL
);
`,
  /* 12 — Work usage rebuild. Claude Code's \`result.modelUsage\` turned out (O6 live run) to be cumulative per session, so
     rows derived from it were over-counted. Drop every row derived from agent events and rebuild them from the stored
     events with the corrected reading (OpenRouter reviewer rows, which come from the adapter, are kept). */ `
DELETE FROM work_usage WHERE root_id IS NOT NULL;
UPDATE work_usage_cursor SET seq = 0 WHERE id = 1;
`,
  /* 13 — Live activity: a per-group limit on tool-call rounds per reply (owner setting, default 40), and each reply's
     activity (reasoning text and tool calls/results exactly as the provider streamed them), kept for the
     "Reasoning and activity" disclosure. Activity is display-only: it is never sent back to a model. */ `
ALTER TABLE groups ADD COLUMN max_tool_rounds INTEGER NOT NULL DEFAULT 40;
CREATE TABLE run_activity (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                     -- 1, 2, … within the run
  kind TEXT NOT NULL,                       -- reasoning | tool_call | tool_result | notice | truncated
  payload TEXT NOT NULL,                    -- JSON: { text } | { callId, name, args } | { callId, ok, text } | { text }
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
`,
  /* 14 — Per-feature stages (docs/ORCHESTRATOR.md §2.6): an explicit "has a UI" flag on roadmap items (UI items pass through
     Design, status \`designed\`, before Ready), and document kinds limited to spec | design | other so approval gates can
     check them. Discussion documents created so far are specs; any other stored kind becomes other. */ `
ALTER TABLE roadmap_items ADD COLUMN has_ui INTEGER NOT NULL DEFAULT 0;
UPDATE artifacts SET kind = 'other' WHERE kind NOT IN ('spec', 'design', 'other');
`,
  /* 15 — The Design stage (docs/ORCHESTRATOR.md §2.6, ARCHITECTURE.md §6.5): group chats belong to a stage (define |
     design); design documents carry HTML/CSS mockups, one versioned row per screen version; approving a design document
     version binds the mockup versions current at that moment (design_approvals); procedure reviews record why they
     run (role NULL = a reviewer the owner selected, 'designer' = the explicit UI rule). */ `
ALTER TABLE groups ADD COLUMN stage TEXT NOT NULL DEFAULT 'define';
CREATE TABLE mockups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  screen TEXT NOT NULL,                     -- slug, e.g. week-plan
  title TEXT NOT NULL,
  html TEXT NOT NULL,                       -- a self-contained page (inline CSS/JS, no external URLs)
  version INTEGER NOT NULL,                 -- 1, 2, … per (document, screen)
  summary TEXT NOT NULL DEFAULT '',
  author_kind TEXT NOT NULL,                -- agent | owner
  participant_id TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (document_id, screen, version)
);
CREATE INDEX mockups_doc ON mockups(document_id, screen, version);
CREATE TABLE design_approvals (
  version_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  mockup_id TEXT NOT NULL REFERENCES mockups(id) ON DELETE CASCADE,
  PRIMARY KEY (version_id, mockup_id)
);
ALTER TABLE ticket_reviews ADD COLUMN role TEXT;
`,
  /* 16 — Specialists (docs/ORCHESTRATOR.md §3.7b). QA runs write a ticket's acceptance tests before its worker starts
     (qa_runs; the tests must fail on the base: the red check); a worker may change those test files only with the CTO's
     audited approval (qa_test_changes). Tickets get a kind: 'step' (from a Ready roadmap step) or 'docs' (the technical
     writer's documentation update after merges, docs_sources = the merge commits it covers; it never moves roadmap items).
     security_requested: the CTO explicitly asked for the security reviewer on this ticket. */ `
ALTER TABLE tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'step';
ALTER TABLE tickets ADD COLUMN docs_sources TEXT;
ALTER TABLE tickets ADD COLUMN security_requested INTEGER NOT NULL DEFAULT 0;
CREATE TABLE qa_runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,                     -- running | red | satisfied | failed | cancelled | skipped
  node_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  git_dir TEXT,
  base_sha TEXT,
  commit_sha TEXT,                          -- the QA tests, committed by the app on the qa branch
  test_files TEXT,                          -- JSON: paths the QA run added or changed (protected from workers)
  report TEXT,                              -- JSON: the typed qa_report
  base_check TEXT,                          -- JSON: check commands on the base alone (must pass)
  red_check TEXT,                           -- JSON: check commands on base + QA tests (must fail, unless criteria are already satisfied)
  turns INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  reason TEXT,                              -- why it was skipped (the CTO's explicit reason)
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX qa_runs_ticket ON qa_runs(ticket_id, created_at);
CREATE TABLE qa_test_changes (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  paths TEXT NOT NULL,                      -- JSON: QA test files the worker may now change
  reason TEXT NOT NULL,
  approved_by TEXT NOT NULL,                -- cto | owner
  turn_id TEXT,
  created_at TEXT NOT NULL
);
`,
  /* 17 — Rooms with chapters (docs/ARCHITECTURE.md §6.7). A project has one room per discussion stage (define = Product,
     design = Design, plan = Engineering): a group with that stage, its chapters are the group's discussions. Extra group
     chats of a stage are archived (kept, hidden). A chapter is closed only by an explicit owner action; the lead model
     proposes its title and summary through a typed tool (proposed_*), the owner confirms or edits (chapter_summary, topic).
     Roadmap items get an explicit "needs technical design" flag (Ready then needs an approved technical design). */ `
ALTER TABLE groups ADD COLUMN archived_at TEXT;
ALTER TABLE groups ADD COLUMN is_room INTEGER NOT NULL DEFAULT 0;   -- explicit: this group is its stage's room
ALTER TABLE discussions ADD COLUMN chapter_state TEXT NOT NULL DEFAULT 'open';   -- open | closing | proposed | closed
ALTER TABLE discussions ADD COLUMN chapter_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE discussions ADD COLUMN proposed_title TEXT;
ALTER TABLE discussions ADD COLUMN proposed_summary TEXT;
ALTER TABLE discussions ADD COLUMN closed_at TEXT;
ALTER TABLE roadmap_items ADD COLUMN needs_tech_design INTEGER NOT NULL DEFAULT 0;
`,
  /* 18 — Decision requests (docs/ARCHITECTURE.md §6.8). An agent asks the owner to choose between explicit options through
     the request_decision tool; the request waits in the Inbox until the owner answers (one option, an optional note) or
     dismisses it. The answer is posted into the room as an owner message (answer_message_id) and recorded as approved
     knowledge (answer_kb_id). */ `
CREATE TABLE decision_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  discussion_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  run_id TEXT,
  question TEXT NOT NULL,
  options TEXT NOT NULL,                    -- JSON: [{ label, consequence }]
  recommended INTEGER,                      -- index into options, or NULL
  document_id TEXT,                         -- the document section the decision belongs to (optional)
  section TEXT,
  status TEXT NOT NULL DEFAULT 'open',      -- open | answered | dismissed
  answer_option INTEGER,
  answer_note TEXT,
  answer_message_id TEXT,
  answer_kb_id TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX decision_requests_project ON decision_requests(project_id, status, created_at);
`,
  /* 19 — The room's document and the sections each document version changed (docs/ARCHITECTURE.md §6.7).
     groups.document_id: the room's one living document, explicit (the Spec view and the agents' "room document" read it;
     until now it was looked up as the room's oldest document of its stage's kind). Existing rooms get exactly that
     lookup's answer once, here; afterwards the first document created in a room becomes its document and the owner can
     change it. artifact_versions.sections: JSON [{ path, change: edited | added | removed }] written with each version —
     the section an agent edit targeted, or the sections an owner edit/restore changed (exact per-section comparison).
     NULL for versions written before this migration. */ `
ALTER TABLE groups ADD COLUMN document_id TEXT;
UPDATE groups SET document_id = (SELECT a.id FROM artifacts a WHERE a.group_id = groups.id
  ORDER BY CASE WHEN a.kind = (CASE groups.stage WHEN 'design' THEN 'design' WHEN 'plan' THEN 'tech' ELSE 'spec' END) THEN 0 ELSE 1 END, a.created_at
  LIMIT 1);
ALTER TABLE artifact_versions ADD COLUMN sections TEXT;
`,
  /* 20 — Approval sets and screen notes (docs/ARCHITECTURE.md §6.5). An approval of the design is its own record: a set
     binds one approved document version to the screen versions approved with it, so screens can be approved without a new
     document version, and each screen appears once per set (the old design_approvals table could bind two versions of a
     screen to one document version). "Approved" = the document's latest set (highest rowid). Existing approvals move into
     one set per approved design version (the document's current approved version last; per screen the highest version
     bound). Notes: the owner's notes on one screen version at one device width, drafts until sent to the Designer as an
     owner message (message_id). */ `
CREATE TABLE design_approval_sets (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX design_approval_sets_doc ON design_approval_sets(document_id);
CREATE TABLE design_approval_screens (
  set_id TEXT NOT NULL REFERENCES design_approval_sets(id) ON DELETE CASCADE,
  screen TEXT NOT NULL,
  mockup_id TEXT NOT NULL REFERENCES mockups(id) ON DELETE CASCADE,
  PRIMARY KEY (set_id, screen)
);
INSERT INTO design_approval_sets (id, document_id, version_id, created_at)
  SELECT 'das_' || v.id, v.artifact_id, v.id, v.created_at FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id
  WHERE a.kind = 'design' AND v.status = 'approved'
  ORDER BY v.artifact_id, (v.id = a.approved_version_id), v.number;
INSERT OR IGNORE INTO design_approval_screens (set_id, screen, mockup_id)
  SELECT 'das_' || da.version_id, m.screen, m.id FROM design_approvals da JOIN mockups m ON m.id = da.mockup_id
  WHERE EXISTS (SELECT 1 FROM design_approval_sets s WHERE s.id = 'das_' || da.version_id)
  ORDER BY m.version DESC;
DROP TABLE design_approvals;
CREATE TABLE mockup_notes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  screen TEXT NOT NULL,
  version INTEGER NOT NULL,
  device TEXT NOT NULL,                     -- mobile | tablet | desktop
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',     -- draft | sent
  message_id TEXT,                          -- the owner message that carried it to the Designer
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX mockup_notes_doc ON mockup_notes(document_id, status, created_at);
`,
  /* 21 — Role icons (docs/DESIGN.md → Participants). A participant's icon is an explicit field: one of the fixed ids in
     server/core/role-icons.ts, or NULL (the UI shows its initials). Existing rows are backfilled by an exact, listed
     mapping of the built-in role titles only (rooms.ts ROLE_NAMES, the Designer, the web's role presets); every other
     participant keeps NULL until the owner picks an icon. */ `
ALTER TABLE participants ADD COLUMN icon TEXT;
UPDATE participants SET icon = CASE role_title
  WHEN 'Product Manager' THEN 'pm'
  WHEN 'Technical Lead' THEN 'tech-lead'
  WHEN 'UI/UX Designer' THEN 'designer'
  WHEN 'Critical Reviewer' THEN 'reviewer'
END
WHERE role_title IN ('Product Manager', 'Technical Lead', 'UI/UX Designer', 'Critical Reviewer');
`,
  /* 22 — Design changes in Build (docs/ORCHESTRATOR.md §3.7c). A ticket whose roadmap item links an approved design gives
     its worker that design as binding; the CTO cannot change it by instruction. It asks the owner with
     design_change_request: one row per request, bound to the owner question that decides it (option 0 approves, option 1
     keeps the approved design). Approved changes are part of the binding design in the worker's brief and the reviewers'
     design context. */ `
CREATE TABLE design_changes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  change TEXT NOT NULL,
  reason TEXT NOT NULL,
  question_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | rejected
  owner_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX design_changes_ticket ON design_changes(ticket_id, status);
`,
  /* 23 — Run the product (docs/ARCHITECTURE.md §9a). run_configs: the owner's run configuration per project (command
     argv, cwd, env, url, setup argv, health check), validated by server/run/config.ts; run_config_log: every change with
     its before/after (env values masked) and its source (the owner, or an accepted proposal). run_config_proposals: a
     configuration an agent proposed with propose_run_config, linked to the owner decision that carries it (a room
     agent's decision request or the CTO's question); it is applied only when the owner chooses "Use this run
     configuration". product_runs: every start of a target (main, or one ticket's output commit) with its explicit state,
     exit code and log file. run_checkouts: the app-owned detached worktree per target and the commit its setup last
     passed on (setup runs again only when the commit changed). */ `
CREATE TABLE run_configs (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  config TEXT NOT NULL,                     -- JSON RunConfig
  updated_at TEXT NOT NULL
);
CREATE TABLE run_config_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  before TEXT,                              -- JSON RunConfig with env values masked, or NULL (none)
  after TEXT,                               -- same; NULL = cleared
  source TEXT NOT NULL,                     -- owner | proposal
  proposal_id TEXT,
  at TEXT NOT NULL
);
CREATE INDEX run_config_log_project ON run_config_log(project_id, seq);
CREATE TABLE run_config_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  config TEXT NOT NULL,                     -- JSON RunConfig (validated when proposed and again when accepted)
  reason TEXT NOT NULL,
  proposed_by TEXT NOT NULL,                -- cto | agent
  participant_id TEXT,                      -- the room agent (proposed_by = agent)
  decision_id TEXT,                         -- decision_requests.id (room agent)
  question_id TEXT,                         -- cto_questions.id (CTO)
  status TEXT NOT NULL DEFAULT 'open',      -- open | accepted | rejected
  error TEXT,                               -- why an accepted proposal could not be applied
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX run_config_proposals_project ON run_config_proposals(project_id, status, created_at);
CREATE TABLE product_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target TEXT NOT NULL,                     -- main | ticket:<ticketId>
  ticket_id TEXT,
  commit_sha TEXT NOT NULL,
  checkout_path TEXT NOT NULL,
  config TEXT NOT NULL,                     -- JSON RunConfig used, env values masked
  state TEXT NOT NULL,                      -- setting_up | starting | running | stopped | failed
  setup_ran INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,
  exit_code INTEGER,
  signal TEXT,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  log_path TEXT NOT NULL,
  started_at TEXT NOT NULL,
  running_at TEXT,
  ended_at TEXT
);
CREATE INDEX product_runs_target ON product_runs(project_id, target, started_at);
CREATE TABLE run_checkouts (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  path TEXT NOT NULL,
  git_dir TEXT NOT NULL,
  commit_sha TEXT,
  setup_sha TEXT,                           -- the commit the setup command last succeeded on
  setup_key TEXT,                           -- the setup argv + cwd it succeeded with (JSON); a change runs setup again
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, target)
);
`,
  /* 24 — Build → Define feedback (docs/ORCHESTRATOR.md §2.2a). roadmap_items.blocked: NULL, or JSON
     { reason: escalated | attempts_failed | cancelled | spec_issue, since, ticketId, questionId, messageId, detail } — an
     explicit marker set by the orchestrator when Build cannot go on with the item, cleared only by the owner's resolution.
     (Numbered 22 on branch feedback-loop; renumbered 24 when merged after design_changes 22 and run 23.) */ `
ALTER TABLE roadmap_items ADD COLUMN blocked TEXT;
`,
  /* 25 — Owner budgets (docs/ORCHESTRATOR.md §3.6). budget_settings: one row per scope ('global', or a project id) holding
     the owner's validated settings as JSON; budget_settings_log: every change with its before/after. budget_pauses: Work
     paused because a budget was reached — at most one open row per project (the Inbox item), cleared by an explicit
     event (the owner raised the budget, the period rolled over). ticket_attempts.token_cap: the CTO's per-worker
     token_cap (worker_spawn), kept with the attempt so it survives restarts and applies to a restarted worker.
     (Numbered 22 on branch budgets; renumbered 25 when merged after design_changes 22, run 23 and feedback 24.) */ `
CREATE TABLE budget_settings (
  scope TEXT PRIMARY KEY,                   -- 'global' | <project id>
  settings TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE budget_settings_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE budget_pauses (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL,                      -- project | global
  period TEXT NOT NULL,                     -- daily | total
  unit TEXT NOT NULL,                       -- output_tokens | cost_usd
  limit_value REAL NOT NULL,
  spent REAL NOT NULL,
  period_start TEXT NOT NULL,
  created_at TEXT NOT NULL,
  cleared_at TEXT,
  cleared_by TEXT                           -- budget_changed | period_rollover
);
CREATE UNIQUE INDEX budget_pauses_open ON budget_pauses(project_id) WHERE cleared_at IS NULL;
CREATE INDEX work_usage_project_time ON work_usage(project_id, created_at);
ALTER TABLE ticket_attempts ADD COLUMN token_cap INTEGER;
`,
  /* 26 — Questions linked to a block (docs/ORCHESTRATOR.md §2.2a). Every open question about a blocked roadmap item is
     linked to the block (roadmap_items.blocked.questionIds); answering one resolves the block and closes the others with
     status 'superseded' and superseded_by = the answered question. */ `
ALTER TABLE cto_questions ADD COLUMN superseded_by TEXT;
`,
  /* 27 — Single writer per document (docs/ARCHITECTURE.md §6.8a). Only the room's lead edits its document; everyone else
     proposes section edits (artifact_proposals) that the writer or the owner accepts or rejects. Who resolved a proposal
     and why are explicit, so the proposer reads the outcome in its turn note. */ `
ALTER TABLE artifact_proposals ADD COLUMN resolved_by TEXT;                       -- participant id of the writer; NULL = owner
ALTER TABLE artifact_proposals ADD COLUMN resolution_note TEXT NOT NULL DEFAULT '';  -- the reject reason, or why it went stale
CREATE INDEX artifact_proposals_by ON artifact_proposals(participant_id, created_at);
CREATE INDEX artifact_proposals_doc ON artifact_proposals(artifact_id, status);
`,
  /* 28 — Room fixes (docs/ARCHITECTURE.md §6.8–§7). runs.after_run_id: a reply that waits for another run of the same
     owner message to finish before it starts (several agents addressed at once reply one after another, the room's lead
     first). roadmap_proposals: a single writer for the roadmap — in a room only the lead changes the roadmap with the
     roadmap tools; everyone else proposes one roadmap tool call (tool + its arguments) that the lead or the owner accepts
     (the call is then run as theirs) or rejects. decision_requests.same_as: a request linked to an open request asking the
     same thing (status 'linked'); answering or dismissing that request resolves the linked ones with it. */ `
ALTER TABLE runs ADD COLUMN after_run_id TEXT;
CREATE TABLE roadmap_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  discussion_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  run_id TEXT,
  tool TEXT NOT NULL,                       -- roadmap_add_item | roadmap_update_item | roadmap_move_item | roadmap_set_status | roadmap_link | roadmap_delete_item
  args TEXT NOT NULL,                       -- JSON: that tool's arguments
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | accepted | rejected
  resolved_by TEXT,                         -- participant id of the lead; NULL = owner
  resolution_note TEXT NOT NULL DEFAULT '', -- the reject reason
  result TEXT,                              -- the applied call's result text
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX roadmap_proposals_group ON roadmap_proposals(group_id, status, created_at);
CREATE INDEX roadmap_proposals_by ON roadmap_proposals(participant_id, created_at);
ALTER TABLE decision_requests ADD COLUMN same_as TEXT;
`,
  /* 29 — Outputs record why they exist and what they change (docs/ORCHESTRATOR.md §3.7g). ticket_outputs.reason: NULL, or
     'conflict' when the output was produced only to resolve conflicts with a moved base branch (it does not count toward
     the 3-output limit); changed_paths: JSON array of the paths the output changes against the base branch tip when it
     was recorded (git diff --name-only <tip>...<output>), shown to the CTO to keep parallel tickets apart. NULL for
     outputs recorded before this migration. */ `
ALTER TABLE ticket_outputs ADD COLUMN reason TEXT;
ALTER TABLE ticket_outputs ADD COLUMN changed_paths TEXT;
`,
  /* 30 — Project icons (docs/DESIGN.md → Project icons): the owner's chosen icon and colour for a project, from the fixed
     lists in server/core/project-icons.ts. Every existing project becomes a folder in the neutral colour (the defaults); the
     icon is never derived from the project's name or contents. */ `
ALTER TABLE projects ADD COLUMN icon TEXT NOT NULL DEFAULT 'folder';
ALTER TABLE projects ADD COLUMN color TEXT NOT NULL DEFAULT 'neutral';
`,
  /* 31 — Attachments (docs/DESIGN.md → Message box → Attachments): the sources the owner attached to a message, in the
     order attached. The file itself is an ordinary source (uploaded with the chat's group id); this row is the explicit
     link. title/filename/mime/size are a snapshot taken when the message was sent, so the chip still names a source that
     was later deleted from the Library (no foreign key to sources: deleting a source keeps the message's record). */ `
CREATE TABLE message_sources (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (message_id, source_id)
);
CREATE INDEX message_sources_source ON message_sources(source_id);
`,
  /* 32 — Inbox snooze and dismiss (docs/DESIGN.md → Inbox; server/core/inboxMarks.ts): the owner's mark on one Inbox item,
     by the item's stable id (`<kind>:<record id>`). snoozed_until: the item is hidden until then (it returns at that time);
     dismissed_at: hidden while it keeps waiting (only kinds the fixed DISMISSABLE table allows). A mark is deleted once
     its item no longer waits, so an item that clears and comes back is shown again. */ `
CREATE TABLE inbox_marks (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  snoozed_until TEXT,
  dismissed_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, item_id)
);
`,
  /* 33 — The setup checklist (docs/DESIGN.md → Sidebar → Setup): when the owner dismissed it for a project (×). NULL: shown
     until its four steps are done. */ `
ALTER TABLE projects ADD COLUMN setup_dismissed_at TEXT;
`,
  /* 34 — Undo and section notes (docs/DESIGN.md → Undo; → Documents › Notes on sections). document_approvals: one row per
     approval of a document version, with exactly what it replaced (the previously approved version and the version's own
     status before), so Undo reverts that approval and nothing else; undone_at marks an undone one. Approvals before this
     migration have no row and cannot be undone. chapter_confirmations: a chapter's title and summary before the owner
     confirmed it, so Undo returns it to "to confirm" exactly. section_notes: the owner's notes on a document's sections
     (Spec, Technical design), by exact heading path ("" = the top of the document) and the version they were written on;
     open until the owner or the stage's lead agent resolves one (resolved_by: owner | participant id). */ `
CREATE TABLE document_approvals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version_id TEXT NOT NULL,
  previous_version_id TEXT,
  previous_status TEXT NOT NULL,
  at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX document_approvals_project ON document_approvals(project_id, at);
CREATE TABLE chapter_confirmations (
  discussion_id TEXT PRIMARY KEY REFERENCES discussions(id) ON DELETE CASCADE,
  topic_before TEXT NOT NULL,
  summary_before TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE section_notes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  section TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolved_by TEXT,
  resolution TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX section_notes_doc ON section_notes(document_id, status, created_at);
`,
  /* 35 — Run checkouts remember their repository (docs/ARCHITECTURE.md §9a). run_checkouts.repo_id: the repository the
     checkout was made from. A checkout whose repo_id is not the project's current repository (NULL: made before this
     migration) is removed and made again from the current clone at the next start. */ `
ALTER TABLE run_checkouts ADD COLUMN repo_id TEXT;
`,
];
