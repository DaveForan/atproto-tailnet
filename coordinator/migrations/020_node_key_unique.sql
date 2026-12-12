-- A node key belongs to one machine: the store refuses a second row with the same key.

-- The oldest row of each key stays. The delete trigger records the removed rows as retired keys.
DELETE FROM coord_nodes newer USING coord_nodes older
WHERE newer.node_key = older.node_key AND newer.id > older.id;

-- A retired row for a key that a node holds would refuse that node its own key.
DELETE FROM coord_retired_node_keys WHERE node_key IN (SELECT node_key FROM coord_nodes);

DROP INDEX IF EXISTS idx_coord_nodes_node_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_coord_nodes_node_key_unique ON coord_nodes (node_key);
