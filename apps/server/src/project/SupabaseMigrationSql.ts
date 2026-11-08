const literal = (value: string) => `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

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
  EXECUTE ${sql};
  INSERT INTO supabase_migrations.schema_migrations (version, name, statements)
    VALUES (${version}, ${name}, ARRAY[${sql}]);
END;
${tag};`;
}
