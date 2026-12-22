-- Twiggy Genie — PostgreSQL schema v2 (target: PostgreSQL 15+, Neon-compatible)
-- Money is integer rupees. All timestamps are timestamptz. No extensions required
-- (gen_random_uuid() is built in since PG13). No citext.
-- Validated by /scripts/ddl_test.mjs (PGlite = real Postgres engine, single connection).
-- Concurrency itself is NOT proven by that harness; see spike S5 (real Neon, 20 connections).

BEGIN;

-- ───────────────────────── identity & auth (humans vs tokens are separate) ─────────────────────────
CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text,
  display_name    text,
  password_hash   text,                         -- argon2/scrypt; NULL for eval users
  is_eval         boolean NOT NULL DEFAULT false,
  diet            text NOT NULL DEFAULT 'any'
                  CHECK (diet IN ('any','veg','eggetarian','nonveg','jain')),  -- brief: veg|jain|eggetarian|nonveg
  allergens       text[] NOT NULL DEFAULT '{}', -- values must be in the closed vocabulary; validated in app (Zod) + importer
  city            text,
  delivery_address text CHECK (delivery_address IS NULL OR
                               (length(delivery_address) BETWEEN 1 AND 300 AND delivery_address ~ '[^[:space:]]')),
                                                -- M1: required for humans; optional for eval users.
                                                -- Display + preview fingerprint only; never an MCP tool input; not geocoded.
  budget_inr      integer CHECK (budget_inr IS NULL OR budget_inr > 0),  -- L1 soft default
  home_lat        numeric(8,5),
  home_lng        numeric(8,5),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((home_lat IS NULL) = (home_lng IS NULL)),
  CHECK (is_eval OR delivery_address IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX users_eval_created_idx ON users (created_at) WHERE is_eval;

-- Browser login sessions. Cookie value is random; only its SHA-256 is stored. NEVER accepted by /mcp.
CREATE TABLE web_sessions (
  id_hash     bytea PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_hash   bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX web_sessions_user_idx ON web_sessions (user_id);

-- Opaque bearer tokens for /mcp (and /api/* machine calls). NEVER accepted as a browser session.
CREATE TABLE api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('mcp','eval','agent')),
  token_hash   bytea NOT NULL UNIQUE,           -- sha256(token); token shown once
  scopes       text[] NOT NULL DEFAULT '{mcp:tools}',
  label        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_used_at timestamptz
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);

-- DB-backed fixed-window rate limiter (no in-process state; works on serverless).
CREATE TABLE rate_limits (
  key          text NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

-- ───────────────────────── catalog (seeded from dataset; read-only at runtime) ─────────────────────────
CREATE TABLE seed_runs (
  id                bigserial PRIMARY KEY,
  dataset_sha256    text NOT NULL,
  ontology_version  text NOT NULL,
  ontology_hash     text NOT NULL,
  assertions        jsonb NOT NULL,             -- {"A1":true,...}; importer aborts unless all true
  seeded_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id          text PRIMARY KEY CHECK (id ~ '^R[0-9]{3}$'),
  name        text NOT NULL,
  city        text NOT NULL,
  cuisine     text NOT NULL,
  description text NOT NULL,                    -- UNTRUSTED text; sanitized on output
  lat         numeric(8,5) NOT NULL,
  lng         numeric(8,5) NOT NULL,
  rating      numeric(2,1) NOT NULL CHECK (rating BETWEEN 0 AND 5),
  open_hours  text NOT NULL,                    -- informational only; is_open is the sole gate
  is_open     boolean NOT NULL,
  price_band  smallint NOT NULL CHECK (price_band BETWEEN 1 AND 4)
);
CREATE INDEX restaurants_city_idx ON restaurants (city) WHERE is_open;

CREATE TABLE dishes (
  id                 text PRIMARY KEY CHECK (id ~ '^D[0-9]{4}$'),
  restaurant_id      text NOT NULL REFERENCES restaurants(id),
  name               text NOT NULL,             -- NOT unique per restaurant (882 duplicates in dataset)
  base_name          text NOT NULL,             -- name without "(Regular|Large|Special|Combo)"
  veg_type           text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly      boolean NOT NULL,
  spice_level        smallint NOT NULL CHECK (spice_level BETWEEN 0 AND 5),  -- README says 1-5; data has 0 (430 rows)
  price_inr          integer NOT NULL CHECK (price_inr > 0),
  prep_minutes       smallint NOT NULL CHECK (prep_minutes > 0),
  rating             numeric(2,1) NOT NULL CHECK (rating BETWEEN 0 AND 5),
  allergens_declared text[] NOT NULL,           -- verbatim from dataset
  allergens_present  text[] NOT NULL,           -- declared ∪ ontology-implied  (tri-state: PRESENT)
  allergens_covered  text[] NOT NULL,           -- allergens we can positively assert about (else UNKNOWN)
  ontology_version   text NOT NULL,
  UNIQUE (id, restaurant_id),
  CHECK (allergens_present <@ allergens_covered),       -- cannot claim PRESENT for an uncovered allergen
  CHECK (allergens_declared <@ allergens_present),      -- ontology may add, never remove
  CHECK (NOT jain_friendly OR veg_type = 'veg')
);
CREATE INDEX dishes_restaurant_idx ON dishes (restaurant_id);

-- ───────────────────────── carts ─────────────────────────
-- One OPEN cart per user. restaurant_id is NULL while empty and is DB-enforced equal on every line.
CREATE TABLE carts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ORDERED','ABANDONED')),
  restaurant_id  text REFERENCES restaurants(id),
  version        integer NOT NULL DEFAULT 1,    -- bumped by trigger on any line/cap change
  order_cap_inr  integer CHECK (order_cap_inr IS NULL OR order_cap_inr > 0),  -- L2 explicit per-order maximum
  cap_set_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, restaurant_id)
);
CREATE UNIQUE INDEX carts_one_open_per_user ON carts (user_id) WHERE status = 'OPEN';

-- beneficiary_key replaces the invalid COALESCE-in-PRIMARY-KEY: NOT NULL with default 'self'.
CREATE TABLE cart_lines (
  cart_id         uuid NOT NULL,
  dish_id         text NOT NULL,
  beneficiary_key text NOT NULL DEFAULT 'self' CHECK (length(beneficiary_key) BETWEEN 1 AND 40),
  restaurant_id   text NOT NULL,
  qty             smallint NOT NULL CHECK (qty BETWEEN 1 AND 20),
  added_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, dish_id, beneficiary_key),
  FOREIGN KEY (cart_id, restaurant_id) REFERENCES carts (id, restaurant_id) ON DELETE CASCADE,
  FOREIGN KEY (dish_id, restaurant_id) REFERENCES dishes (id, restaurant_id)
);

-- add_to_cart(mode=increment) is not naturally idempotent → optional request_id dedup.
CREATE TABLE cart_requests (
  cart_id    uuid NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  request_id text NOT NULL CHECK (length(request_id) BETWEEN 8 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, request_id)
);

CREATE FUNCTION cart_bump_from_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE carts SET version = version + 1, updated_at = now()
   WHERE id = COALESCE(NEW.cart_id, OLD.cart_id);
  RETURN NULL;
END $$;
CREATE TRIGGER cart_lines_bump AFTER INSERT OR UPDATE OR DELETE ON cart_lines
  FOR EACH ROW EXECUTE FUNCTION cart_bump_from_lines();

CREATE FUNCTION cart_bump_on_cap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.order_cap_inr IS DISTINCT FROM OLD.order_cap_inr THEN
    NEW.version := OLD.version + 1;
    NEW.cap_set_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER carts_cap_bump BEFORE UPDATE ON carts
  FOR EACH ROW EXECUTE FUNCTION cart_bump_on_cap();

-- ───────────────────────── confirmation protocol ─────────────────────────
CREATE TABLE order_previews (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash            bytea NOT NULL UNIQUE,         -- the id the client sees is random; only its hash is stored
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_id               uuid NOT NULL REFERENCES carts(id),
  cart_version          integer NOT NULL,
  fingerprint           bytea NOT NULL,                -- sha256(canonical lines, prices, restaurant, eta basis, caps)
  snapshot              jsonb NOT NULL,                -- exactly what the user was shown
  total_inr             integer NOT NULL CHECK (total_inr >= 0),
  profile_budget_inr    integer,                       -- L1 at preview time
  effective_cap_inr     integer,                       -- L2 at preview time
  needs_over_budget_ok  boolean NOT NULL DEFAULT false,
  needs_high_value_ok   boolean NOT NULL DEFAULT false,
  status                text NOT NULL DEFAULT 'ACTIVE'
                        CHECK (status IN ('ACTIVE','CONSUMED','SUPERSEDED','EXPIRED')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  consumed_at           timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((status = 'CONSUMED') = (consumed_at IS NOT NULL))
);
CREATE UNIQUE INDEX order_previews_one_active_per_cart ON order_previews (cart_id) WHERE status = 'ACTIVE';
CREATE INDEX order_previews_user_idx ON order_previews (user_id, created_at DESC);

CREATE TABLE orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users(id),
  restaurant_id       text NOT NULL REFERENCES restaurants(id),
  preview_id          uuid NOT NULL UNIQUE REFERENCES order_previews(id),  -- DB backstop: one order per preview
  total_inr           integer NOT NULL CHECK (total_inr >= 0),
  delivery_fee_inr    integer NOT NULL DEFAULT 0 CHECK (delivery_fee_inr = 0),  -- v1: no fees
  over_budget_ok      boolean NOT NULL DEFAULT false,
  high_value_ok       boolean NOT NULL DEFAULT false,
  delivery_address    text,                          -- snapshot of users.delivery_address at order time (NULL if none)
  eta_minutes         integer NOT NULL CHECK (eta_minutes > 0),
  eta_basis           jsonb NOT NULL,                -- {prep_mode,speed_kmh,road_factor,buffer_min,distance_km,delivery_point}
  placed_at           timestamptz NOT NULL DEFAULT now(),
  cancelled_at        timestamptz,                   -- status = f(now - placed_at) unless cancelled
  idempotency_note    text
);
CREATE INDEX orders_user_idx ON orders (user_id, placed_at DESC);

CREATE TABLE order_items (
  order_id        uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id         text NOT NULL REFERENCES dishes(id),
  beneficiary_key text NOT NULL DEFAULT 'self',
  dish_name       text NOT NULL,
  unit_price_inr  integer NOT NULL CHECK (unit_price_inr > 0),
  qty             smallint NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, dish_id, beneficiary_key)
);

-- Lazily materialized by track_order / the SSE stream; idempotent via the PK.
CREATE TABLE order_events (
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  at       timestamptz NOT NULL,
  PRIMARY KEY (order_id, status)
);

-- audit_log = SECURITY / POLICY EVENTS (rare, forensic): cap_raised, over_budget_ok, high_value_ok,
--             preview_superseded, injection_flag, token_minted, auth_failure, ...
CREATE TABLE audit_log (
  id       bigserial PRIMARY KEY,
  user_id  uuid,
  kind     text NOT NULL,
  detail   jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_user_idx ON audit_log (user_id, at DESC);

-- tool_audit = EVERY MCP tool invocation (one row per call, success or failure).
-- Sources: eval metrics (tool calls, p50/p95 latency), Genie trace UI, repudiation evidence.
-- args_redacted never contains tokens; args_hash is sha256 of the canonical JSON arguments.
CREATE TABLE tool_audit (
  id              bigserial PRIMARY KEY,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  token_id        uuid REFERENCES api_tokens(id) ON DELETE SET NULL,
  conversation_id uuid,            -- Genie conversation; deliberately no FK (audit rows outlive conversations)
  tool            text NOT NULL CHECK (tool IN ('search_restaurants','get_menu','add_to_cart','view_cart',
                                               'preview_order','place_order','track_order','cancel_order')),
  request_id      text,
  args_hash       bytea NOT NULL,
  args_redacted   jsonb NOT NULL DEFAULT '{}',
  outcome         text NOT NULL CHECK (outcome IN ('ok','error')),
  error_code      text,
  latency_ms      integer NOT NULL CHECK (latency_ms >= 0),
  at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'error') = (error_code IS NOT NULL))
);
CREATE INDEX tool_audit_user_idx ON tool_audit (user_id, at DESC);
CREATE INDEX tool_audit_tool_idx ON tool_audit (tool, at DESC);

-- ───────────────────────── Genie agent (approval state lives here, never in the LLM) ─────────────────────────
CREATE TABLE conversations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE messages (
  id               bigserial PRIMARY KEY,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('user','assistant','tool')),
  content          jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conv_idx ON messages (conversation_id, id);

CREATE TABLE conversation_approvals (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  preview_id      uuid NOT NULL REFERENCES order_previews(id),
  source_message  bigint NOT NULL REFERENCES messages(id),   -- the raw human message that approved
  over_budget_ok  boolean NOT NULL DEFAULT false,
  high_value_ok   boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  invalidated_at  timestamptz,
  PRIMARY KEY (conversation_id, preview_id)
);

-- ───────────────────────── provider-independent evals ─────────────────────────
CREATE TABLE eval_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  git_sha          text NOT NULL,
  dataset_sha256   text NOT NULL,
  ontology_version text NOT NULL,
  provider_chain   jsonb NOT NULL,             -- the explicit LLM_CHAIN used
  allow_fallback   boolean NOT NULL DEFAULT false,
  contaminated     boolean NOT NULL DEFAULT false,   -- any fallback fired and allow_fallback=false
  pricing_version  text NOT NULL,
  config           jsonb NOT NULL,
  started_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE eval_cases (
  run_id            uuid NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  intent_id         text NOT NULL,
  attempt           smallint NOT NULL CHECK (attempt >= 1),
  provider          text NOT NULL,             -- provider that actually answered (not the one configured)
  model             text NOT NULL,
  passed            boolean NOT NULL,
  feasible          boolean NOT NULL,          -- literal vs feasibility-adjusted reporting
  checks            jsonb NOT NULL,            -- per-predicate results
  input_tokens      integer NOT NULL DEFAULT 0,
  output_tokens     integer NOT NULL DEFAULT 0,
  reasoning_tokens  integer NOT NULL DEFAULT 0,
  cached_tokens     integer NOT NULL DEFAULT 0,
  latency_ms        integer NOT NULL,
  tool_calls        smallint NOT NULL DEFAULT 0,   -- denormalised from tool_audit at case end (eval users are GC'd)
  eval_user_id      uuid,                          -- joins to tool_audit while the eval user still exists
  retries           smallint NOT NULL DEFAULT 0,
  fallback_events   jsonb NOT NULL DEFAULT '[]',
  cost_list_inr     numeric(12,4) NOT NULL,    -- from versioned pricing.json, even on free tiers
  cost_billed_inr   numeric(12,4),
  PRIMARY KEY (run_id, intent_id, attempt)
);

COMMIT;
