CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS online_observations (
    source text NOT NULL,
    station text NOT NULL,
    metric text NOT NULL,
    observed_at timestamptz NOT NULL,
    raw_value double precision NOT NULL,
    raw_unit text NOT NULL,
    value double precision NOT NULL CHECK (value >= 0),
    received_at timestamptz NOT NULL,
    PRIMARY KEY (source, station, metric, observed_at)
);
CREATE INDEX IF NOT EXISTS online_observations_time ON online_observations (source, observed_at DESC);

CREATE TABLE IF NOT EXISTS online_runs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source text NOT NULL,
    issued_at timestamptz NOT NULL,
    data_cutoff timestamptz NOT NULL,
    model text NOT NULL,
    points jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS online_runs_source_issue ON online_runs (source, issued_at DESC);

