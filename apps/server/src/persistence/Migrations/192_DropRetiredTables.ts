import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Removes the tables migration 80 used to create.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'garrs_*'
  `;
  for (const { name } of tables) yield* sql`DROP TABLE ${sql(name)}`;
});
