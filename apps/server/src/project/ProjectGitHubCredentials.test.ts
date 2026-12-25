import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  EventId,
  RunId,
  NodeId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import { ProjectIntegrationsError } from "@t3tools/contracts/projectIntegrations";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OrchestrationV2AppThread, OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Projects from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";
import * as Credentials from "./ProjectIntegrationCredentials.ts";
import * as GitHub from "./ProjectGitHubCredentials.ts";
import { bindProjectGitHub, projectGitHubCredentialKey } from "./bindProjectGitHub.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const first = ProjectId.make("first");
const second = ProjectId.make("second");
const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const setup = Effect.fn("ProjectGitHubTest.setup")(function* (invalid = false) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const worktree = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(`${root}/nested`);
  const connection = (account: string) => ({
    account,
    repository: `${account}/app`,
    accessToken: `private-${account}`,
  });
  const calls: string[] = [];
  const state = { beforeToken: Effect.void };
  const processAccounts: Array<string | undefined> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const auth = request.headers.authorization ?? "";
      calls.push(auth);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ login: invalid ? "foreign" : auth.endsWith("alice") ? "alice" : "bob" }),
      );
    }),
  );
  const project = (id: ProjectId, workspaceRoot: string) => ({
    id,
    workspaceRoot,
    trackedFolders: [],
    title: id,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-11-09T00:00:00Z",
    updatedAt: "2026-11-09T00:00:00Z",
  });
  const deps = Layer.mergeAll(
    Settings.ServerSettingsService.layerTest({
      projectIntegrations: {
        [first]: { supabase: {}, github: connection("alice") },
        [second]: { supabase: {}, github: connection("bob") },
      },
    }),
    Layer.mock(VcsProcess.VcsProcess)({
      run: () =>
        SourceControlHost.ProjectCredential.pipe(
          Effect.map((value) => {
            processAccounts.push(value?.account);
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: `private-${value?.account}`,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
        ),
    }),
    Layer.mock(Projects.ProjectStoreV2)({
      listShells: () => Effect.succeed([project(first, root), project(second, `${root}/nested`)]),
      get: (id) => {
        const { id: _id, ...row } = project(id, root);
        return Effect.succeedSome({
          ...row,
          projectId: id,
          hasCustomTitle: false,
          deletedAt: null,
        });
      },
    }),
    Layer.mock(Credentials.ProjectIntegrationCredentials)({
      accessToken: (id) =>
        Effect.suspend(() =>
          state.beforeToken.pipe(Effect.as(id === first ? "private-alice" : "private-bob")),
        ),
    }),
    Layer.succeed(HttpClient.HttpClient, http),
    ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  );
  return {
    root,
    worktree,
    state,
    calls,
    processAccounts,
    deps,
    layer: GitHub.layer.pipe(Layer.provideMerge(deps)),
  };
});

const seedCaller = Effect.fn("ProjectGitHubTest.seedCaller")(function* (worktreePath: string) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const at = DateTime.makeUnsafe("2026-11-11T00:00:00Z");
  const id = ThreadId.make("thread");
  const rootNodeId = NodeId.make("root");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
  const thread = OrchestrationV2AppThread.make({
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: second,
    title: "GitHub caller",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  });
  const run = OrchestrationV2Run.make({
    id: RunId.make("run"),
    threadId: id,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("message"),
    rootNodeId,
    activeAttemptId: null,
    status: "running",
    requestedAt: at,
    startedAt: at,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  yield* projections.apply({
    id: EventId.make("thread-created"),
    type: "thread.created",
    threadId: id,
    occurredAt: at,
    payload: thread,
  });
  yield* projections.apply({
    id: EventId.make("run-created"),
    type: "run.created",
    threadId: id,
    runId: run.id,
    nodeId: rootNodeId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    occurredAt: at,
    payload: run,
  });
  return { projections, thread, run, at };
});

it.effect("uses separate accounts concurrently for nested projects and a registered worktree", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const seeded = yield* seedCaller(fixture.worktree);
      expect(
        yield* sql`SELECT json_type(payload_json, '$.activeRunId') AS type FROM orchestration_v2_projection_threads`,
      ).toEqual([{ type: null }]);
      const credentials = yield* GitHub.ProjectGitHubCredentials;
      const results = yield* Effect.all(
        [
          credentials.forDirectory(fixture.root),
          credentials.forDirectory(`${fixture.root}/nested`),
          credentials.forDirectory(fixture.worktree),
          credentials.forThread(ThreadId.make("thread")),
        ],
        { concurrency: "unbounded" },
      );
      expect(
        results.map((result) => (Option.isSome(result) ? result.value.account : null)),
      ).toEqual(["alice", "bob", "bob", "bob"]);
      expect(
        results.map((result) =>
          Option.isSome(result) ? Redacted.value(result.value.token) : null,
        ),
      ).toEqual(["private-alice", "private-bob", "private-bob", "private-bob"]);
      expect(
        fixture.calls.every(
          (call) => call === "Bearer private-alice" || call === "Bearer private-bob",
        ),
      ).toBe(true);
      const api = bindProjectGitHub(
        {
          getViewer: (_input: { cwd: string; host?: string }) =>
            SourceControlHost.ProjectCredential.pipe(Effect.map((value) => value?.account)),
        },
        credentials,
        (error) => error,
      );
      expect(
        yield* Effect.all(
          [api.getViewer({ cwd: fixture.root }), api.getViewer({ cwd: `${fixture.root}/nested` })],
          { concurrency: "unbounded" },
        ),
      ).toEqual(["alice", "bob"]);
      expect(yield* SourceControlHost.ProjectCredential).toBeNull();
      expect(
        yield* api.getViewer({ cwd: fixture.root, host: "github.enterprise.test" }),
      ).toBeUndefined();
      const firstBinding = results[0]!;
      expect(Option.isSome(firstBinding)).toBe(true);
      if (Option.isSome(firstBinding)) {
        const snapshot = bindProjectGitHub(api, credentials, (error) => error, undefined, {
          expected: projectGitHubCredentialKey(firstBinding.value),
        });
        const mismatch = yield* snapshot
          .getViewer({ cwd: `${fixture.root}/nested` })
          .pipe(Effect.exit);
        expect(mismatch).toMatchObject({ _tag: "Failure" });
      }
      const command = yield* credentials.run(ThreadId.make("thread"), {
        expectedAccount: "bob",
        command: "gh",
        args: ["pr", "list"],
      });
      expect(command.account).toBe("bob");
      expect(command.stdout).toBe("[REDACTED]");
      expect(fixture.processAccounts).toEqual(["bob"]);
      expect(
        (yield* credentials
          .run(ThreadId.make("thread"), {
            expectedAccount: "alice",
            command: "gh",
            args: ["pr", "list"],
          })
          .pipe(Effect.flip)).code,
      ).toBe("invalid_selection");
      expect(
        (yield* credentials
          .run(ThreadId.make("thread"), {
            expectedAccount: "bob",
            command: "gh",
            args: ["auth", "switch"],
          })
          .pipe(Effect.flip)).code,
      ).toBe("invalid_selection");
      for (const [runtimeMode, interactionMode, status, archived] of [
        ["approval-required", "default", "running", false],
        ["full-access", "plan", "running", false],
        ["full-access", "default", "completed", false],
        ["full-access", "default", "running", true],
      ] as const) {
        yield* seeded.projections.apply({
          id: EventId.make("thread-mode"),
          type: "thread.metadata-updated",
          threadId: seeded.thread.id,
          occurredAt: seeded.at,
          payload: {
            ...seeded.thread,
            runtimeMode,
            interactionMode,
            archivedAt: archived ? seeded.at : null,
          },
        });
        yield* seeded.projections.apply({
          id: EventId.make("run-status"),
          type: "run.updated",
          threadId: seeded.thread.id,
          runId: seeded.run.id,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: seeded.thread.providerInstanceId,
          occurredAt: seeded.at,
          payload: {
            ...seeded.run,
            status,
            completedAt: status === "completed" ? seeded.at : null,
          },
        });
        const refusal = yield* credentials
          .run(seeded.thread.id, { expectedAccount: "bob", command: "gh", args: ["pr", "list"] })
          .pipe(Effect.flip);
        expect(refusal.code).toBe("thread_not_ready");
        expect(refusal.message).toContain("active full-access thread");
      }
      expect(fixture.processAccounts).toEqual(["bob"]);
      const settings = yield* Settings.ServerSettingsService;
      yield* settings.updateSettings({
        projectIntegrations: { [first]: { supabase: {}, github: null } },
      });
      expect(Option.isNone(yield* credentials.forProject(first))).toBe(true);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.provide(node)),
);

it.effect(
  "rejects an account mismatch before calling the provider, without a global-account fallback",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup(true);
      const calls: string[] = [];
      yield* Effect.gen(function* () {
        const credentials = yield* GitHub.ProjectGitHubCredentials;
        const api = bindProjectGitHub(
          { read: (_input: { cwd: string }) => Effect.sync(() => calls.push("called")) },
          {
            ...credentials,
            forDirectory: () => credentials.forProject(first),
          },
          (error) => error,
        );
        const error = yield* api.read({ cwd: fixture.root }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(ProjectIntegrationsError);
        expect(calls).toEqual([]);
        expect(JSON.stringify(error)).not.toContain("private-");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(node)),
);

it.effect.each(["completed", "replaced", "plan"] as const)(
  "rechecks the real caller before starting GitHub commands when its turn becomes %s",
  (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* setup();
      yield* Effect.gen(function* () {
        const { projections, thread, run, at } = yield* seedCaller(fixture.worktree);
        fixture.state.beforeToken = Effect.gen(function* () {
          if (scenario === "plan") {
            yield* projections.apply({
              id: EventId.make("plan-mode"),
              type: "thread.interaction-mode-updated",
              threadId: thread.id,
              occurredAt: at,
              payload: { ...thread, interactionMode: "plan" },
            });
            return;
          }
          yield* projections.apply({
            id: EventId.make("run-ended"),
            type: "run.updated",
            threadId: thread.id,
            runId: run.id,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: thread.providerInstanceId,
            occurredAt: at,
            payload: { ...run, status: "completed", completedAt: at },
          });
          if (scenario === "replaced")
            yield* projections.apply({
              id: EventId.make("new-run"),
              type: "run.created",
              threadId: thread.id,
              runId: RunId.make("replacement"),
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: thread.providerInstanceId,
              occurredAt: at,
              payload: { ...run, id: RunId.make("replacement"), ordinal: 2 },
            });
        }).pipe(Effect.orDie);
        const credentials = yield* GitHub.ProjectGitHubCredentials;
        const refusal = yield* credentials
          .run(thread.id, {
            expectedAccount: "bob",
            command: "git",
            args: ["push", "origin", "feature/test"],
          })
          .pipe(Effect.flip);
        expect(refusal.code).toBe("thread_not_ready");
        expect(refusal.message).toContain("active full-access thread");
        expect(fixture.calls).toEqual(["Bearer private-bob"]);
        expect(fixture.processAccounts).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(node)),
);
