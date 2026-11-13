const literal = (value: string) => `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

function transactionBody(sql: string) {
  const tokens =
    /--[^\r\n]*|\/\*|["']|\$(?:[a-z_\u0080-\uffff][a-z_0-9\u0080-\uffff]*)?\$|[a-z_\u0080-\uffff][a-z_0-9$\u0080-\uffff]*|[^\s]/gi;
  const statements: Array<{ start: number; end: number; command: string }> = [];
  let words: string[] = [];
  let start = 0;
  const finish = (end: number) => {
    if (words.length > 0) statements.push({ start, end, command: words.join(" ").toUpperCase() });
    words = [];
  };
  for (let token = tokens.exec(sql); token !== null; token = tokens.exec(sql)) {
    const value = token[0];
    if (value.startsWith("--")) continue;
    if (value === "/*") {
      let depth = 1;
      let end = tokens.lastIndex;
      while (depth > 0 && end < sql.length) {
        const pair = sql.slice(end, end + 2);
        if (pair === "/*" || pair === "*/") {
          depth += pair === "/*" ? 1 : -1;
          end += 2;
        } else end++;
      }
      if (depth !== 0) return sql;
      tokens.lastIndex = end;
      continue;
    }
    if (value === ";") {
      finish(tokens.lastIndex);
      continue;
    }
    if (words.length === 0) start = token.index;
    if (value === "'" || value === '"') {
      const escaped =
        value === "'" &&
        /(?:^|[^\w$])e$/i.test(sql.slice(Math.max(0, token.index - 2), token.index));
      let end = tokens.lastIndex;
      let closed = false;
      while (end < sql.length) {
        if (escaped && sql[end] === "\\") end += 2;
        else if (sql[end++] === value) {
          if (sql[end] === value) end++;
          else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) return sql;
      tokens.lastIndex = end;
      words.push("?");
    } else if (value.startsWith("$") && value.endsWith("$") && value.length > 1) {
      const end = sql.indexOf(value, tokens.lastIndex);
      if (end === -1) return sql;
      tokens.lastIndex = end + value.length;
      words.push("?");
    } else words.push(value);
  }
  finish(sql.length);
  const first = statements[0];
  const last = statements.at(-1);
  // Only default outer transaction boundaries are redundant inside our atomic migration block.
  return statements.length >= 2 &&
    first !== undefined &&
    last !== undefined &&
    /^(?:BEGIN(?: WORK| TRANSACTION)?|START TRANSACTION)$/.test(first.command) &&
    /^(?:COMMIT|END)(?: WORK| TRANSACTION)?$/.test(last.command)
    ? sql.slice(first.end, last.start)
    : sql;
}

// A single atomic block preserves the caller's file version; the migrations API generates its own.
export function migrationSql(input: {
  readonly version: string;
  readonly name: string;
  readonly sql: string;
}) {
  let suffix = "";
  while (`${input.version}${input.sql}${input.name}`.includes(`$t3_migration${suffix}$`))
    suffix += "_";
  const tag = `$t3_migration${suffix}$`;
  const version = literal(input.version);
  const name = literal(input.name);
  const sql = literal(input.sql);
  const body = literal(transactionBody(input.sql));
  return `DO ${tag}
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(837354, 1);
  CREATE SCHEMA IF NOT EXISTS supabase_migrations;
  CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY);
  ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS statements text[];
  ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS name text;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = ${version}) THEN
    IF NOT EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations
      WHERE version = ${version} AND name IS NOT DISTINCT FROM ${name}
        AND statements IS NOT DISTINCT FROM ARRAY[${sql}]) THEN
      RAISE EXCEPTION 'T3_MIGRATION_CONFLICT';
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version > ${version}) THEN
    RAISE EXCEPTION 'T3_MIGRATION_ORDER';
  END IF;
  EXECUTE ${body};
  INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
    VALUES (${version}, ${name}, ARRAY[${sql}]);
END;
${tag};`;
}
