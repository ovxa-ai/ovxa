-- Agents, scenarios, experiments, execution, evidence, evaluation and cost.

CREATE TABLE agents (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  provider text NOT NULL,
  description text NOT NULL DEFAULT '',
  adapter text NOT NULL CHECK (adapter IN ('deterministic_browser','deterministic_form')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE agent_versions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  version text NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+\.[0-9]+$'),
  config jsonb NOT NULL,
  config_hash text NOT NULL,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (agent_id, version),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);
CREATE TRIGGER agent_versions_immutable BEFORE UPDATE OR DELETE ON agent_versions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE scenarios (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations,
  slug text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE TABLE scenario_versions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  scenario_id uuid NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  name text NOT NULL,
  definition jsonb NOT NULL,
  content_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (scenario_id, version),
  FOREIGN KEY (org_id, scenario_id) REFERENCES scenarios (org_id, id)
);
CREATE TRIGGER scenario_versions_immutable BEFORE UPDATE OR DELETE ON scenario_versions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- An experiment is a definition. It never changes after creation except for
-- being archived; a different design is a new experiment (see clone).
CREATE TABLE experiments (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  description text NOT NULL DEFAULT '',
  browsers text[] NOT NULL CHECK (cardinality(browsers) >= 1 AND browsers <@ ARRAY['chromium','firefox','webkit']),
  repetitions int NOT NULL CHECK (repetitions BETWEEN 1 AND 1000),
  concurrency int NOT NULL CHECK (concurrency BETWEEN 1 AND 100),
  -- Hard limit for one run in micro-USD. NULL means no limit.
  budget_micros bigint CHECK (budget_micros >= 0),
  cloned_from uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id),
  FOREIGN KEY (org_id, environment_id) REFERENCES environments (org_id, id),
  FOREIGN KEY (org_id, cloned_from) REFERENCES experiments (org_id, id)
);
CREATE INDEX experiments_project ON experiments (project_id, id DESC);

CREATE FUNCTION experiments_only_archive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'archived_at' IS DISTINCT FROM to_jsonb(OLD) - 'archived_at' THEN
    RAISE EXCEPTION 'experiment definitions are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER experiments_immutable BEFORE UPDATE ON experiments
  FOR EACH ROW EXECUTE FUNCTION experiments_only_archive();

CREATE TABLE experiment_agents (
  org_id uuid NOT NULL,
  experiment_id uuid NOT NULL,
  agent_version_id uuid NOT NULL,
  PRIMARY KEY (experiment_id, agent_version_id),
  FOREIGN KEY (org_id, experiment_id) REFERENCES experiments (org_id, id),
  FOREIGN KEY (org_id, agent_version_id) REFERENCES agent_versions (org_id, id)
);

CREATE TABLE experiment_scenarios (
  org_id uuid NOT NULL,
  experiment_id uuid NOT NULL,
  scenario_version_id uuid NOT NULL,
  PRIMARY KEY (experiment_id, scenario_version_id),
  FOREIGN KEY (org_id, experiment_id) REFERENCES experiments (org_id, id),
  FOREIGN KEY (org_id, scenario_version_id) REFERENCES scenario_versions (org_id, id)
);

CREATE TABLE experiment_runs (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  experiment_id uuid NOT NULL,
  number int NOT NULL,
  state text NOT NULL CHECK (state IN ('QUEUED','RUNNING','PAUSING','PAUSED','COMPLETED',
                                       'PARTIALLY_COMPLETED','FAILED','CANCELLED')),
  state_reason text,
  plan jsonb NOT NULL,
  budget_micros bigint,
  -- Set when someone accepted an estimate above a budget.
  budget_approved_by text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (org_id, id),
  UNIQUE (experiment_id, number),
  FOREIGN KEY (org_id, experiment_id) REFERENCES experiments (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES projects (org_id, id)
);
CREATE INDEX runs_org ON experiment_runs (org_id, id DESC);
CREATE INDEX runs_open ON experiment_runs (state)
  WHERE state IN ('QUEUED','RUNNING','PAUSING','PAUSED');

-- One row per logical job. The unique key is the job's identity: a retry
-- reuses the row, so a cell of the experiment is never counted twice.
CREATE TABLE execution_jobs (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  run_id uuid NOT NULL,
  agent_version_id uuid NOT NULL,
  scenario_version_id uuid NOT NULL,
  browser text NOT NULL,
  repetition int NOT NULL,
  state text NOT NULL DEFAULT 'QUEUED'
    CHECK (state IN ('QUEUED','LEASED','RUNNING','EVALUATING','SUCCEEDED','FAILED','CANCELLED')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  -- Fencing token: messages from a worker whose lease was taken over are refused.
  lease_token uuid,
  lease_expires_at timestamptz,
  worker_id text,
  last_error text,
  -- Retries were exhausted. Kept for inspection.
  dead_lettered boolean NOT NULL DEFAULT false,
  finished_at timestamptz,
  UNIQUE (org_id, id),
  UNIQUE (run_id, agent_version_id, scenario_version_id, browser, repetition),
  FOREIGN KEY (org_id, run_id) REFERENCES experiment_runs (org_id, id),
  FOREIGN KEY (org_id, agent_version_id) REFERENCES agent_versions (org_id, id),
  FOREIGN KEY (org_id, scenario_version_id) REFERENCES scenario_versions (org_id, id)
);
CREATE INDEX jobs_queue ON execution_jobs (available_at, id) WHERE state = 'QUEUED';
CREATE INDEX jobs_leases ON execution_jobs (lease_expires_at) WHERE state IN ('LEASED','RUNNING','EVALUATING');

-- One row per attempt of a job.
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  job_id uuid NOT NULL,
  attempt int NOT NULL,
  agent_version_id uuid NOT NULL,
  scenario_version_id uuid NOT NULL,
  browser text NOT NULL,
  browser_version text,
  viewport text,
  sandbox_id uuid,
  state text NOT NULL CHECK (state IN ('PROVISIONING','RUNNING','EVALUATING','FINISHED','ABANDONED','CANCELLED')),
  termination text,
  error_message text,
  current_step text,
  steps int NOT NULL DEFAULT 0,
  agent_report jsonb,
  -- Offset of the video start relative to event time zero.
  video_offset_ms int,
  duration_ms bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (org_id, id),
  UNIQUE (job_id, attempt),
  FOREIGN KEY (org_id, run_id) REFERENCES experiment_runs (org_id, id),
  FOREIGN KEY (org_id, job_id) REFERENCES execution_jobs (org_id, id)
);
CREATE INDEX sessions_run ON sessions (run_id, id);
CREATE INDEX sessions_org ON sessions (org_id, id DESC);
CREATE INDEX sessions_active ON sessions (org_id) WHERE state IN ('PROVISIONING','RUNNING','EVALUATING');

CREATE TABLE session_events (
  org_id uuid NOT NULL,
  session_id uuid NOT NULL,
  seq bigint NOT NULL,
  -- Monotonic milliseconds since the browser context was created.
  t_ms bigint NOT NULL CHECK (t_ms >= 0),
  kind text NOT NULL,
  name text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, seq),
  FOREIGN KEY (org_id, session_id) REFERENCES sessions (org_id, id)
);

CREATE TABLE session_artifacts (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  session_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('screenshot','video','trace')),
  name text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  event_seq bigint,
  t_ms bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, name),
  FOREIGN KEY (org_id, session_id) REFERENCES sessions (org_id, id)
);

-- Backend state as read by the control plane. Evidence, so never changed.
CREATE TABLE business_outcomes (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  session_id uuid NOT NULL UNIQUE,
  source text NOT NULL,
  state jsonb NOT NULL,
  content_hash text NOT NULL,
  captured_at timestamptz NOT NULL,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, session_id) REFERENCES sessions (org_id, id)
);
CREATE TRIGGER business_outcomes_immutable BEFORE UPDATE OR DELETE ON business_outcomes
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Append-only. The newest row of a session is its current verdict; earlier
-- rows show what previous evaluator versions concluded.
CREATE TABLE evaluation_results (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  session_id uuid NOT NULL,
  outcome_id uuid,
  evaluator_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('PASS','PARTIAL','FAIL','INCONCLUSIVE','INFRASTRUCTURE_ERROR')),
  classification text NOT NULL,
  findings text[] NOT NULL,
  score int NOT NULL CHECK (score BETWEEN 0 AND 100),
  claim_correct boolean,
  assertions jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, session_id) REFERENCES sessions (org_id, id),
  FOREIGN KEY (org_id, outcome_id) REFERENCES business_outcomes (org_id, id)
);
CREATE INDEX evaluations_session ON evaluation_results (session_id, id DESC);
CREATE TRIGGER evaluation_results_immutable BEFORE UPDATE OR DELETE ON evaluation_results
  FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Reference data, shared by all organizations.
CREATE TABLE price_catalog (
  id uuid PRIMARY KEY,
  provider text NOT NULL,
  service text NOT NULL,
  unit text NOT NULL,
  region text NOT NULL,
  currency text NOT NULL,
  -- 1e-12 of the currency per unit. Integer, so cost arithmetic is exact.
  unit_price_pico bigint NOT NULL CHECK (unit_price_pico >= 0),
  effective_date date NOT NULL,
  source_url text NOT NULL,
  UNIQUE (provider, service, unit, region, effective_date)
);
INSERT INTO price_catalog VALUES
  ('0197a000-0000-7000-8000-000000000001', 'aws', 'fargate-linux-x86', 'vcpu_second', 'us-east-1', 'USD',
   11244000, '2026-12-23', 'https://aws.amazon.com/fargate/pricing/'),
  ('0197a000-0000-7000-8000-000000000002', 'aws', 'fargate-linux-x86', 'gb_second', 'us-east-1', 'USD',
   1235000, '2026-12-23', 'https://aws.amazon.com/fargate/pricing/');

CREATE TABLE cost_records (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  session_id uuid NOT NULL,
  price_id uuid NOT NULL REFERENCES price_catalog,
  -- Observed usage in the unit of the price.
  quantity bigint NOT NULL CHECK (quantity >= 0),
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  status text NOT NULL CHECK (status IN ('ESTIMATED','PROVIDER_REPORTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, price_id),
  FOREIGN KEY (org_id, session_id) REFERENCES sessions (org_id, id)
);
CREATE INDEX cost_records_run ON cost_records (run_id);
CREATE INDEX cost_records_month ON cost_records (org_id, created_at);

CREATE TABLE workers (
  id text PRIMARY KEY,
  browsers text[] NOT NULL,
  capacity int NOT NULL,
  version text NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

-- Row level security -------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'memberships','api_keys','workspaces','projects','environments','audit_logs','idempotency_keys',
    'agents','agent_versions','scenarios','scenario_versions','experiments','experiment_agents',
    'experiment_scenarios','experiment_runs','execution_jobs','sessions','session_events',
    'session_artifacts','business_outcomes','evaluation_results','cost_records'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I TO ovxa_app USING (org_id = current_org()) WITH CHECK (org_id = current_org())', t);
    EXECUTE format('CREATE POLICY system ON %I TO ovxa_system USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON organizations TO ovxa_app USING (id = current_org()) WITH CHECK (id = current_org());
CREATE POLICY system ON organizations TO ovxa_system USING (true) WITH CHECK (true);

-- A user is visible to the organizations they belong to.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON users FOR SELECT TO ovxa_app
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id));
CREATE POLICY system ON users TO ovxa_system USING (true) WITH CHECK (true);

-- Least privilege: only the statements the API issues.
GRANT USAGE ON SCHEMA public TO ovxa_app, ovxa_system;
GRANT SELECT, UPDATE (monthly_budget_micros) ON organizations TO ovxa_app;
GRANT SELECT (id, email, display_name, created_at) ON users TO ovxa_app;
GRANT SELECT ON memberships, workspaces, price_catalog, workers TO ovxa_app;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON api_keys TO ovxa_app;
GRANT SELECT, INSERT ON projects, environments, audit_logs, idempotency_keys, agents, agent_versions,
  scenarios, scenario_versions, experiment_agents, experiment_scenarios, evaluation_results TO ovxa_app;
GRANT SELECT, INSERT, UPDATE (archived_at) ON experiments TO ovxa_app;
-- State changes of runs and jobs belong to the scheduler, which uses ovxa_system.
GRANT SELECT, INSERT ON experiment_runs, execution_jobs TO ovxa_app;
GRANT SELECT ON sessions, session_events, session_artifacts, business_outcomes, cost_records TO ovxa_app;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ovxa_system;
GRANT DELETE ON auth_sessions TO ovxa_system;
