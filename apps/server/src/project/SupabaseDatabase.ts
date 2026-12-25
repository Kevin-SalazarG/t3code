import {
  SupabaseDatabaseError,
  type SupabaseDatabaseTarget,
  type SupabaseReadInput,
  type SupabaseReadResult,
  type SupabaseWriteInput,
  type SupabaseWriteResult,
} from "@t3tools/contracts/supabaseDatabase";
import { type ProjectIntegrationsError } from "@t3tools/contracts/projectIntegrations";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Integrations from "./ProjectIntegrations.ts";
import * as Auth from "./ProjectIntegrationAuth.ts";
import * as Files from "./SupabaseMigrationFiles.ts";
import { migrationSql } from "./SupabaseMigrationSql.ts";

const Rows = Schema.Array(Schema.Record(Schema.String, Schema.Json));
const RemoteHistory = Schema.Array(
  Schema.Struct({
    version: Schema.String.check(Schema.isPattern(/^\d+$/)),
    name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const RemoteMigration = Schema.Struct({
  version: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  statements: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});
const RemoteError = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
});
const decodeRemoteError = Schema.decodeUnknownOption(RemoteError);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const schemaQuery = `SELECT n.nspname AS schema, c.relname AS table, c.relkind AS kind,
  c.relrowsecurity AS rls_enabled,
  COALESCE(jsonb_agg(jsonb_build_object('name', a.attname,
    'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
    'nullable', NOT a.attnotnull)) FILTER (WHERE a.attnum > 0), '[]'::jsonb) AS columns
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
GROUP BY n.nspname, c.relname, c.relkind, c.relrowsecurity
ORDER BY n.nspname, c.relname LIMIT 501`;

const integrationFailure = (error: ProjectIntegrationsError) =>
  new SupabaseDatabaseError({
    code:
      error.code === "credentials" || error.code === "auth_expired"
        ? "credentials"
        : error.code === "forbidden"
          ? "permissions"
          : error.code === "project_not_found" ||
              error.code === "connection_not_found" ||
              error.code === "rate_limited"
            ? error.code
            : error.code === "not_found" || error.code === "invalid_selection"
              ? "target_changed"
              : "unavailable",
  });
const metadata = ({ sql: _sql, ...file }: Awaited<Effect.Success<ReturnType<typeof Files.read>>>) =>
  file;
const boundedRows = (rows: typeof Rows.Type, maxRows: number) => {
  const result: Array<(typeof Rows.Type)[number]> = [];
  let bytes = 0;
  for (const row of rows) {
    bytes += new TextEncoder().encode(JSON.stringify(row)).length;
    if (result.length >= maxRows || bytes > 100_000) break;
    result.push(row);
  }
  return result.length === 0 && rows.length > 0
    ? null
    : { rows: result, truncated: result.length < rows.length };
};

export class SupabaseDatabase extends Context.Service<
  SupabaseDatabase,
  {
    readonly read: (
      threadId: ThreadId,
      input: SupabaseReadInput,
    ) => Effect.Effect<SupabaseReadResult, SupabaseDatabaseError>;
    readonly write: (
      threadId: ThreadId,
      input: SupabaseWriteInput,
    ) => Effect.Effect<SupabaseWriteResult, SupabaseDatabaseError>;
  }
>()("t3/project/SupabaseDatabase") {}

const make = Effect.gen(function* () {
  const integrations = yield* Integrations.ProjectIntegrations;
  const auth = yield* Auth.ProjectIntegrationAuth;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* Threads.ThreadManagementService;
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const files = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, yield* Path.Path),
    Context.add(Digest.Digest, yield* Digest.Digest),
  );
  const locks = yield* KeyedLock.make<string>();
  const fileLocks = yield* KeyedLock.make<string>();

  const caller = Effect.fn("SupabaseDatabase.caller")(function* (
    threadId: ThreadId,
    write: boolean,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => new SupabaseDatabaseError({ code: "project_not_found" })));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* new SupabaseDatabaseError({ code: "project_not_found" });
    if (
      write &&
      (thread.runtimeMode !== "full-access" ||
        thread.interactionMode !== "default" ||
        (thread.activeRunId === null &&
          !(thread.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false)))
    )
      return yield* new SupabaseDatabaseError({ code: "forbidden" });
    const project = yield* projects
      .get(thread.projectId)
      .pipe(Effect.mapError(() => new SupabaseDatabaseError({ code: "persistence" })));
    if (
      Option.isNone(project) ||
      project.value.deletedAt != null ||
      project.value.archivedAt != null
    )
      return yield* new SupabaseDatabaseError({ code: "project_not_found" });
    return {
      projectId: thread.projectId,
      root: thread.worktreePath ?? project.value.workspaceRoot,
      providerInstanceId: thread.providerInstanceId,
      runId: thread.activeRunId,
    };
  });

  const confirmCaller = Effect.fn("SupabaseDatabase.confirmCaller")(function* (
    expected: Effect.Success<ReturnType<typeof caller>>,
    current: Effect.Success<ReturnType<typeof caller>>,
    write: boolean,
  ) {
    if (expected.projectId !== current.projectId || expected.root !== current.root)
      return yield* new SupabaseDatabaseError({ code: "target_changed" });
    if (
      write &&
      (expected.providerInstanceId !== current.providerInstanceId ||
        expected.runId !== current.runId)
    )
      return yield* new SupabaseDatabaseError({ code: "forbidden" });
  });

  const targetFor = Effect.fn("SupabaseDatabase.targetFor")(function* (
    threadId: ThreadId,
    input: { readonly connectionId: string; readonly projectRef: string },
    write: boolean,
    expected?: Effect.Success<ReturnType<typeof caller>>,
  ) {
    const context = yield* caller(threadId, write);
    if (expected !== undefined) yield* confirmCaller(expected, context, write);
    const config = yield* integrations
      .get(context.projectId)
      .pipe(Effect.mapError(integrationFailure));
    const connection = Object.hasOwn(config.supabase, input.connectionId)
      ? config.supabase[input.connectionId]
      : undefined;
    if (!connection) return yield* new SupabaseDatabaseError({ code: "connection_not_found" });
    if (connection.project === null || connection.branch === null)
      return yield* new SupabaseDatabaseError({ code: "branch_required" });
    if (connection.branch.projectRef !== input.projectRef)
      return yield* new SupabaseDatabaseError({ code: "target_changed" });
    const available = yield* integrations
      .catalog({ projectId: context.projectId, connectionId: input.connectionId })
      .pipe(Effect.mapError(integrationFailure));
    const branch = available.branches.find(
      (branch) => branch.id === connection.branch?.id && branch.projectRef === input.projectRef,
    );
    if (!branch) return yield* new SupabaseDatabaseError({ code: "target_changed" });
    const token = yield* auth
      .accessToken(context.projectId, "supabase", input.connectionId)
      .pipe(Effect.mapError(integrationFailure));
    const latest = (yield* integrations
      .get(context.projectId)
      .pipe(Effect.mapError(integrationFailure))).supabase[input.connectionId];
    if (
      latest?.project?.ref !== connection.project.ref ||
      latest.branch?.id !== branch.id ||
      latest.branch.projectRef !== input.projectRef
    )
      return yield* new SupabaseDatabaseError({ code: "target_changed" });
    const current = yield* caller(threadId, write);
    yield* confirmCaller(context, current, write);
    return {
      ...context,
      token,
      target: {
        connectionId: input.connectionId,
        projectRef: input.projectRef,
        projectName: connection.project.name,
        branchId: branch.id,
        branchName: branch.name,
        isDefault: branch.isDefault,
      } satisfies SupabaseDatabaseTarget,
    };
  });

  const request = Effect.fn("SupabaseDatabase.request")(
    function* <S extends Schema.Top>(
      context: { readonly token: string; readonly target: SupabaseDatabaseTarget },
      path: string,
      schema: S,
      body?: { readonly query: string; readonly parameters?: ReadonlyArray<Schema.Json> },
      write = false,
    ) {
      const url = `https://api.supabase.com/v1/projects/${encodeURIComponent(context.target.projectRef)}/database/${path}`;
      const response = yield* http
        .execute(
          (body === undefined
            ? HttpClientRequest.get(url)
            : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))
          ).pipe(
            HttpClientRequest.bearerToken(context.token),
            HttpClientRequest.setHeaders({ Accept: "application/json", "User-Agent": "T3-Code" }),
          ),
        )
        .pipe(
          Effect.mapError(
            () => new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "unavailable" }),
          ),
        );
      if (Number(response.headers["content-length"] ?? 0) > 2_000_000)
        return yield* new SupabaseDatabaseError({
          code: write ? "outcome_unknown" : "result_too_large",
        });
      const chunks: Uint8Array[] = [];
      let size = 0;
      yield* response.stream.pipe(
        Stream.runForEach((chunk) => {
          size += chunk.byteLength;
          if (size > 2_000_000)
            return Effect.fail(
              new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "result_too_large" }),
            );
          chunks.push(chunk);
          return Effect.void;
        }),
        Effect.mapError((error) =>
          error._tag === "SupabaseDatabaseError"
            ? error
            : new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "invalid_response" }),
        ),
      );
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const json = yield* decodeJson(new TextDecoder().decode(bytes)).pipe(
        Effect.mapError(
          () => new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "invalid_response" }),
        ),
      );
      if (response.status < 200 || response.status >= 300) {
        const detail = decodeRemoteError(json);
        const message = Option.isSome(detail) ? (detail.value.message ?? "") : "";
        const code =
          (Option.isSome(detail) ? detail.value.code : undefined) ??
          /\bERROR:\s*([A-Z0-9]{5}):/.exec(message)?.[1];
        const sqlState = code !== undefined && /^[A-Z0-9]{5}$/.test(code) ? code : undefined;
        return yield* new SupabaseDatabaseError({
          code:
            response.status === 401
              ? "credentials"
              : response.status === 403
                ? "permissions"
                : response.status === 429
                  ? "rate_limited"
                  : message.includes("T3_MIGRATION_CONFLICT")
                    ? "migration_conflict"
                    : message.includes("T3_MIGRATION_ORDER")
                      ? "migration_order"
                      : sqlState === "0A000" || sqlState === "25001" || sqlState === "2D000"
                        ? "unsupported_migration"
                        : response.status >= 500 && write && sqlState === undefined
                          ? "outcome_unknown"
                          : "query_failed",
          ...(sqlState === undefined ? {} : { sqlState }),
        });
      }
      return yield* Schema.decodeEffect(schema)(json).pipe(
        Effect.mapError(
          () => new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "invalid_response" }),
        ),
      );
    },
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.withTracerEnabled(false),
    Effect.timeout("30 seconds"),
    (program, _context, _path, _schema, _body, write) =>
      program.pipe(
        Effect.catchTags({
          TimeoutError: () =>
            Effect.fail(
              new SupabaseDatabaseError({ code: write ? "outcome_unknown" : "unavailable" }),
            ),
        }),
      ),
  );

  const runQuery = Effect.fn("SupabaseDatabase.runQuery")(function* (
    context: Effect.Success<ReturnType<typeof targetFor>>,
    query: string,
    parameters: ReadonlyArray<Schema.Json> | undefined,
    maxRows: number | undefined,
    write: boolean,
  ) {
    const rows = yield* request(
      context,
      write ? "query" : "query/read-only",
      Rows,
      { query, ...(parameters === undefined ? {} : { parameters }) },
      write,
    );
    const bounded = boundedRows(rows, maxRows ?? 200);
    if (bounded === null)
      return yield* new SupabaseDatabaseError({
        code: write ? "outcome_unknown" : "result_too_large",
      });
    return { target: context.target, ...bounded };
  });
  const history = (context: Effect.Success<ReturnType<typeof targetFor>>) =>
    request(context, "migrations", RemoteHistory, undefined, false);

  const read = Effect.fn("SupabaseDatabase.read")(function* (
    threadId: ThreadId,
    input: SupabaseReadInput,
  ) {
    const context = yield* targetFor(threadId, input, false);
    if (input.action === "query")
      return yield* runQuery(context, input.query, input.parameters, input.maxRows, false);
    if (input.action === "schema")
      return yield* runQuery(context, schemaQuery, [input.schemas ?? ["public"]], 500, false);
    const remote = yield* history(context);
    const local = yield* Files.list(context.root).pipe(Effect.provide(files));
    return {
      target: context.target,
      local: local.map((file) => ({
        ...metadata(file),
        status: remote.some((row) => row.version === file.version)
          ? ("applied" as const)
          : ("pending" as const),
      })),
      remote: remote.map((row) => ({ version: row.version, name: row.name ?? null })),
    };
  });
  const write = Effect.fn("SupabaseDatabase.write")(function (
    threadId: ThreadId,
    input: SupabaseWriteInput,
  ) {
    return locks.withLock(
      input.projectRef,
      Effect.gen(function* () {
        const context = yield* targetFor(threadId, input, true);
        if (input.action === "execute")
          return yield* runQuery(context, input.query, input.parameters, input.maxRows, true);
        if (input.action === "create_migration") {
          const remote = yield* history(context);
          const checkout = yield* fs
            .realPath(context.root)
            .pipe(Effect.mapError(() => new SupabaseDatabaseError({ code: "persistence" })));
          return yield* fileLocks.withLock(
            checkout,
            Effect.gen(function* () {
              const confirmed = yield* targetFor(threadId, input, true, context);
              const file = yield* Files.create(
                checkout,
                input.name,
                input.query,
                remote
                  .map((row) => row.version)
                  .sort()
                  .at(-1),
              ).pipe(Effect.provide(files));
              return {
                target: confirmed.target,
                ...metadata(file),
                applied: false,
                alreadyApplied: false,
              };
            }),
          );
        }
        const file = yield* Files.read(context.root, input.file).pipe(Effect.provide(files));
        if (!file.sql.trim())
          return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
        if (/^\s*--\s*pg-delta:\s*transaction\s*=\s*false\b/im.test(file.sql))
          return yield* new SupabaseDatabaseError({ code: "unsupported_migration" });
        if (file.checksum !== input.checksum)
          return yield* new SupabaseDatabaseError({ code: "migration_conflict" });
        const remote = yield* history(context);
        if (remote.some((row) => row.version === file.version)) {
          const applied = yield* request(
            context,
            `migrations/${encodeURIComponent(file.version)}`,
            RemoteMigration,
            undefined,
            false,
          );
          if (
            applied.name !== file.name ||
            applied.statements?.length !== 1 ||
            applied.statements[0] !== file.sql
          )
            return yield* new SupabaseDatabaseError({ code: "migration_conflict" });
          return { target: context.target, ...metadata(file), applied: true, alreadyApplied: true };
        }
        const local = yield* Files.list(context.root).pipe(Effect.provide(files));
        const next = local.find((entry) => !remote.some((row) => row.version === entry.version));
        if (next?.file !== file.file || remote.some((row) => row.version > file.version))
          return yield* new SupabaseDatabaseError({ code: "migration_order" });
        const confirmed = yield* targetFor(threadId, input, true, context);
        const current = yield* Files.read(confirmed.root, input.file).pipe(Effect.provide(files));
        if (current.checksum !== input.checksum)
          return yield* new SupabaseDatabaseError({ code: "migration_conflict" });
        yield* request(confirmed, "query", Schema.Unknown, { query: migrationSql(current) }, true);
        return {
          target: confirmed.target,
          ...metadata(current),
          applied: true,
          alreadyApplied: false,
        };
      }),
    );
  });
  return SupabaseDatabase.of({ read, write });
});

export const layer = Layer.effect(SupabaseDatabase, make);
