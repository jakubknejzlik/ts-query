export const SQLITE_LEDGER =
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)";

const own = "m.name <> '_migrations' AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

// The text of CREATE TABLE is left out: it depends on the order in which columns were added.
export const SQLITE_SCHEMA = `
  SELECT m.name AS "table", 'column' AS kind,
      c.name || ' ' || c.type || ' notnull=' || c."notnull" || ' pk=' || c.pk || ' default=' || ifnull(c.dflt_value, '-') AS item
    FROM sqlite_master m JOIN pragma_table_xinfo(m.name) c WHERE m.type = 'table' AND ${own}
  UNION ALL
  SELECT m.name, 'foreign key',
      f."from" || ' -> ' || f."table" || '.' || ifnull(f."to", '-') || ' ' || f.on_update || ' ' || f.on_delete
    FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND ${own}
  UNION ALL
  SELECT m.name, 'unique', (SELECT group_concat(name) FROM pragma_index_info(i.name))
    FROM sqlite_master m JOIN pragma_index_list(m.name) i WHERE m.type = 'table' AND i.origin = 'u' AND ${own}
  UNION ALL
  SELECT m.tbl_name, m.type, m.sql FROM sqlite_master m WHERE m.type IN ('index', 'view', 'trigger') AND m.sql IS NOT NULL
  ORDER BY 1, 2, 3`;
