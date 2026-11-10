import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, ProjectIntegrationsError } from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
        return Effect.succeedSome({ ...row, projectId: id, deletedAt: null });
      },
    }),
    Layer.mock(Credentials.ProjectIntegrationCredentials)({
      accessToken: (id) => Effect.succeed(id === first ? "private-alice" : "private-bob"),
    }),
    Layer.succeed(HttpClient.HttpClient, http),
    NodeSqliteClient.layer({ filename: ":memory:" }),
  );
  return {
    root,
    worktree,
    calls,
    processAccounts,
    deps,
    layer: GitHub.layer.pipe(Layer.provideMerge(deps)),
  };
});

it.effect("uses separate accounts concurrently for nested projects and a registered worktree", () =>
  Effect.gen(function* () {
    const fixture = yield* setup();
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id text, project_id text, deleted_at text, payload_json text)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('thread', ${second}, NULL, ${JSON.stringify({ worktreePath: fixture.worktree, runtimeMode: "full-access", interactionMode: "default", activeRunId: "run", archivedAt: null })})`;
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
      for (const [mode, interaction, run] of [
        ["approval-required", "default", "run"],
        ["full-access", "plan", "run"],
        ["full-access", "default", null],
      ] as const) {
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.runtimeMode', ${mode}, '$.interactionMode', ${interaction}, '$.activeRunId', ${run})`;
        expect(
          (yield* credentials
            .run(ThreadId.make("thread"), {
              expectedAccount: "bob",
              command: "gh",
              args: ["pr", "list"],
            })
            .pipe(Effect.flip)).code,
        ).toBe("forbidden");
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
