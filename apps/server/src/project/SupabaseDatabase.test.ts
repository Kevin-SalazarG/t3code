import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Integrations from "./ProjectIntegrations.ts";
import * as Auth from "./ProjectIntegrationAuth.ts";
import * as Database from "./SupabaseDatabase.ts";

const threadId = ThreadId.make("database-caller");
const projectId = ProjectId.make("database-project");
const target = { connectionId: "db", projectRef: "development" };
const branch = { id: "branch-dev", name: "dev", projectRef: "development", isDefault: false };

const setup = Effect.fn("SupabaseDatabaseTest.setup")(function* (
  options: {
    readonly missingBranch?: boolean;
    readonly staleBranch?: boolean;
    readonly readonly?: boolean;
    readonly status?: number;
    readonly response?: unknown;
    readonly beforeHistory?: Effect.Effect<void>;
    readonly worktree?: boolean;
    readonly chunked?: boolean;
    readonly dual?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const requests: Array<{
    path: string;
    body: Record<string, unknown>;
    token: string | undefined;
  }> = [];
  const remote: Array<{ version: string; name: string }> = [];
  const applied = new Map<string, { version: string; name: string; statements: string[] }>();
  const state = {
    linked: true,
    branch,
    active: true,
    responseChunks: 0,
    runId: RunId.make("original-run"),
  };
  const checkout = options.worktree ? yield* fs.makeTempDirectoryScoped() : root;
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : {};
      requests.push({ path, body, token: request.headers.authorization });
      if (options.chunked)
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  state.responseChunks++;
                  controller.enqueue(
                    new TextEncoder().encode(
                      state.responseChunks === 1
                        ? JSON.stringify([{ value: "x".repeat(2_000_000) }])
                        : "\n",
                    ),
                  );
                  if (state.responseChunks === 2) controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          ),
        );
      if (path.endsWith("/migrations") && options.beforeHistory) yield* options.beforeHistory;
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          options.response ??
            (path.endsWith("/migrations")
              ? remote
              : (applied.get(path.split("/").at(-1)!) ?? [{ value: 42 }])),
          { status: options.status ?? 200 },
        ),
      );
    }),
  );
  const deps = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    Layer.mock(Integrations.ProjectIntegrations)({
      get: () =>
        Effect.sync(() => ({
          supabase: state.linked
            ? {
                db: {
                  label: "Database",
                  accessToken: "private-credential",
                  project: { ref: "production", name: "App" },
                  branch: options.missingBranch ? null : state.branch,
                },
                ...(options.dual
                  ? {
                      other: {
                        label: "Other database",
                        accessToken: "private-credential",
                        project: { ref: "other", name: "Other" },
                        branch: { ...branch, id: "other", projectRef: "other" },
                      },
                    }
                  : {}),
              }
            : {},
          github: null,
        })),
      catalog: ({ connectionId }) =>
        Effect.succeed({
          projects: [{ ref: "production", name: "App" }],
          branches: options.staleBranch
            ? []
            : [
                {
                  ...(connectionId === "other"
                    ? { ...branch, id: "other", projectRef: "other" }
                    : branch),
                  status: "ACTIVE_HEALTHY",
                },
              ],
        }),
    }),
    Layer.mock(Auth.ProjectIntegrationAuth)({
      accessToken: () => Effect.succeed("private-access"),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.succeedSome({
          projectId,
          title: "App",
          hasCustomTitle: false,
          workspaceRoot: root,
          trackedFolders: [],
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          pinnedAt: null,
          archivedAt: null,
          deletedAt: null,
          createdAt: "2026-11-07T00:00:00Z",
          updatedAt: "2026-11-07T00:00:00Z",
        }),
    }),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () =>
        Effect.sync(() => ({
          ...liveThreadShell(threadId),
          projectId,
          runtimeMode: options.readonly ? "approval-required" : "full-access",
          activeRunId: state.active ? state.runId : null,
          worktreePath: options.worktree ? checkout : null,
        })),
    }),
  );
  return {
    root: checkout,
    projectRoot: root,
    requests,
    remote,
    applied,
    state,
    layer: Database.layer.pipe(Layer.provide(deps)),
  };
});

it.effect.each(["query", "schema", "migrations"] as const)(
  "reads %s from the selected child branch without exposing credentials",
  (action) =>
    Effect.gen(function* () {
      const fixture = yield* setup({ worktree: true });
      const result = yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        return yield* db.read(
          threadId,
          action === "query"
            ? { action, ...target, query: "select 42 as value", parameters: [] }
            : { action, ...target },
        );
      }).pipe(Effect.provide(fixture.layer));
      expect(result.target).toMatchObject({ ...target, branchName: "dev", isDefault: false });
      expect(fixture.requests.every((r) => r.path.startsWith("/v1/projects/development/"))).toBe(
        true,
      );
      expect(fixture.requests[0]?.token).toBe("Bearer private-access");
      expect(JSON.stringify(result)).not.toContain("private-");
      if (action !== "migrations") expect(fixture.requests[0]?.path).toMatch(/\/query\/read-only$/);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["changed", "missing", "stale", "permission"] as const)(
  "refuses %s database access before sending SQL to another destination",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup({
        missingBranch: scenario === "missing",
        staleBranch: scenario === "stale",
        status: scenario === "permission" ? 403 : 200,
      });
      const failure = yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        return yield* db.read(threadId, {
          action: "query",
          ...target,
          projectRef: scenario === "changed" ? "production" : target.projectRef,
          query: "select 42",
        });
      }).pipe(Effect.flip, Effect.provide(fixture.layer));
      expect(failure.code).toBe(
        scenario === "missing"
          ? "branch_required"
          : scenario === "permission"
            ? "permissions"
            : "target_changed",
      );
      if (scenario !== "permission") expect(fixture.requests).toEqual([]);
      expect(failure.message).not.toContain("private-");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "creates versioned files in the checkout and applies the earliest pending migration with its checksum",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ worktree: true });
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        const first = yield* db.write(threadId, {
          action: "create_migration",
          ...target,
          name: "create_widgets",
          query: "create table public.widgets(id bigint primary key);",
        });
        const second = yield* db.write(threadId, {
          action: "create_migration",
          ...target,
          name: "add_title",
          query: "alter table public.widgets add column title text;",
        });
        if (!("file" in first) || !("file" in second)) throw new Error("Expected migration files");
        expect(first.file).toMatch(/^supabase\/migrations\/\d{14}_create_widgets\.sql$/);
        expect(yield* fs.readFileString(`${fixture.root}/${first.file}`)).toBe(
          "create table public.widgets(id bigint primary key);\n",
        );
        expect(yield* fs.exists(`${fixture.projectRoot}/${first.file}`)).toBe(false);
        expect(
          (yield* db
            .write(threadId, {
              action: "apply_migration",
              ...target,
              file: second.file,
              checksum: second.checksum,
            })
            .pipe(Effect.flip)).code,
        ).toBe("migration_order");
        const applied = yield* db.write(threadId, {
          action: "apply_migration",
          ...target,
          file: first.file,
          checksum: first.checksum,
        });
        expect(applied).toMatchObject({ applied: true, file: first.file, version: first.version });
        const writes = fixture.requests.filter((r) => r.path.endsWith("/query"));
        expect(writes).toHaveLength(1);
        expect(writes[0]?.body.query).toContain("pg_advisory_xact_lock");
        expect(writes[0]?.body.query).toContain(first.version);
        fixture.remote.push({ version: first.version, name: first.name });
        fixture.applied.set(first.version, {
          version: first.version,
          name: first.name,
          statements: [yield* fs.readFileString(`${fixture.root}/${first.file}`)],
        });
        expect(
          yield* db.write(threadId, {
            action: "apply_migration",
            ...target,
            file: first.file,
            checksum: first.checksum,
          }),
        ).toMatchObject({ alreadyApplied: true });
        expect(fixture.requests.filter((r) => r.path.endsWith("/query"))).toHaveLength(1);
        fixture.applied.get(first.version)!.statements = ["different SQL"];
        expect(
          (yield* db
            .write(threadId, {
              action: "apply_migration",
              ...target,
              file: first.file,
              checksum: first.checksum,
            })
            .pipe(Effect.flip)).code,
        ).toBe("migration_conflict");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["unlink", "branch", "ended", "replaced-run"] as const)(
  "rechecks the caller and destination after awaiting history: %s",
  (scenario) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const fixture = yield* setup({
        beforeHistory: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        const writing = yield* db
          .write(threadId, {
            action: "create_migration",
            ...target,
            name: "change",
            query: "select 1;",
          })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(entered);
        if (scenario === "unlink") fixture.state.linked = false;
        if (scenario === "branch")
          fixture.state.branch = { ...branch, id: "main", projectRef: "production" };
        if (scenario === "ended") fixture.state.active = false;
        if (scenario === "replaced-run") fixture.state.runId = RunId.make("replacement-run");
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(writing)).toMatchObject({
          _tag: "Failure",
          failure: {
            code:
              scenario === "unlink"
                ? "connection_not_found"
                : scenario === "ended" || scenario === "replaced-run"
                  ? "forbidden"
                  : "target_changed",
          },
        });
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${fixture.root}/supabase/migrations`)).toBe(false);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["query", "execute"] as const)(
  "bounds %s results and forwards parameters without exposing remote errors",
  (action) =>
    Effect.gen(function* () {
      const fixture = yield* setup({ response: [{ value: 1 }, { value: 2 }] });
      const result = yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        const input = {
          ...target,
          query: "select $1 as value",
          parameters: ["safe parameter"],
          maxRows: 1,
        };
        return action === "query"
          ? yield* db.read(threadId, { ...input, action })
          : yield* db.write(threadId, { ...input, action });
      }).pipe(Effect.provide(fixture.layer));
      expect(result).toMatchObject({ rows: [{ value: 1 }], truncated: true });
      expect(fixture.requests[0]?.body.parameters).toEqual(["safe parameter"]);
      expect(
        fixture.requests[0]?.path.endsWith(action === "query" ? "/query/read-only" : "/query"),
      ).toBe(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("stops consuming a chunked response at the byte limit before parsing JSON", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ chunked: true });
    const failure = yield* Database.SupabaseDatabase.pipe(
      Effect.flatMap((db) =>
        db.read(threadId, { action: "query", ...target, query: "select large_value" }),
      ),
      Effect.flip,
      Effect.provide(fixture.layer),
    );
    expect(failure.code).toBe("result_too_large");
    expect(fixture.state.responseChunks).toBe(1);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "allocates distinct migration versions across two database targets sharing a checkout",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup({ dual: true });
      yield* Effect.gen(function* () {
        const db = yield* Database.SupabaseDatabase;
        const created = yield* Effect.all(
          [
            db.write(threadId, {
              action: "create_migration",
              ...target,
              name: "first",
              query: "select 1;",
            }),
            db.write(threadId, {
              action: "create_migration",
              connectionId: "other",
              projectRef: "other",
              name: "second",
              query: "select 2;",
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(new Set(created.map((file) => ("version" in file ? file.version : null))).size).toBe(
          2,
        );
        const history = yield* db.read(threadId, { action: "migrations", ...target });
        expect("local" in history && history.local.length).toBe(2);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  [400, "query", "query_failed"],
  [403, "query", "permissions"],
  [500, "execute", "outcome_unknown"],
  [200, "execute", "outcome_unknown"],
  [500, "execute", "unsupported_migration"],
  [500, "execute", "migration_conflict"],
  [500, "execute", "migration_order"],
] as const)("sanitizes remote errors: %s", ([status, action, code]) =>
  Effect.gen(function* () {
    const fixture = yield* setup({
      status,
      response:
        code === "outcome_unknown"
          ? { message: "private-upstream-failure" }
          : code === "unsupported_migration"
            ? {
                message:
                  "Failed to run sql query: ERROR: 25001: cannot run inside a transaction block",
              }
            : code === "migration_conflict" || code === "migration_order"
              ? { message: `Failed to run sql query: ERROR: P0001: T3_${code.toUpperCase()}` }
              : { code: "23505", message: "private-credential and private-row" },
    });
    const result = yield* Effect.gen(function* () {
      const db = yield* Database.SupabaseDatabase;
      return action === "query"
        ? yield* db.read(threadId, { ...target, action, query: "select 1" })
        : yield* db.write(threadId, { ...target, action, query: "select 1" });
    }).pipe(Effect.flip, Effect.provide(fixture.layer));
    expect(result.code).toBe(code);
    expect(result.message).not.toContain("private-");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  "readonly",
  "escape",
  "modified",
  "nontransactional",
  "symlink",
  "directory-escape",
  "empty",
] as const)("refuses a %s migration without a database write", (scenario) =>
  Effect.gen(function* () {
    const fixture = yield* setup({ readonly: scenario === "readonly" });
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${fixture.root}/supabase/migrations`, { recursive: true });
    const file = "supabase/migrations/20261107000000_change.sql";
    yield* fs.writeFileString(
      `${fixture.root}/${file}`,
      scenario === "empty"
        ? ""
        : scenario === "nontransactional"
          ? "-- pg-delta: transaction=false\nselect 1;"
          : "select 1;",
    );
    if (scenario === "symlink") {
      const outside = yield* fs.makeTempFileScoped();
      yield* fs.writeFileString(outside, "select 1;");
      yield* fs.remove(`${fixture.root}/${file}`);
      yield* fs.symlink(outside, `${fixture.root}/${file}`);
    }
    if (scenario === "directory-escape") {
      const outside = yield* fs.makeTempDirectoryScoped();
      yield* fs.remove(`${fixture.root}/supabase`, { recursive: true });
      yield* fs.symlink(outside, `${fixture.root}/supabase`);
    }
    const failure = yield* Effect.gen(function* () {
      const db = yield* Database.SupabaseDatabase;
      return yield* db.write(threadId, {
        action: "apply_migration",
        ...target,
        file: scenario === "escape" ? "../secret.sql" : file,
        checksum: "0".repeat(64),
      });
    }).pipe(Effect.flip, Effect.provide(fixture.layer));
    expect(failure.code).toBe(
      scenario === "readonly"
        ? "forbidden"
        : scenario === "escape" ||
            scenario === "symlink" ||
            scenario === "directory-escape" ||
            scenario === "empty"
          ? "invalid_migration"
          : scenario === "nontransactional"
            ? "unsupported_migration"
            : "migration_conflict",
    );
    expect(fixture.requests.some((r) => r.path.endsWith("/query"))).toBe(false);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
