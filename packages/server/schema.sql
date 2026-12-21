-- ============================================================
-- schema.sql — Server Client Registry
-- ============================================================

-- ============================================================
-- 1. Roles (idempotent)
-- ============================================================
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_postgraphile') THEN
    CREATE ROLE app_postgraphile LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_anonymous') THEN
    CREATE ROLE app_anonymous NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_authenticated') THEN
    CREATE ROLE app_authenticated NOLOGIN;
  END IF;

  GRANT app_anonymous TO app_postgraphile;
  GRANT app_authenticated TO app_postgraphile;
END $$;

-- pgcrypto supplies gen_random_bytes and digest, used by register_client and
-- rotate_client_token for token generation.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================
-- 1a. owner_wallet → owner_principal rename (one-time, idempotent)
-- ============================================================
-- We have no production users, so this block exists only so existing dev /
-- staging databases can be re-applied without manual intervention. It
-- detects either (a) the legacy `owner_wallet` column or (b) a half-renamed
-- `owner_principal` column still typed VARCHAR(42), and brings either state
-- forward to TEXT-typed `owner_principal` with an `eth:`-prefixed value.
--
-- ALTER COLUMN ... TYPE is rejected by Postgres while RLS policies reference
-- the column, so we drop policies and dependent functions/types here; the
-- rest of this file recreates them with their new shape. The DO block is
-- implicitly transactional, so a partial run aborts cleanly and the next
-- deploy starts from the same `owner_wallet` baseline.
DO $$
DECLARE
  needs_clients_migration boolean;
  needs_policies_migration boolean;
  needs_tasks_migration boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'clients'
      AND (column_name = 'owner_wallet'
           OR (column_name = 'owner_principal' AND data_type = 'character varying'))
  ) INTO needs_clients_migration;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'agent_policies'
      AND (column_name = 'owner_wallet'
           OR (column_name = 'owner_principal' AND data_type = 'character varying'))
  ) INTO needs_policies_migration;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'infra' AND table_name = 'a2a_tasks'
      AND (column_name = 'owner_wallet'
           OR (column_name = 'owner_principal' AND data_type = 'character varying'))
  ) INTO needs_tasks_migration;

  IF needs_clients_migration OR needs_policies_migration THEN
    -- Functions and types must be dropped because their argument/field
    -- declarations bind to the legacy VARCHAR signature.
    DROP FUNCTION IF EXISTS register_client(TEXT, TEXT[], VARCHAR);
    DROP FUNCTION IF EXISTS register_client(TEXT, TEXT[], TEXT);
    DROP FUNCTION IF EXISTS rotate_client_token(TEXT);
    DROP FUNCTION IF EXISTS revoke_client(TEXT);
    DROP FUNCTION IF EXISTS unrevoke_client(TEXT);
    DROP FUNCTION IF EXISTS delete_client(TEXT);
    DROP FUNCTION IF EXISTS update_client_allowed_agents(TEXT, TEXT[]);
    DROP TYPE IF EXISTS client_with_token CASCADE;
    -- normalize_wallet_address used to validate VARCHAR(42); not needed
    -- after this PR (validation moved to TS).
    DROP FUNCTION IF EXISTS normalize_wallet_address(TEXT);
  END IF;

  IF needs_clients_migration THEN
    DROP POLICY IF EXISTS clients_select ON clients;
    DROP POLICY IF EXISTS clients_insert ON clients;
    DROP POLICY IF EXISTS clients_update ON clients;
    DROP POLICY IF EXISTS clients_delete ON clients;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'clients' AND column_name = 'owner_wallet'
    ) THEN
      ALTER TABLE clients RENAME COLUMN owner_wallet TO owner_principal;
    END IF;

    ALTER TABLE clients ALTER COLUMN owner_principal TYPE TEXT;
    UPDATE clients SET owner_principal = 'eth:' || lower(owner_principal)
      WHERE owner_principal !~ '^[a-z]+:';
  END IF;

  IF needs_policies_migration THEN
    DROP POLICY IF EXISTS agent_policies_select ON agent_policies;
    DROP POLICY IF EXISTS agent_policies_insert ON agent_policies;
    DROP POLICY IF EXISTS agent_policies_update ON agent_policies;
    DROP POLICY IF EXISTS agent_policies_delete ON agent_policies;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agent_policies' AND column_name = 'owner_wallet'
    ) THEN
      ALTER TABLE agent_policies RENAME COLUMN owner_wallet TO owner_principal;
    END IF;

    ALTER TABLE agent_policies ALTER COLUMN owner_principal TYPE TEXT;
    UPDATE agent_policies SET owner_principal = 'eth:' || lower(owner_principal)
      WHERE owner_principal !~ '^[a-z]+:';
  END IF;

  IF needs_tasks_migration THEN
    -- a2a_tasks has no RLS policy referencing the column, so no policy drop
    -- needed here.
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'infra' AND table_name = 'a2a_tasks' AND column_name = 'owner_wallet'
    ) THEN
      ALTER TABLE infra.a2a_tasks RENAME COLUMN owner_wallet TO owner_principal;
    END IF;

    ALTER TABLE infra.a2a_tasks ALTER COLUMN owner_principal TYPE TEXT;
    UPDATE infra.a2a_tasks SET owner_principal = 'eth:' || lower(owner_principal)
      WHERE owner_principal IS NOT NULL AND owner_principal !~ '^[a-z]+:';
  END IF;
END $$;

-- ============================================================
-- 2. Helper functions
-- ============================================================
CREATE OR REPLACE FUNCTION current_principal()
  RETURNS TEXT
  LANGUAGE SQL STABLE
AS $$
  SELECT nullif(current_setting('jwt.claims.principal_id', true), '');
$$;

-- ADMIN_WALLET_ADDRESSES env stays a CSV of bare 0x... addresses (admin
-- onboarding is wallet-only by design; see issue #79). is_admin() therefore
-- only matches when the current principal is `eth:<addr>` whose stripped
-- address is in the list. Non-`eth:` principals never match.
CREATE OR REPLACE FUNCTION is_admin()
  RETURNS BOOLEAN
  LANGUAGE SQL STABLE
AS $$
  SELECT COALESCE(
    current_principal() IS NOT NULL
    AND current_principal() LIKE 'eth:%'
    AND lower(substring(current_principal() FROM 5)) = ANY(
      string_to_array(
        lower(replace(
          coalesce(current_setting('app.admin_addresses', true), ''),
          ' ', ''
        )),
        ','
      )
    ),
    false
  );
$$;

-- ============================================================
-- 3. Clients table
-- ============================================================
CREATE TABLE IF NOT EXISTS clients (
  id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  owner_principal   TEXT NOT NULL,
  -- Display-only contact for non-eth principals (Google sub is opaque, so
  -- admin tooling renders email for human readability). Populated only by
  -- the device-flow client_register intent path; SIWE-onboarded clients
  -- leave this NULL.
  owner_email       TEXT,
  client_name       TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  allowed_agent_ids TEXT[] NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent: existing dev DBs from PR A only have the columns above sans
-- owner_email. Add it here so re-applying schema.sql brings them forward.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS owner_email TEXT;
-- Drop the legacy soft-delete column. As of #XXX agents/clients are
-- hard-deleted; the column is unused everywhere and the trigger / function
-- paths below stop referencing it in the same change.
ALTER TABLE clients DROP COLUMN IF EXISTS revoked;

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;

-- Authenticated users see their own clients; admins see all
DROP POLICY IF EXISTS clients_select ON clients;
CREATE POLICY clients_select ON clients
  FOR SELECT TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

-- Users can insert clients they own; admins can insert on behalf of any principal.
-- The admin branch is needed by register_client() when called with an explicit
-- owner_principal argument.
DROP POLICY IF EXISTS clients_insert ON clients;
CREATE POLICY clients_insert ON clients
  FOR INSERT TO app_authenticated
  WITH CHECK (owner_principal = current_principal() OR is_admin());

-- Users can update their own clients; admins can update all
DROP POLICY IF EXISTS clients_update ON clients;
CREATE POLICY clients_update ON clients
  FOR UPDATE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

-- Users can delete their own clients; admins can delete all
DROP POLICY IF EXISTS clients_delete ON clients;
CREATE POLICY clients_delete ON clients
  FOR DELETE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

-- app_postgraphile bypasses RLS (used by server for token lookup)
DROP POLICY IF EXISTS clients_postgraphile ON clients;
CREATE POLICY clients_postgraphile ON clients
  FOR ALL TO app_postgraphile
  USING (true)
  WITH CHECK (true);

-- token_hash is never exposed via GraphQL — hide from PostGraphile
COMMENT ON COLUMN clients.token_hash IS E'@omit';

-- Block the auto-generated create mutation: token_hash cannot be supplied via
-- GraphQL (it is @omit) so PostGraphile's createClient would fail at runtime.
-- Clients must be created through register_client() which generates the token.
-- Also block auto-generated delete: the custom delete_client(TEXT) SQL
-- function (below) is the canonical path because it cleans up both the
-- legacy clients row and the agents shadow row; exposing PostGraphile's
-- deleteClientById alongside it also causes a `DeleteClientPayload` type
-- name conflict on schema build.
COMMENT ON TABLE clients IS E'@omit create,delete';

-- ============================================================
-- 3b. Agents table (unified server-side persistence model)
-- ============================================================
-- Source of truth for one operator-facing agent registration. The legacy
-- `clients` and `agent_policies` tables are kept for compatibility during the
-- migration, but server runtime paths should prefer this table.
CREATE TABLE IF NOT EXISTS agents (
  id                TEXT PRIMARY KEY,
  client_id         TEXT NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
  owner_principal   TEXT NOT NULL,
  owner_email       TEXT,
  name              TEXT NOT NULL,
  token_hash        TEXT NOT NULL UNIQUE,
  allowed_callers   TEXT[] NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Account discovery checks for ambiguous case-folded local parts, including offline registrations.
CREATE INDEX IF NOT EXISTS agents_webfinger_local_idx ON agents (lower(id));

ALTER TABLE agents ADD COLUMN IF NOT EXISTS owner_email TEXT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS client_id TEXT UNIQUE DEFAULT gen_random_uuid()::text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS allowed_callers TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE agents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- x402 pricing for this agent, or NULL for a free agent (the default).
-- Shape is validated in the server by `X402PricingSchema`
-- (src/x402/pricing.ts), a union discriminated on `scheme`:
--
--   exact (default when `scheme` is absent) — a flat fee per call:
--     { network, amount, asset, payTo, description?, extra? }
--
--   upto — metered, billed on the tokens the call actually consumed:
--     { scheme: 'upto', network, asset, payTo, maxAmount, facilitatorAddress,
--       rates: { input, output, cachedInput? },   -- atomic units per MTok
--       minAmount?, description?, extra? }
--
-- Every amount is a decimal string in the asset's smallest unit, never a
-- number: 18-decimal assets exceed a double's exact integer range.
--
-- JSONB rather than columns because the offering follows the x402 spec, whose
-- scheme-specific fields would otherwise be a column migration each time.
--
-- Writable only through the admin API, never through GraphQL: `payTo` decides
-- who receives money, so it gets the same DB-owned trust boundary as
-- allowed_callers.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS x402_pricing JSONB;
-- Opt-in for requester tool approvals (docs/tool-approval-v1.md). When true,
-- the federated requester whose exact grant originated a live execution may
-- decide that execution's pending native tool approvals at
-- /agents/:id/approvals/:requestId. Default false: only the owner or a bridge
-- administrator decides. Writable only through the owner admin API.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS requester_approvals_enabled BOOLEAN NOT NULL DEFAULT false;
-- See clients.revoked drop note above. Agents was the shadow column.
ALTER TABLE agents DROP COLUMN IF EXISTS revoked;
UPDATE agents SET client_id = gen_random_uuid()::text WHERE client_id IS NULL;
ALTER TABLE agents ALTER COLUMN client_id SET NOT NULL;

ALTER TABLE agents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agents_select ON agents;
CREATE POLICY agents_select ON agents
  FOR SELECT TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

DROP POLICY IF EXISTS agents_insert ON agents;
CREATE POLICY agents_insert ON agents
  FOR INSERT TO app_authenticated
  WITH CHECK (owner_principal = current_principal() OR is_admin());

DROP POLICY IF EXISTS agents_update ON agents;
CREATE POLICY agents_update ON agents
  FOR UPDATE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin())
  WITH CHECK (owner_principal = current_principal() OR is_admin());

DROP POLICY IF EXISTS agents_delete ON agents;
CREATE POLICY agents_delete ON agents
  FOR DELETE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

DROP POLICY IF EXISTS agents_postgraphile ON agents;
CREATE POLICY agents_postgraphile ON agents
  FOR ALL TO app_postgraphile
  USING (true)
  WITH CHECK (true);

COMMENT ON COLUMN agents.token_hash IS E'@omit';
-- Readable (an owner should see what their agent charges) but never writable
-- through GraphQL — the admin API is the only write path, mirroring
-- agent_policies.allowed_callers.
COMMENT ON COLUMN agents.x402_pricing IS E'@omit create,update';
COMMENT ON COLUMN agents.requester_approvals_enabled IS E'@omit create,update';
-- Mirrors `clients`: token_hash is server-managed (no create), and the
-- semantic delete path is `delete_client(TEXT)` which removes both the
-- agents row and the legacy clients row in one transaction. Letting
-- GraphQL clients call `deleteAgentById` directly would leave an orphan
-- `clients` row.
COMMENT ON TABLE agents IS E'@omit create,delete';

-- ------------------------------------------------------------
-- 3a. Client CRUD mutations (exposed by PostGraphile)
-- ------------------------------------------------------------

-- Agent ids the bridge reserves for itself. Mirrored in
-- packages/server/src/reserved-agent-ids.ts — keep both lists in sync.
-- The case-insensitive comparison matches the TS layer's behavior so a
-- caller can't bypass by sending 'Admin' / 'ADMIN'.
CREATE OR REPLACE FUNCTION assert_no_reserved_agent_ids(allowed_agent_ids TEXT[])
RETURNS VOID
  LANGUAGE plpgsql
  IMMUTABLE
AS $$
DECLARE
  v_reserved TEXT[] := ARRAY['admin'];
  v_id TEXT;
BEGIN
  IF allowed_agent_ids IS NULL THEN RETURN; END IF;
  FOREACH v_id IN ARRAY allowed_agent_ids LOOP
    IF lower(v_id) = ANY(v_reserved) THEN
      RAISE EXCEPTION 'agent id "%" is reserved by the bridge', v_id
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION assert_no_reserved_agent_ids(TEXT[]) IS
  'Raise if any element of allowed_agent_ids is reserved (e.g. "admin"). Mirrors RESERVED_AGENT_IDS in packages/server/src/reserved-agent-ids.ts.';

-- Trigger that runs the assertion on every INSERT and UPDATE of clients.
-- Catches paths the explicit PERFORM in register_client() /
-- update_client_allowed_agents() can't reach: PostGraphile's auto-generated
-- updateClientById / patchClient mutations (the `clients` table only carries
-- `@omit create`, not `@omit update`), direct SQL from psql, and any future
-- code that bypasses the wrapper functions. This is the load-bearing gate;
-- the explicit PERFORM calls in the wrapper functions are kept for clearer
-- error context but are no longer the only line of defense.
CREATE OR REPLACE FUNCTION trg_clients_assert_no_reserved_agent_ids()
RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM assert_no_reserved_agent_ids(NEW.allowed_agent_ids);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS clients_assert_no_reserved_agent_ids ON clients;
CREATE TRIGGER clients_assert_no_reserved_agent_ids
  BEFORE INSERT OR UPDATE OF allowed_agent_ids ON clients
  FOR EACH ROW EXECUTE FUNCTION trg_clients_assert_no_reserved_agent_ids();

CREATE OR REPLACE FUNCTION trg_agents_assert_no_reserved_agent_id()
RETURNS TRIGGER
  LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM assert_no_reserved_agent_ids(ARRAY[NEW.id]);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS agents_assert_no_reserved_agent_id ON agents;
CREATE TRIGGER agents_assert_no_reserved_agent_id
  BEFORE INSERT OR UPDATE OF id ON agents
  FOR EACH ROW EXECUTE FUNCTION trg_agents_assert_no_reserved_agent_id();

-- Token-carrying return type for register / rotate.
-- Wrapped in DO so the migration is idempotent. Dropped-and-recreated to
-- match the post-#XXX shape after the `revoked` field was removed.
DROP TYPE IF EXISTS client_with_token CASCADE;
CREATE TYPE client_with_token AS (
  id                TEXT,
  owner_principal   TEXT,
  client_name       TEXT,
  allowed_agent_ids TEXT[],
  created_at        TIMESTAMPTZ,
  token             TEXT
);

-- Register a new client. Admins may pass an explicit owner_principal to create
-- on behalf of another principal; non-admins own the client themselves
-- regardless of what they pass. Returns the raw bearer token — shown only once.
-- Principal validation/normalization is performed in the TypeScript layer
-- (packages/server/src/auth/principal.ts validatePrincipal) before the value
-- ever reaches this function or the jwt.claims.principal_id session var, so
-- this body trusts its inputs.
CREATE OR REPLACE FUNCTION register_client(
  client_name       TEXT,
  allowed_agent_ids TEXT[],
  owner_principal   TEXT DEFAULT NULL
) RETURNS client_with_token
  LANGUAGE plpgsql
  SECURITY INVOKER
AS $$
DECLARE
  v_raw_token  TEXT;
  v_token_hash TEXT;
  v_owner      TEXT;
  v_agent_id   TEXT;
  v_client_id  TEXT;
  v_row        client_with_token;
BEGIN
  PERFORM assert_no_reserved_agent_ids(register_client.allowed_agent_ids);
  IF COALESCE(array_length(register_client.allowed_agent_ids, 1), 0) <> 1 THEN
    RAISE EXCEPTION 'exactly one allowed_agent_id is required';
  END IF;
  v_agent_id := register_client.allowed_agent_ids[1];

  v_raw_token  := encode(gen_random_bytes(32), 'hex');
  v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');

  IF is_admin() AND register_client.owner_principal IS NOT NULL THEN
    v_owner := register_client.owner_principal;
  ELSE
    IF current_principal() IS NULL THEN
      RAISE EXCEPTION 'current principal is not set';
    END IF;
    v_owner := current_principal();
  END IF;

  INSERT INTO agents AS a (id, owner_principal, name, token_hash)
  VALUES (
    v_agent_id,
    v_owner,
    register_client.client_name,
    v_token_hash
  )
  RETURNING a.client_id INTO v_client_id;

  -- Compatibility shadow for existing GraphQL clients and direct SQL tooling.
  INSERT INTO clients AS c (id, owner_principal, client_name, token_hash, allowed_agent_ids)
  VALUES (
    v_client_id,
    v_owner,
    register_client.client_name,
    v_token_hash,
    ARRAY[v_agent_id]
  )
  ON CONFLICT (id) DO NOTHING;

  SELECT v_client_id, a.owner_principal, a.name, ARRAY[a.id], a.created_at, v_raw_token
  FROM agents a
  WHERE a.id = v_agent_id
  INTO v_row;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION register_client(TEXT, TEXT[], TEXT) IS
  'Register a new client. Admins may pass ownerPrincipal to create on behalf of another principal; non-admins always own the resulting client. Returns the raw bearer token — shown only once.';

-- Drop the legacy soft-delete functions on re-deploy. The top-of-file
-- migration block only runs them on the wallet→principal path; on a DB
-- that's already migrated we still want the obsolete functions gone so
-- nothing can call them.
DROP FUNCTION IF EXISTS revoke_client(TEXT);
DROP FUNCTION IF EXISTS unrevoke_client(TEXT);

-- Hard-delete a client and its shadow agents row. Replaces the legacy
-- revoke/unrevoke pair: the soft-delete flag was never observed by any
-- audit/log path, and the only consumer (`ws.ts`) treated revoked rows as
-- "not found" anyway, so the soft state added no real value. Deleting the
-- `clients` row cascades to `agent_policies` via FK ON DELETE CASCADE.
-- RLS authorizes the delete (owner or admin).
CREATE OR REPLACE FUNCTION delete_client(client_id TEXT)
RETURNS clients
  LANGUAGE plpgsql
  SECURITY INVOKER
AS $$
DECLARE
  v_row clients;
  v_target_client_id TEXT;
BEGIN
  -- Resolve to the canonical clients.id whether the caller passed the
  -- client_id or the agent_id (which is the same string after #218).
  SELECT a.client_id INTO v_target_client_id
  FROM agents a
  WHERE a.client_id = delete_client.client_id OR a.id = delete_client.client_id;

  IF v_target_client_id IS NULL THEN
    v_target_client_id := delete_client.client_id;
  END IF;

  DELETE FROM agents AS a
  WHERE a.client_id = v_target_client_id;

  DELETE FROM clients AS c
  WHERE c.id = v_target_client_id
  RETURNING c.* INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'client not found or not authorized: %', delete_client.client_id;
  END IF;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION delete_client(TEXT) IS
  'Hard-delete a client and its agent registration. Active WebSocket sessions are closed asynchronously by the admin-api caller (Registry.disconnectClient) — registry sync is out of scope here.';

-- Issue a new bearer token for an existing client, replacing token_hash.
-- Returns the raw token — shown only once.
CREATE OR REPLACE FUNCTION rotate_client_token(client_id TEXT)
RETURNS client_with_token
  LANGUAGE plpgsql
  SECURITY INVOKER
AS $$
DECLARE
  v_raw_token  TEXT;
  v_token_hash TEXT;
  v_row        client_with_token;
BEGIN
  v_raw_token  := encode(gen_random_bytes(32), 'hex');
  v_token_hash := encode(digest(v_raw_token, 'sha256'), 'hex');

  UPDATE agents AS a
  SET token_hash = v_token_hash, updated_at = now()
  WHERE a.client_id = rotate_client_token.client_id OR a.id = rotate_client_token.client_id;

  UPDATE clients AS c
  SET token_hash = v_token_hash
  WHERE c.id = rotate_client_token.client_id
     OR c.id = (SELECT a.client_id FROM agents AS a WHERE a.id = rotate_client_token.client_id)
  RETURNING c.id, c.owner_principal, c.client_name, c.allowed_agent_ids, c.created_at, v_raw_token
  INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'client not found or not authorized: %', rotate_client_token.client_id;
  END IF;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION rotate_client_token(TEXT) IS
  'Issue a new bearer token for a client. Returns the raw token — shown only once. Previous tokens are immediately invalidated for new connections.';

-- Compatibility wrapper for replacing the single agent id bound to a legacy
-- client registration.
CREATE OR REPLACE FUNCTION update_client_allowed_agents(
  client_id         TEXT,
  allowed_agent_ids TEXT[]
) RETURNS clients
  LANGUAGE plpgsql
  SECURITY INVOKER
AS $$
DECLARE
  v_row clients;
  v_target_client_id TEXT;
BEGIN
  PERFORM assert_no_reserved_agent_ids(update_client_allowed_agents.allowed_agent_ids);
  IF COALESCE(array_length(update_client_allowed_agents.allowed_agent_ids, 1), 0) <> 1 THEN
    RAISE EXCEPTION 'exactly one allowed_agent_id is required';
  END IF;

  SELECT a.client_id INTO v_target_client_id
  FROM agents a
  WHERE a.client_id = update_client_allowed_agents.client_id
     OR a.id = update_client_allowed_agents.client_id;

  IF v_target_client_id IS NULL THEN
    RAISE EXCEPTION 'client not found or not authorized: %', update_client_allowed_agents.client_id;
  END IF;

  UPDATE agents AS a
  SET id = update_client_allowed_agents.allowed_agent_ids[1], updated_at = now()
  WHERE a.client_id = v_target_client_id;

  UPDATE clients AS c
  SET allowed_agent_ids = update_client_allowed_agents.allowed_agent_ids
  WHERE c.id = v_target_client_id
  RETURNING c.* INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'client not found or not authorized: %', update_client_allowed_agents.client_id;
  END IF;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION update_client_allowed_agents(TEXT, TEXT[]) IS
  'Compatibility wrapper for replacing the single agent id bound to a client registration.';

-- ============================================================
-- 4. Infra schema (not exposed via PostGraphile / GraphQL)
-- ============================================================
CREATE SCHEMA IF NOT EXISTS infra;

CREATE TABLE IF NOT EXISTS infra.a2a_tasks (
  task_id         TEXT PRIMARY KEY,
  context_id      TEXT NOT NULL,
  state           TEXT NOT NULL,
  task_json       JSONB NOT NULL,
  owner_principal TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The claim and initial task commit together. Retention frees the message ID.
CREATE TABLE IF NOT EXISTS infra.a2a_initial_messages (
  message_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  task_id TEXT UNIQUE NOT NULL REFERENCES infra.a2a_tasks(task_id)
    ON DELETE CASCADE ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED
);

-- Existing installations predate per-agent task ownership. Leave legacy rows
-- unowned (and therefore invisible to every scoped A2A handler); their owning
-- agent cannot be recovered reliably from task_json.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS owner_agent TEXT;
-- OAuth token-exchange continuity. These are normalized authorization bindings,
-- never assertion/token bytes. Legacy tasks remain NULL and keep their
-- existing bearer behavior.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS owner_actor TEXT;
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS authorization_profile TEXT;
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS authorization_key TEXT;
-- A removed federated grant is permanently revoked for tasks that were
-- created under it. Re-adding the same receiver-policy tuple authorizes new
-- exchanges but must not resurrect authority over historical tasks.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS authorization_revoked_at TIMESTAMPTZ;
-- Server-private identity of the task's latest dispatch (execution-marker.ts):
-- the executionId for replay-capable clients, a random nonce otherwise. Task
-- writes from a request whose dispatch is no longer this value are skipped.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS dispatch_id TEXT;

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_agent_context_principal
  ON infra.a2a_tasks (owner_agent, context_id, owner_principal, created_at);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context_principal
  ON infra.a2a_tasks (context_id, owner_principal, created_at);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_agent_actor
  ON infra.a2a_tasks (owner_agent, owner_actor, created_at);

-- Drop the legacy index name from before the rename so re-running schema.sql
-- on a renamed dev DB doesn't leave a stale index pointing at the old column.
DROP INDEX IF EXISTS infra.idx_a2a_tasks_context_wallet;

-- Out-of-heap storage for inline file-artifact bytes (issue #640 / #641 —
-- bridge OOM under concurrent attachments). The bytes that used to live inline
-- in `task_json` (and pinned on the V8 heap in the in-flight task object) are
-- streamed here instead; `task_json` keeps only a lightweight reference and the
-- bytes are rehydrated on read. The bytes are stored as the Base64 the frame
-- already carries (TEXT `payload`, see below), not decoded to BYTEA. Rows are
-- owned by their task row and cascade-deleted with it, so task deletion /
-- retention / orphan cleanup reclaim them automatically.
-- `payload` holds the file part's Base64 bytes AS-IS (TEXT), not decoded to
-- BYTEA: the postgres.js text protocol hex-encodes a BYTEA parameter into a
-- doubled string on the V8 heap for every concurrent write, which is exactly
-- the heap pressure this change exists to remove. Storing the Base64 the frame
-- already carries means the write reuses that string (no new heap copy) and a
-- read hands it straight back as `raw` (no re-encode). Disk cost is the natural
-- ~4/3 Base64 size, not a doubling.
CREATE TABLE IF NOT EXISTS infra.a2a_task_artifacts (
  task_id     TEXT NOT NULL REFERENCES infra.a2a_tasks(task_id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL,
  part_index  INT  NOT NULL,
  payload     TEXT NOT NULL,
  media_type  TEXT,
  filename    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, artifact_id, part_index)
);

GRANT USAGE ON SCHEMA infra TO app_postgraphile;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA infra TO app_postgraphile;
ALTER DEFAULT PRIVILEGES IN SCHEMA infra
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_postgraphile;

-- RFC 8693 token-exchange access tokens. Profiles derive the authorization
-- context; the bridge owns the opaque token lifecycle shared by all profiles.
-- `allowed_caller` is the exact receiver policy key that authorized issuance.
CREATE TABLE IF NOT EXISTS infra.oauth_token_exchange_access_tokens (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  token_hash      TEXT NOT NULL UNIQUE,
  profile_id      TEXT NOT NULL,
  agent_id        TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  resource        TEXT NOT NULL,
  principal_id    TEXT NOT NULL,
  actor_id        TEXT NOT NULL,
  allowed_caller  TEXT NOT NULL,
  attestation     JSONB,
  scopes          TEXT[] NOT NULL,
  task_id         TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked         BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at    TIMESTAMPTZ
);

ALTER TABLE infra.oauth_token_exchange_access_tokens
  ADD COLUMN IF NOT EXISTS attestation JSONB;
ALTER TABLE infra.oauth_token_exchange_access_tokens
  ADD COLUMN IF NOT EXISTS resource TEXT;
ALTER TABLE infra.oauth_token_exchange_access_tokens
  ADD COLUMN IF NOT EXISTS task_id TEXT;

CREATE INDEX IF NOT EXISTS oauth_token_exchange_tokens_active_idx
  ON infra.oauth_token_exchange_access_tokens (profile_id, agent_id, actor_id, expires_at)
  WHERE revoked = false;

-- Atomic replay protection over SHA-256(profile_id,iss,jti). A single exchange consumes
-- the subject and client assertion tuples in one transaction.
CREATE TABLE IF NOT EXISTS infra.oauth_token_exchange_replays (
  digest      BYTEA PRIMARY KEY,
  profile_id  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oauth_token_exchange_replays_expiry_idx
  ON infra.oauth_token_exchange_replays (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  infra.oauth_token_exchange_access_tokens,
  infra.oauth_token_exchange_replays
TO app_postgraphile;

-- Owner-scoped, atomic removal for a federated receiver grant. The caller runs
-- as app_authenticated for agents RLS, which intentionally has no direct
-- privilege on the private infra tables. A narrowly-scoped SECURITY DEFINER
-- function performs the policy mutation and irreversible token/task
-- revocation after re-checking owner/admin authority itself.
CREATE OR REPLACE FUNCTION revoke_federated_caller_authorization(
  p_agent_id TEXT,
  p_authorization_key TEXT
)
RETURNS TABLE (allowed_callers TEXT[], removed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, infra
AS $$
DECLARE
  current_callers TEXT[];
BEGIN
  IF p_authorization_key NOT LIKE 'federated:v1:%'
     AND p_authorization_key NOT LIKE 'federated-delegation:v1:%' THEN
    RAISE EXCEPTION 'authorization key is not a canonical federated caller'
      USING ERRCODE = '22023';
  END IF;

  SELECT a.allowed_callers
  INTO current_callers
  FROM public.agents AS a
  WHERE a.id = p_agent_id
    AND (
      a.owner_principal = public.current_principal()
      OR public.is_admin()
    )
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  removed := p_authorization_key = ANY(current_callers);
  IF removed THEN
    UPDATE public.agents AS a
    SET allowed_callers = array_remove(a.allowed_callers, p_authorization_key),
        updated_at = now()
    WHERE a.id = p_agent_id
    RETURNING a.allowed_callers INTO current_callers;
  END IF;

  UPDATE infra.oauth_token_exchange_access_tokens AS token
  SET revoked = true
  WHERE token.agent_id = p_agent_id
    AND token.allowed_caller = p_authorization_key
    AND token.revoked = false;

  UPDATE infra.a2a_tasks AS task
  SET authorization_revoked_at = COALESCE(task.authorization_revoked_at, now()),
      updated_at = now()
  WHERE task.owner_agent = p_agent_id
    AND task.authorization_key = p_authorization_key
    AND task.authorization_revoked_at IS NULL;

  allowed_callers := current_callers;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION revoke_federated_caller_authorization(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION revoke_federated_caller_authorization(TEXT, TEXT)
  TO app_authenticated, app_postgraphile;

-- ============================================================
-- 5. Agent Policies table
-- ============================================================
-- Each policy is owned by the client that registered the agent. When the
-- owning client is deleted the policy cascades, so orphan rows cannot
-- accumulate (see #23). client_id is set in INSERT/upsert on WS registration.
CREATE TABLE IF NOT EXISTS agent_policies (
  agent_id         TEXT PRIMARY KEY,
  owner_principal  TEXT NOT NULL,
  client_id        TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  allowed_callers  TEXT[] NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_policies_client_id
  ON agent_policies (client_id);

ALTER TABLE agent_policies ENABLE ROW LEVEL SECURITY;

-- Legacy compatibility table. New server runtime paths use agents.allowed_callers.
-- Keep this hidden from generated mutations while old databases migrate.
COMMENT ON TABLE agent_policies IS E'@omit create,update,delete';
COMMENT ON COLUMN agent_policies.allowed_callers IS E'@omit create,update';

-- Authenticated users see their own policies; admins see all.
DROP POLICY IF EXISTS agent_policies_select ON agent_policies;
CREATE POLICY agent_policies_select ON agent_policies
  FOR SELECT TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

-- INSERT/UPDATE are allowed for the same owner/admin predicate because admin
-- tools can pre-create policies during setup, then mutate allowed_callers.
-- Direct mutations remain hidden from GraphQL via @omit.
DROP POLICY IF EXISTS agent_policies_insert ON agent_policies;
DROP POLICY IF EXISTS agent_policies_update ON agent_policies;
CREATE POLICY agent_policies_insert ON agent_policies
  FOR INSERT TO app_authenticated
  WITH CHECK (owner_principal = current_principal() OR is_admin());
CREATE POLICY agent_policies_update ON agent_policies
  FOR UPDATE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin())
  WITH CHECK (owner_principal = current_principal() OR is_admin());

-- DELETE policy exists solely so ON DELETE CASCADE from clients works when a
-- user (running as app_authenticated) deletes their own client. The direct
-- delete mutation is still hidden from GraphQL via COMMENT ON TABLE @omit.
DROP POLICY IF EXISTS agent_policies_delete ON agent_policies;
CREATE POLICY agent_policies_delete ON agent_policies
  FOR DELETE TO app_authenticated
  USING (owner_principal = current_principal() OR is_admin());

-- app_postgraphile bypasses RLS (used by server for auth checks)
DROP POLICY IF EXISTS agent_policies_postgraphile ON agent_policies;
CREATE POLICY agent_policies_postgraphile ON agent_policies
  FOR ALL TO app_postgraphile
  USING (true)
  WITH CHECK (true);

CREATE SCHEMA IF NOT EXISTS bridge_private;
CREATE TABLE IF NOT EXISTS bridge_private.issued_registration_ids (client_id TEXT PRIMARY KEY);

-- One-time compatibility backfill. Legacy rows allowed multiple agent ids per
-- client token; the new model is 1:1 and the daemon config only stores one
-- agent_id, so we migrate the first allowed id as the persisted agent id.
INSERT INTO agents (
  id,
  client_id,
  owner_principal,
  owner_email,
  name,
  token_hash,
  allowed_callers,
  created_at,
  updated_at
)
SELECT
  c.allowed_agent_ids[1],
  c.id,
  c.owner_principal,
  c.owner_email,
  c.client_name,
  c.token_hash,
  COALESCE(ap.allowed_callers, '{}'),
  c.created_at,
  COALESCE(ap.updated_at, c.created_at)
FROM clients c
LEFT JOIN agent_policies ap ON ap.agent_id = c.allowed_agent_ids[1]
WHERE array_length(c.allowed_agent_ids, 1) >= 1
  -- A renamed canonical registration can have an older shadow address.
  AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.client_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM bridge_private.issued_registration_ids r WHERE r.client_id = c.id)
ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------
-- 5a. Agent id availability probe
-- ------------------------------------------------------------
-- registerClient() accepts the legacy allowed_agent_ids list but now requires
-- exactly one id and writes it to agents.id. agents_select RLS hides rows
-- owned by other principals, so a non-admin cannot distinguish 'free' from
-- 'taken by someone else' with a direct query.
--
-- This function returns boolean availability only, bypassing RLS via
-- SECURITY DEFINER so the check is authoritative across all owners. It does
-- NOT expose owner_principal or any metadata — callers learn only whether the
-- id is claimable.
CREATE OR REPLACE FUNCTION agent_id_available(agent_id TEXT)
  RETURNS BOOLEAN
  LANGUAGE plpgsql STABLE
  SECURITY DEFINER
  -- pg_catalog first, public second, and pg_temp is intentionally absent:
  -- with pg_temp in the path any role that can CREATE TEMP could shadow an
  -- unqualified reference and hijack a definer-privileged resolution. The
  -- function schema-qualifies agents for the same reason.
  SET search_path = pg_catalog, public
AS $$
BEGIN
  -- Reject NULL/empty explicitly. Without this, `agent_id = NULL` matches no
  -- rows and the function would return true, giving a misleading "available"
  -- signal for an obviously invalid id (PostGraphile surfaces the arg as
  -- nullable String).
  IF agent_id_available.agent_id IS NULL OR agent_id_available.agent_id = '' THEN
    RAISE EXCEPTION 'agent_id must be a non-empty string'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NOT EXISTS(
    SELECT 1 FROM public.agents a
    WHERE a.id = agent_id_available.agent_id
  );
END;
$$;

-- Schema setup runs as a superuser, so without an explicit ALTER OWNER the
-- definer context would be superuser — overkill for reading one table and a
-- latent escalation surface for future edits. app_postgraphile already has
-- the RLS-bypass policy on agents, which is exactly (and only) what this
-- function needs to cross-principal SELECT.
ALTER FUNCTION agent_id_available(TEXT) OWNER TO app_postgraphile;

COMMENT ON FUNCTION agent_id_available(TEXT) IS
  'Check whether an agent_id is free to claim. Returns true when no agents row holds the id, false when any principal (including the caller) already owns it. Never exposes owner_principal or other metadata — boolean only.';

-- ============================================================
-- 6. Session tokens: opaque tokens issued via SIWE / device flow
-- ============================================================
-- `audience` partitions the table into two distinct token kinds with
-- different prefixes, sites of use, and security envelopes (see #79):
--   'caller'         — `vbc_caller_*`, used as Bearer at /agents/:id by
--                       a third-party A2A caller invoking somebody else's
--                       agent. Matched against allowed_callers.
--   'owner_session'  — `vbc_owner_*`, used as Bearer at /graphql and
--                       POST / by the resource owner for self-service
--                       (admin agent chat, client/policy CRUD). Matched
--                       against owner_principal under RLS.
-- The two kinds intentionally cannot be cross-used; the corresponding
-- HTTP guards reject mismatched prefixes (see agent-auth.ts /
-- http.tsx / postgraphile.ts).
CREATE TABLE IF NOT EXISTS callers (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  token_hash      TEXT NOT NULL UNIQUE,
  principal_id    TEXT NOT NULL,
  provider        TEXT NOT NULL,
  audience        TEXT NOT NULL DEFAULT 'caller',
  email           TEXT,
  label           TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  last_used_at    TIMESTAMPTZ,
  revoked         BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotent: re-applying schema.sql on dev DBs from earlier PRs adds the
-- audience column. Existing rows default to 'caller', preserving prior
-- behavior for anyone who already has a vbc_caller_* token in flight.
ALTER TABLE callers ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'caller';

CREATE INDEX IF NOT EXISTS callers_principal_active_idx
  ON callers(principal_id) WHERE revoked = false;
CREATE INDEX IF NOT EXISTS callers_audience_active_idx
  ON callers(audience) WHERE revoked = false;

ALTER TABLE callers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS callers_postgraphile ON callers;
CREATE POLICY callers_postgraphile ON callers
  FOR ALL TO app_postgraphile USING (true) WITH CHECK (true);

-- Server-managed only; never expose via GraphQL
COMMENT ON TABLE callers IS E'@omit';

-- Transient device flow sessions (RFC-8628). `intent` selects what the token
-- endpoint materializes once the session is approved:
--   'caller'           — issue a vbc_caller_* token in the callers table
--                        (the original A2A-caller authorization use case).
--   'client_register'  — call register_client() and return CLIENT_TOKEN +
--                        client_id without ever creating a callers row;
--                        intent_params carries client_name and
--                        allowed_agent_ids for the call. This is the
--                        device-flow onboarding path for vicoop-client
--                        operators (issue #79).
CREATE TABLE IF NOT EXISTS device_sessions (
  device_code       TEXT PRIMARY KEY,
  user_code         TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL,
  principal_id      TEXT,
  email             TEXT,
  intent            TEXT NOT NULL DEFAULT 'caller',
  intent_params     JSONB,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at       TIMESTAMPTZ
);

-- Idempotent: existing dev DBs from PR A only have the original columns. Add
-- the new ones here so re-applying schema.sql brings them forward.
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS intent TEXT NOT NULL DEFAULT 'caller';
ALTER TABLE device_sessions ADD COLUMN IF NOT EXISTS intent_params JSONB;

CREATE INDEX IF NOT EXISTS device_sessions_pending_idx
  ON device_sessions(user_code) WHERE status = 'pending';

ALTER TABLE device_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS device_sessions_postgraphile ON device_sessions;
CREATE POLICY device_sessions_postgraphile ON device_sessions
  FOR ALL TO app_postgraphile USING (true) WITH CHECK (true);

COMMENT ON TABLE device_sessions IS E'@omit';

-- Consumed SIWE nonces, scoped per (principal_id, nonce). Prevents replay of a
-- captured (message, signature) at POST /auth/siwe/exchange: without this, an
-- attacker who intercepted a valid SIWE could mint fresh vbc_caller_* tokens
-- until SIWE expirationTime, defeating per-token revocation. The per-principal
-- scoping means a bogus signature (→ wrong recovered principal) can only burn
-- its own nonce, not a legitimate signer's.
CREATE TABLE IF NOT EXISTS used_siwe_nonces (
  principal_id    TEXT NOT NULL,
  nonce           TEXT NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  used_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, nonce)
);

CREATE INDEX IF NOT EXISTS used_siwe_nonces_expires_idx
  ON used_siwe_nonces(expires_at);

ALTER TABLE used_siwe_nonces ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS used_siwe_nonces_postgraphile ON used_siwe_nonces;
CREATE POLICY used_siwe_nonces_postgraphile ON used_siwe_nonces
  FOR ALL TO app_postgraphile USING (true) WITH CHECK (true);

COMMENT ON TABLE used_siwe_nonces IS E'@omit';

-- One-time replay claims for verified Mentionable PlatformIdentityCredential
-- proofs. Only a digest of (issuer, domain, challenge) is retained; the raw VC,
-- proof and presentation fields never enter Postgres. The primary key makes
-- consume atomic across bridge instances.
CREATE TABLE IF NOT EXISTS identity_vc_replays (
  digest       BYTEA PRIMARY KEY,
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS identity_vc_replays_expires_idx
  ON identity_vc_replays(expires_at);

ALTER TABLE identity_vc_replays ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS identity_vc_replays_postgraphile ON identity_vc_replays;
CREATE POLICY identity_vc_replays_postgraphile ON identity_vc_replays
  FOR ALL TO app_postgraphile USING (true) WITH CHECK (true);

COMMENT ON TABLE identity_vc_replays IS E'@omit';

-- ============================================================
-- 6c. x402 payment offerings
-- ============================================================
-- One row per x402 payment round-trip, keyed by the A2A task it gates.
-- Backs `PostgresX402Store` (src/x402/store.ts), which implements both the
-- SDK's `BaseX402Store` and its `MerchantOfferStore` on the same row.
--
-- Why this must be in Postgres and not in process memory: the round-trip
-- spans two HTTP requests — turn 1 advertises the offering and answers
-- `input-required`, turn 2 carries the signed payload — and the bridge runs
-- several Fly instances behind a load balancer. Turn 2 regularly lands on an
-- instance that never saw turn 1. With an in-memory store that reads as "no
-- offering for this task" and the payment is refused (the payer is not
-- charged, but the call fails). Restarts do the same to a single instance.
--
-- `entry` is the SDK's `X402StoreEntry` verbatim — the advertised offering,
-- lifecycle status, and, once settled, the receipt (tx hash, payer, amount).
-- It is the audit record of what was charged, so rows outlive the task only
-- until it terminates, at which point `clearOffering` deletes them.
--
-- `expires_at` is duplicated out of `entry` so expiry is a WHERE clause: the
-- store contract requires `get` to return nothing past the deadline, and a
-- filtered read satisfies it lazily, with no background reaper.
-- The key is `(agent_id, task_id)`, not `task_id` alone. Tasks are resolved by
-- id from a store shared across every agent (see #453), so a task created at
-- agent A can be resumed at agent B's endpoint. Keyed on task_id alone, B's
-- gate would find A's offering and accept A's cheap signature as payment for
-- B's work.
--
-- `offer` is the full `MerchantOffer` frozen when the offering was published.
-- Settlement must price from this, never from the agent's live pricing: the
-- two turns of a payment are separate requests, and a reprice in between would
-- otherwise meter turn 2 against a requirement turn 1 signed under different
-- terms — which settles the wrong amount. (Earlier builds froze the bridge's
-- own pricing row in a `pricing` column; the SDK's sidecar contract freezes
-- the complete published offer instead.)
--
-- `claimed_at` is a one-shot concurrency guard. The SDK's `classify()` does not
-- inspect the entry's status, so replaying one signed submission before
-- settlement would classify valid twice and run the backend work twice for a
-- single authorization. Claiming is a conditional UPDATE; the loser is refused.
CREATE TABLE IF NOT EXISTS x402_offerings (
  task_id     TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  entry       JSONB NOT NULL,
  offer       JSONB,
  claimed_at  TIMESTAMPTZ,
  expires_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, task_id)
);

-- Converge a dev DB created from the first cut of this table, which keyed on
-- task_id alone and had neither column. Never deployed, so this is only here
-- so re-applying schema.sql on such a database doesn't fail.
ALTER TABLE x402_offerings ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
-- Converge a deployed DB from the pre-MerchantGate builds. Their `pricing`
-- column is deliberately NOT dropped here: instances of the previous build
-- still write it during a rolling deploy, and a dropped column would fail
-- their offering writes closed. Drop it in a follow-up once the fleet is on
-- offer-based builds. An in-flight offering frozen only as `pricing` reads as
-- "terms no longer available" under the new build — refused, never charged —
-- and the window is bounded by the offering TTL.
ALTER TABLE x402_offerings ADD COLUMN IF NOT EXISTS offer JSONB;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'x402_offerings'::regclass
      AND i.indisprimary
      AND array_length(i.indkey::int2[], 1) = 1
  ) THEN
    ALTER TABLE x402_offerings DROP CONSTRAINT x402_offerings_pkey;
    ALTER TABLE x402_offerings ADD PRIMARY KEY (agent_id, task_id);
  END IF;
END $$;

-- Supports the expiry sweep and per-agent operational queries.
CREATE INDEX IF NOT EXISTS x402_offerings_expires_idx
  ON x402_offerings(expires_at);
CREATE INDEX IF NOT EXISTS x402_offerings_agent_idx
  ON x402_offerings(agent_id);

ALTER TABLE x402_offerings ENABLE ROW LEVEL SECURITY;

-- Server-only, like `callers` and `device_sessions`: the row holds in-flight
-- payment state that no GraphQL consumer should read or write, so it gets the
-- app_postgraphile bypass alone and no app_authenticated policies.
DROP POLICY IF EXISTS x402_offerings_postgraphile ON x402_offerings;
CREATE POLICY x402_offerings_postgraphile ON x402_offerings
  FOR ALL TO app_postgraphile USING (true) WITH CHECK (true);

COMMENT ON TABLE x402_offerings IS E'@omit';

-- ============================================================
-- 7. Grants
-- ============================================================
GRANT USAGE ON SCHEMA public TO app_postgraphile, app_anonymous, app_authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_postgraphile;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_postgraphile;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_authenticated;

-- Restrict the client lifecycle mutations to authenticated callers. Postgres
-- grants EXECUTE to PUBLIC by default, which would let app_anonymous invoke
-- these via GraphQL (they'd fail inside, but we want them off the anonymous
-- surface entirely). Revoke PUBLIC and grant back only to the authenticated
-- role and to app_postgraphile (used for introspection).
REVOKE EXECUTE ON FUNCTION register_client(TEXT, TEXT[], TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION delete_client(TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION rotate_client_token(TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION update_client_allowed_agents(TEXT, TEXT[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION agent_id_available(TEXT) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION register_client(TEXT, TEXT[], TEXT)
  TO app_authenticated, app_postgraphile;
GRANT EXECUTE ON FUNCTION delete_client(TEXT)
  TO app_authenticated, app_postgraphile;
GRANT EXECUTE ON FUNCTION rotate_client_token(TEXT)
  TO app_authenticated, app_postgraphile;
GRANT EXECUTE ON FUNCTION update_client_allowed_agents(TEXT, TEXT[])
  TO app_authenticated, app_postgraphile;
-- Authenticated-only to mitigate enumeration; app_anonymous is deliberately
-- excluded so probing requires a valid vbc_caller_* token.
GRANT EXECUTE ON FUNCTION agent_id_available(TEXT)
  TO app_authenticated, app_postgraphile;

-- Ownership generation also catches direct SQL/GraphQL changes and ABA races.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS owner_revision BIGINT NOT NULL DEFAULT 0;
CREATE OR REPLACE FUNCTION bump_agent_owner_revision() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.owner_principal IS DISTINCT FROM OLD.owner_principal THEN
    NEW.owner_revision := OLD.owner_revision + 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agents_owner_revision ON agents;
CREATE TRIGGER agents_owner_revision BEFORE UPDATE ON agents
  FOR EACH ROW EXECUTE FUNCTION bump_agent_owner_revision();

COMMENT ON COLUMN agents.owner_revision IS E'@omit create,update';

-- The public publication principal is derived from address, registration ID and
-- generation. Seed the existing generation once to preserve already-approved URLs.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS publication_revision BIGINT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS publication_blocked_token_hash TEXT;
UPDATE agents SET publication_revision = owner_revision,
  publication_blocked_token_hash = CASE WHEN owner_revision > 0 THEN token_hash END
WHERE publication_revision IS NULL;
ALTER TABLE agents ALTER COLUMN publication_revision SET DEFAULT 0;
ALTER TABLE agents ALTER COLUMN publication_revision SET NOT NULL;
COMMENT ON COLUMN agents.client_id IS E'@omit create,update';
-- The compatibility backfill also takes the registration ID from clients.id.
COMMENT ON COLUMN clients.id IS E'@omit create,update';
CREATE OR REPLACE FUNCTION preserve_client_registration_id() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'A client registration ID is immutable';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS clients_immutable_id ON clients;
CREATE TRIGGER clients_immutable_id BEFORE UPDATE OF id ON clients
  FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id) EXECUTE FUNCTION preserve_client_registration_id();
COMMENT ON COLUMN agents.publication_revision IS E'@omit';
COMMENT ON COLUMN agents.publication_blocked_token_hash IS E'@omit';

CREATE OR REPLACE FUNCTION maintain_agent_publication_epoch() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.publication_revision := 0;
    NEW.publication_blocked_token_hash := NULL;
    RETURN NEW;
  END IF;
  IF NEW.client_id IS DISTINCT FROM OLD.client_id THEN
    RAISE EXCEPTION 'An agent registration ID is immutable';
  END IF;
  NEW.publication_revision := OLD.publication_revision;
  NEW.publication_blocked_token_hash := OLD.publication_blocked_token_hash;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_principal IS DISTINCT FROM OLD.owner_principal THEN
    NEW.publication_revision := OLD.publication_revision + 1;
  END IF;
  IF NEW.owner_principal IS DISTINCT FROM OLD.owner_principal THEN
    -- The transfer API preserves the daemon token for ordinary bridge service.
    -- Require the successor to rotate it before publishing in their name.
    NEW.publication_blocked_token_hash := OLD.token_hash;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS agents_publication_epoch ON agents;
CREATE TRIGGER agents_publication_epoch BEFORE INSERT OR UPDATE ON agents
  FOR EACH ROW EXECUTE FUNCTION maintain_agent_publication_epoch();

-- A deleted registration ID never becomes available for reuse. Other database
-- roles receive neither schema usage nor table privileges on this inventory.
INSERT INTO bridge_private.issued_registration_ids SELECT client_id FROM agents ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION bridge_private.reserve_registration_id() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO bridge_private.issued_registration_ids (client_id) VALUES (NEW.client_id);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION bridge_private.reserve_registration_id() FROM PUBLIC;
DROP TRIGGER IF EXISTS agents_reserve_registration_id ON agents;
CREATE TRIGGER agents_reserve_registration_id AFTER INSERT ON agents
  FOR EACH ROW EXECUTE FUNCTION bridge_private.reserve_registration_id();


-- Delegation is an explicit policy kind stored alongside legacy exact callers.
-- The sticky restriction cannot be erased by generic or GraphQL policy writes.
CREATE OR REPLACE FUNCTION preserve_federation_restriction() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (array_position(OLD.allowed_callers, 'federation-restricted:v1') IS NOT NULL
      OR EXISTS (SELECT 1 FROM unnest(OLD.allowed_callers || NEW.allowed_callers) c WHERE c LIKE 'federated-delegation:v1:%'))
     AND array_position(NEW.allowed_callers, 'federation-restricted:v1') IS NULL THEN
    NEW.allowed_callers := array_append(NEW.allowed_callers, 'federation-restricted:v1');
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS preserve_federation_restriction_trigger ON agents;
CREATE TRIGGER preserve_federation_restriction_trigger BEFORE UPDATE OF allowed_callers ON agents
FOR EACH ROW EXECUTE FUNCTION preserve_federation_restriction();

-- Only newly created tasks can establish the agent ownership epoch for a proposal.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS operation_owner_revision bigint;
-- The grant used for a direct caller's negotiated proposal rights. Keep
-- this separate from the OAuth authorization that governs ordinary task access.
ALTER TABLE infra.a2a_tasks ADD COLUMN IF NOT EXISTS operation_grant_key text;

-- Operator-reviewed work runs independently of the originating agent execution.
CREATE TABLE IF NOT EXISTS infra.operation_requests (
  id uuid PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  agent_owner text NOT NULL,
  owner_revision bigint NOT NULL,
  task_id text NOT NULL,
  artifact_id text NOT NULL,
  requester text NOT NULL,
  actor text,
  profile text NOT NULL,
  grant_key text NOT NULL,
  operation text NOT NULL,
  version text NOT NULL,
  executor_id text NOT NULL,
  policy_digest text NOT NULL,
  arguments jsonb NOT NULL,
  digest text NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN
    ('pending','approved','denied','cancelled','executing','succeeded','failed','unknown')),
  decision text CHECK (decision IN ('approve','deny')),
  decided_by text,
  decided_principal text,
  decided_actor text,
  result text,
  history jsonb NOT NULL,
  UNIQUE (agent_id, task_id, artifact_id)
);
-- A direct caller acts for itself and has no delegated connector.
ALTER TABLE infra.operation_requests ALTER COLUMN actor DROP NOT NULL;
-- Preserve the original requester's revocation after its A2A task is pruned.
ALTER TABLE infra.operation_requests ADD COLUMN IF NOT EXISTS requester_revoked boolean NOT NULL DEFAULT false;
ALTER TABLE infra.oauth_token_exchange_access_tokens ADD COLUMN IF NOT EXISTS operation_read_revision bigint;
CREATE INDEX IF NOT EXISTS operation_requests_queue ON infra.operation_requests
  (agent_id,operation,expires_at) WHERE state = 'approved';

-- Open caller-runtime agents still verify identity. An open grant stops
-- being effective when an allowlist is installed, even for a listed user.
CREATE OR REPLACE FUNCTION infra.operation_grant_active(grant_key text, allowed_callers text[])
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN grant_key = 'public' THEN cardinality(allowed_callers) = 0
    ELSE COALESCE(grant_key = ANY(allowed_callers), false) END
$$;
REVOKE ALL ON FUNCTION infra.operation_grant_active(text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION infra.operation_grant_active(text,text[]) TO app_postgraphile;

-- Revocation must survive a later grant re-add or ownership transfer back.
-- The private ledger can outlive the retention window of the A2A task.
CREATE OR REPLACE FUNCTION infra.invalidate_operation_approvals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, infra AS $$
BEGIN
  UPDATE infra.a2a_tasks SET operation_grant_key=NULL
  WHERE owner_agent=OLD.id AND operation_grant_key IS NOT NULL AND
    (OLD.owner_principal IS DISTINCT FROM NEW.owner_principal OR
     NOT infra.operation_grant_active(operation_grant_key, NEW.allowed_callers));
  UPDATE infra.operation_requests SET requester_revoked=true
  WHERE agent_id=OLD.id AND NOT requester_revoked AND
    (OLD.owner_principal IS DISTINCT FROM NEW.owner_principal OR NOT infra.operation_grant_active(grant_key, NEW.allowed_callers));
  UPDATE infra.operation_requests SET state='cancelled',
    history=history||jsonb_build_object('event','policy_revoked','at',clock_timestamp())
  WHERE agent_id=OLD.id AND state IN ('pending','approved') AND
    (OLD.owner_principal IS DISTINCT FROM NEW.owner_principal OR
     NOT infra.operation_grant_active(grant_key, NEW.allowed_callers) OR
     (decided_by IS NOT NULL AND NOT infra.operation_grant_active(decided_by, NEW.allowed_callers)));
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION infra.invalidate_operation_approvals() FROM PUBLIC;
DROP TRIGGER IF EXISTS invalidate_operation_approvals ON agents;
CREATE TRIGGER invalidate_operation_approvals AFTER UPDATE OF allowed_callers,owner_principal ON agents
FOR EACH ROW WHEN (OLD.allowed_callers IS DISTINCT FROM NEW.allowed_callers OR
  OLD.owner_principal IS DISTINCT FROM NEW.owner_principal)
EXECUTE FUNCTION infra.invalidate_operation_approvals();
-- The earlier legacy blanket infra grant can run again on an existing DB.
REVOKE ALL ON infra.operation_requests FROM app_anonymous, app_authenticated, PUBLIC;
GRANT SELECT, INSERT, UPDATE ON infra.operation_requests TO app_postgraphile;
REVOKE DELETE ON infra.operation_requests FROM app_postgraphile;

-- One active definition per ownership epoch. Retired credentials remain bound
-- to their original executor for reconciliation; rotated credentials are disabled.
CREATE TABLE IF NOT EXISTS infra.operation_definitions (
  agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  operation text NOT NULL,
  owner_revision bigint NOT NULL,
  executor_id text NOT NULL,
  token_digest text NOT NULL,
  definition jsonb NOT NULL,
  active boolean NOT NULL,
  credential_enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (agent_id, operation, token_digest)
);
CREATE UNIQUE INDEX IF NOT EXISTS operation_definitions_active
  ON infra.operation_definitions(agent_id, operation, owner_revision) WHERE active;
CREATE TABLE IF NOT EXISTS infra.operation_registry_migration (
  singleton boolean PRIMARY KEY CHECK (singleton)
);
REVOKE ALL ON infra.operation_definitions, infra.operation_registry_migration
  FROM app_anonymous, app_authenticated, PUBLIC;
REVOKE DELETE ON infra.operation_definitions FROM app_postgraphile;
REVOKE UPDATE, DELETE ON infra.operation_registry_migration FROM app_postgraphile;
GRANT SELECT, INSERT, UPDATE ON infra.operation_definitions TO app_postgraphile;
GRANT SELECT, INSERT ON infra.operation_registry_migration TO app_postgraphile;

-- Outside the GraphQL schemas. A NULL envelope disables this registration epoch.
CREATE SCHEMA IF NOT EXISTS bridge_private;
CREATE TABLE IF NOT EXISTS bridge_private.publication_keys (
  client_id TEXT NOT NULL REFERENCES agents(client_id) ON DELETE CASCADE,
  publication_revision BIGINT NOT NULL,
  envelope TEXT,
  public_x TEXT,
  public_mac TEXT,
  PRIMARY KEY (client_id, publication_revision)
);

-- Pin this database to its publication wrapping key. Pausing affects discovery
-- and signing together, so a recovered database can be reconciled offline.
CREATE TABLE IF NOT EXISTS bridge_private.publication_control (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  wrapping_tag TEXT NOT NULL,
  paused BOOLEAN NOT NULL DEFAULT FALSE
);

-- Managed attachment metadata. The private bucket holds the bytes.
CREATE TABLE IF NOT EXISTS bridge_private.attachments (
  id UUID PRIMARY KEY,
  agent TEXT NOT NULL,
  caller_scope TEXT NOT NULL,
  registration TEXT NOT NULL,
  task_id TEXT,
  execution_id TEXT,
  size_bytes BIGINT NOT NULL,
  media_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  confirmed BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_quota ON bridge_private.attachments (agent, caller_scope);
CREATE INDEX IF NOT EXISTS attachments_expiry ON bridge_private.attachments (expires_at);
