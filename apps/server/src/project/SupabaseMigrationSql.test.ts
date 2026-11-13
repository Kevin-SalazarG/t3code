import { expect, it } from "@effect/vitest";
import { migrationSql } from "./SupabaseMigrationSql.ts";

const literal = (value: string) => `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
const functionSql = `
CREATE FUNCTION public.migration_fixture() RETURNS text LANGUAGE plpgsql AS $body$
BEGIN
  RETURN 'COMMIT; -- BEGIN;';
END;
$body$;
`;

it.each([
  ["plain SQL", "SELECT 1;", "SELECT 1;"],
  ["a transaction", "BEGIN;\nSELECT 1;\nCOMMIT;", "\nSELECT 1;\n"],
  ["a function body", `begin;${functionSql}commit;`, functionSql],
  [
    "comments and transaction aliases",
    "/* before */ START /* nested /* comment */ */ TRANSACTION;\nSELECT 1;\nEND WORK; -- after",
    "\nSELECT 1;\n",
  ],
  [
    "quoted identifiers and escaped literals",
    String.raw`BEGIN WORK; SELECT E'escaped\'; COMMIT;', 'BEGIN;''COMMIT;' AS "COMMIT;"; COMMIT TRANSACTION;`,
    String.raw` SELECT E'escaped\'; COMMIT;', 'BEGIN;''COMMIT;' AS "COMMIT;"; `,
  ],
  [
    "Unicode dollar quotes",
    "BEGIN; SELECT $café$COMMIT; BEGIN;$café$; COMMIT;",
    " SELECT $café$COMMIT; BEGIN;$café$; ",
  ],
  ["a plain function", functionSql, functionSql],
  ["an unfinished transaction", "BEGIN; SELECT 1; -- COMMIT;", "BEGIN; SELECT 1; -- COMMIT;"],
  [
    "transaction options that cannot be discarded",
    "BEGIN ISOLATION LEVEL SERIALIZABLE; SELECT 1; COMMIT;",
    "BEGIN ISOLATION LEVEL SERIALIZABLE; SELECT 1; COMMIT;",
  ],
  ["an unterminated dollar quote", "BEGIN; SELECT $body$ COMMIT;", "BEGIN; SELECT $body$ COMMIT;"],
])("preserves the file and history while preparing %s", (_name, original, executable) => {
  const result = migrationSql({ version: "20261113000000", name: "fixture", sql: original });
  expect(result).toContain(`EXECUTE ${literal(executable)};`);
  expect(result).toContain(`ARRAY[${literal(original)}]`);
});
