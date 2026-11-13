import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const ConnectionId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(80),
  Schema.isPattern(/^[a-zA-Z0-9_-]+$/),
);
const ProjectRef = TrimmedNonEmptyString.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-zA-Z0-9_-]+$/),
);
const Sql = TrimmedNonEmptyString.check(Schema.isMaxLength(500_000));
const TargetInput = { connectionId: ConnectionId, projectRef: ProjectRef };
const QueryFields = {
  query: Sql,
  parameters: Schema.optionalKey(Schema.Array(Schema.Json).check(Schema.isMaxLength(100))),
  maxRows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
};

const ReadActions = Schema.Union([
  Schema.Struct({ action: Schema.Literal("query"), ...TargetInput, ...QueryFields }),
  Schema.Struct({
    action: Schema.Literal("schema"),
    ...TargetInput,
    schemas: Schema.optionalKey(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(63))).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(20),
      ),
    ),
  }),
  Schema.Struct({ action: Schema.Literal("migrations"), ...TargetInput }),
]);
// MCP requires an object root; decoding still enforces each action's required fields.
export const SupabaseReadInput = Schema.Struct({
  ...ReadActions.members[0].fields,
  action: Schema.Literals(["query", "schema", "migrations"]),
  query: Schema.optionalKey(Sql),
  schemas: ReadActions.members[1].fields.schemas,
}).pipe(Schema.decodeTo(ReadActions));
export type SupabaseReadInput = typeof SupabaseReadInput.Type;

const WriteActions = Schema.Union([
  Schema.Struct({ action: Schema.Literal("execute"), ...TargetInput, ...QueryFields }),
  Schema.Struct({
    action: Schema.Literal("create_migration"),
    ...TargetInput,
    name: TrimmedNonEmptyString.check(
      Schema.isMaxLength(80),
      Schema.isPattern(/^[a-z][a-z0-9_]*$/),
    ),
    query: Sql,
  }),
  Schema.Struct({
    action: Schema.Literal("apply_migration"),
    ...TargetInput,
    file: TrimmedNonEmptyString.check(Schema.isMaxLength(180)),
    checksum: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  }),
]);
export const SupabaseWriteInput = Schema.Struct({
  ...WriteActions.members[0].fields,
  action: Schema.Literals(["execute", "create_migration", "apply_migration"]),
  query: Schema.optionalKey(Sql),
  name: Schema.optionalKey(WriteActions.members[1].fields.name),
  file: Schema.optionalKey(WriteActions.members[2].fields.file),
  checksum: Schema.optionalKey(WriteActions.members[2].fields.checksum),
}).pipe(Schema.decodeTo(WriteActions));
export type SupabaseWriteInput = typeof SupabaseWriteInput.Type;

export const SupabaseDatabaseTarget = Schema.Struct({
  connectionId: ConnectionId,
  projectRef: ProjectRef,
  projectName: Schema.String,
  branchId: Schema.String,
  branchName: Schema.String,
  isDefault: Schema.Boolean,
});
export type SupabaseDatabaseTarget = typeof SupabaseDatabaseTarget.Type;

export const SupabaseQueryResult = Schema.Struct({
  target: SupabaseDatabaseTarget,
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  truncated: Schema.Boolean,
});
export type SupabaseQueryResult = typeof SupabaseQueryResult.Type;

export const SupabaseMigrationFile = Schema.Struct({
  file: Schema.String,
  version: Schema.String,
  name: Schema.String,
  checksum: Schema.String,
});
export type SupabaseMigrationFile = typeof SupabaseMigrationFile.Type;
export const SupabaseMigrationHistory = Schema.Struct({
  target: SupabaseDatabaseTarget,
  local: Schema.Array(
    Schema.Struct({
      ...SupabaseMigrationFile.fields,
      status: Schema.Literals(["pending", "applied"]),
    }),
  ),
  remote: Schema.Array(
    Schema.Struct({ version: Schema.String, name: Schema.NullOr(Schema.String) }),
  ),
});
export type SupabaseMigrationHistory = typeof SupabaseMigrationHistory.Type;

export const SupabaseMigrationResult = Schema.Struct({
  target: SupabaseDatabaseTarget,
  ...SupabaseMigrationFile.fields,
  applied: Schema.Boolean,
  alreadyApplied: Schema.Boolean,
});
export type SupabaseMigrationResult = typeof SupabaseMigrationResult.Type;

export const SupabaseReadResult = Schema.Union([SupabaseQueryResult, SupabaseMigrationHistory]);
export type SupabaseReadResult = typeof SupabaseReadResult.Type;
export const SupabaseWriteResult = Schema.Union([SupabaseQueryResult, SupabaseMigrationResult]);
export type SupabaseWriteResult = typeof SupabaseWriteResult.Type;

export class SupabaseDatabaseError extends Schema.TaggedError<SupabaseDatabaseError>()(
  "SupabaseDatabaseError",
  {
    code: Schema.Literals([
      "project_not_found",
      "connection_not_found",
      "branch_required",
      "target_changed",
      "credentials",
      "permissions",
      "forbidden",
      "invalid_response",
      "unavailable",
      "rate_limited",
      "query_failed",
      "result_too_large",
      "invalid_migration",
      "migration_conflict",
      "migration_order",
      "unsupported_migration",
      "outcome_unknown",
      "persistence",
    ]),
    sqlState: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9A-Z]{5}$/))),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "project_not_found":
        return "The calling thread's project is no longer available.";
      case "connection_not_found":
        return "This Supabase connection is no longer linked to the project.";
      case "branch_required":
        return "Select a Supabase project and branch in this project's Integrations settings first.";
      case "target_changed":
        return "The selected Supabase project or branch changed or is unavailable. Read project_integrations and confirm the destination again.";
      case "credentials":
        return "Sign in to this Supabase connection again in project Integrations settings.";
      case "permissions":
        return "This connection lacks database access. Use Database access → Reconnect in project Integrations settings and authorize the required Supabase permissions.";
      case "forbidden":
        return "Database changes require an active full-access thread in default interaction mode.";
      case "invalid_response":
        return "Supabase returned an unsupported database response.";
      case "unavailable":
        return "Supabase could not be reached.";
      case "rate_limited":
        return "Supabase reached its request limit. Try again later.";
      case "query_failed":
        return `Supabase could not execute the SQL${this.sqlState ? ` (SQLSTATE ${this.sqlState})` : ""}. Check the schema, permissions and SQL.`;
      case "result_too_large":
        return "The database response is too large. Narrow the query with columns, filters or LIMIT.";
      case "invalid_migration":
        return "Use a regular SQL file under supabase/migrations named <14-digit version>_<snake_case name>.sql within this thread's checkout.";
      case "migration_conflict":
        return "The migration file changed or its version already has different recorded statements. Inspect local and remote history; existing records were not overwritten.";
      case "migration_order":
        return "Apply the earliest pending local migration first. A version older than the latest remote migration requires manual reconciliation.";
      case "unsupported_migration":
        return "T3 supports transactional migrations, including a plain outer BEGIN/COMMIT. This file requires unsupported transaction control or a command that cannot run atomically. Keep the original file and report this limitation; changing credentials will not resolve it.";
      case "outcome_unknown":
        return "The remote operation may have completed. Inspect migration history or query the resulting state before retrying; do not create a new migration to repeat it.";
      case "persistence":
        return "The migration files or project configuration could not be read or saved.";
    }
  }
}
