/**
 * Buglens schema (single-tenant, self-hosted).
 *
 *   events      — Sentry errors received by the webhook
 *   rcas        — one investigation per event: status, suspect commit, answer, transcript
 *   feedback    — 👍/👎 on an RCA
 *   deployments — which commit was live when (POST /api/deploys from CI)
 */

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE events (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sentry_event_id text NOT NULL UNIQUE,
      signature       text NOT NULL,
      project         text,
      title           text NOT NULL,
      level           text,
      environment     text,
      release         text,
      occurred_at     timestamptz NOT NULL,
      payload         jsonb NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX events_created_at_idx ON events (created_at DESC);

    CREATE TABLE rcas (
      id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id          uuid NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
      status            text NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'running', 'done', 'failed')),
      repo              text,
      deployed_sha      text,
      deployed_sha_source text,
      prev_sha          text,
      crash_frame       jsonb,
      suspect_search    jsonb,
      root_cause        text,
      suspect_commit    jsonb,
      fix               text,
      confidence        real,
      evidence          jsonb NOT NULL DEFAULT '[]',
      investigation     jsonb NOT NULL DEFAULT '[]',
      notes             jsonb NOT NULL DEFAULT '[]',
      model             text,
      usage             jsonb,
      error             text,
      -- Set when the answer was reused from an earlier RCA of the same error.
      reused_from       uuid REFERENCES rcas(id) ON DELETE SET NULL,
      cache_key         text,
      created_at        timestamptz NOT NULL DEFAULT now(),
      started_at        timestamptz,
      completed_at      timestamptz
    );
    CREATE INDEX rcas_cache_key_idx ON rcas (cache_key) WHERE status = 'done';

    CREATE TABLE feedback (
      id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rca_id     uuid NOT NULL REFERENCES rcas(id) ON DELETE CASCADE,
      verdict    text NOT NULL CHECK (verdict IN ('up', 'down')),
      note       text,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE deployments (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      repo        text NOT NULL,
      sha         text NOT NULL,
      environment text NOT NULL DEFAULT 'production',
      deployed_at timestamptz NOT NULL DEFAULT now(),
      created_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX deployments_lookup_idx ON deployments (repo, environment, deployed_at DESC);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS feedback;
    DROP TABLE IF EXISTS rcas;
    DROP TABLE IF EXISTS events;
    DROP TABLE IF EXISTS deployments;
  `);
};
