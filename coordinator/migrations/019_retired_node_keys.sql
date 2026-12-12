-- Node keys that stopped being the current key of a node, with the machine that held them.
-- Registration refuses such a key from another machine. retired_at is in unix seconds.
CREATE TABLE IF NOT EXISTS coord_retired_node_keys (
    node_key    BYTEA PRIMARY KEY,
    machine_key BYTEA NOT NULL,
    retired_at  BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coord_retired_node_keys_retired_at ON coord_retired_node_keys (retired_at);

-- Triggers record the key on every path that deletes a node or changes its key.
CREATE OR REPLACE FUNCTION coord_retire_node_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO coord_retired_node_keys (node_key, machine_key, retired_at)
    VALUES (OLD.node_key, OLD.machine_key, EXTRACT(EPOCH FROM now())::BIGINT)
    ON CONFLICT (node_key) DO UPDATE
        SET machine_key = EXCLUDED.machine_key, retired_at = EXCLUDED.retired_at;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS coord_nodes_retire_key_on_delete ON coord_nodes;
CREATE TRIGGER coord_nodes_retire_key_on_delete
    AFTER DELETE ON coord_nodes
    FOR EACH ROW EXECUTE FUNCTION coord_retire_node_key();

DROP TRIGGER IF EXISTS coord_nodes_retire_key_on_rotate ON coord_nodes;
CREATE TRIGGER coord_nodes_retire_key_on_rotate
    AFTER UPDATE OF node_key ON coord_nodes
    FOR EACH ROW WHEN (OLD.node_key IS DISTINCT FROM NEW.node_key)
    EXECUTE FUNCTION coord_retire_node_key();
