import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ProjectId,
  ProjectIntegrationsError,
  type ThreadId,
  type ProjectGitHubCommandInput,
  type ProjectGitHubCommandResult,
} from "@t3tools/contracts";
import { readGitHubGitConfig } from "./GitHubGitConfig.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";
import * as Credentials from "./ProjectIntegrationCredentials.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

interface Binding {
  readonly projectId: ProjectId;
  readonly account: string;
  readonly repository: string | null;
  readonly token: Redacted.Redacted<string>;
  readonly fingerprint: string;
  readonly headerKeys?: ReadonlyArray<string>;
  readonly sshPrefixes?: ReadonlyArray<string>;
}
const User = Schema.Struct({ login: Schema.String });
const decodeUser = Schema.decodeUnknownEffect(User);

export class ProjectGitHubCredentials extends Context.Service<
  ProjectGitHubCredentials,
  {
    readonly forProject: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<Binding>, ProjectIntegrationsError>;
    readonly forDirectory: (
      cwd: string,
    ) => Effect.Effect<Option.Option<Binding>, ProjectIntegrationsError>;
    readonly forThread: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<Binding>, ProjectIntegrationsError>;
    readonly run: (
      threadId: ThreadId,
      input: ProjectGitHubCommandInput,
    ) => Effect.Effect<ProjectGitHubCommandResult, ProjectIntegrationsError>;
  }
>()("t3/project/ProjectGitHubCredentials") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* Settings.ServerSettingsService;
  const credentials = yield* Credentials.ProjectIntegrationCredentials;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const process = yield* VcsProcess.VcsProcess;
  const authProcess = yield* ProcessRunner.make();
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const verified = new Set<string>();
  const readSettings = settings.getSettings.pipe(
    Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
  );
  const forProject = Effect.fn("ProjectGitHubCredentials.forProject")(function* (
    projectId: ProjectId,
  ) {
    const connection = (yield* readSettings).projectIntegrations[projectId]?.github;
    if (!connection) return Option.none<Binding>();
    if (
      !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(connection.account) ||
      (connection.repository !== null && !/^[\w.-]+\/[\w.-]+$/.test(connection.repository))
    )
      return yield* new ProjectIntegrationsError({ code: "invalid_selection" });
    const token = yield* credentials.accessToken(projectId, "github");
    if (!token.trim()) return yield* new ProjectIntegrationsError({ code: "credentials" });
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(Effect.orDie),
    );
    const key = `${connection.account.toLowerCase()}:${fingerprint}`;
    if (!verified.has(key)) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const response = yield* http.execute(
            HttpClientRequest.get("https://api.github.com/user").pipe(
              HttpClientRequest.bearerToken(token),
              HttpClientRequest.setHeaders({ Accept: "application/json", "User-Agent": "T3-Code" }),
            ),
          );
          if (response.status !== 200)
            return yield* new ProjectIntegrationsError({ code: "credentials" });
          const user = yield* decodeUser(yield* response.json);
          if (user.login.toLowerCase() !== connection.account.toLowerCase())
            return yield* new ProjectIntegrationsError({ code: "credentials" });
        }),
      ).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.withTracerEnabled(false),
        Effect.timeout("15 seconds"),
        Effect.mapError(() => new ProjectIntegrationsError({ code: "credentials" })),
      );
      if (verified.size >= 128) verified.clear();
      verified.add(key);
    }
    const current = (yield* readSettings).projectIntegrations[projectId]?.github;
    if (
      !current ||
      current.account !== connection.account ||
      current.repository !== connection.repository
    )
      return yield* new ProjectIntegrationsError({ code: "credentials" });
    return Option.some({
      projectId,
      account: connection.account,
      repository: connection.repository,
      token: Redacted.make(token),
      fingerprint,
    });
  });
  const forThread = Effect.fn("ProjectGitHubCredentials.forThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<{
      projectId: string;
      root: string | null;
    }>`SELECT project_id AS "projectId", json_extract(payload_json, '$.worktreePath') AS root FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL`.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
    );
    if (!rows[0]) return yield* new ProjectIntegrationsError({ code: "project_not_found" });
    const binding = yield* forProject(ProjectId.make(rows[0].projectId));
    if (Option.isNone(binding)) return binding;
    const project = yield* projects
      .get(binding.value.projectId)
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
    if (Option.isNone(project))
      return yield* new ProjectIntegrationsError({ code: "project_not_found" });
    const gitConfig = yield* readGitHubGitConfig(
      authProcess,
      rows[0].root ?? project.value.workspaceRoot,
      { ...environment, ...VcsProcess.explicitBareRepositoryEnv(environment, platform) },
    );
    return Option.some({ ...binding.value, ...gitConfig });
  });
  const forDirectory = Effect.fn("ProjectGitHubCredentials.forDirectory")(function* (cwd: string) {
    const config = (yield* readSettings).projectIntegrations;
    if (!Object.values(config).some((value) => value.github !== null))
      return Option.none<Binding>();
    const real = yield* fs
      .realPath(cwd)
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
    const registered = yield* projects
      .listShells()
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
    const worktrees = yield* sql<{
      root: string;
      projectId: string;
    }>`SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS root, project_id AS "projectId" FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL`.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
    );
    const candidates = [
      ...registered.map((project) => ({ root: project.workspaceRoot, projectId: project.id })),
      ...worktrees.filter((worktree) =>
        registered.some((project) => project.id === worktree.projectId),
      ),
    ];
    const matches: Array<{ root: string; projectId: string }> = [];
    for (const candidate of candidates) {
      const root = yield* fs.realPath(candidate.root).pipe(Effect.orElseSucceed(() => null));
      if (root === null) continue;
      const relative = path.relative(root, real);
      if (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      )
        matches.push({ ...candidate, root });
    }
    matches.sort((a, b) => b.root.length - a.root.length);
    if (!matches[0]) return Option.none<Binding>();
    if (
      matches.some(
        (match) => match.root === matches[0]!.root && match.projectId !== matches[0]!.projectId,
      )
    )
      return yield* new ProjectIntegrationsError({ code: "invalid_selection" });
    return yield* forProject(ProjectId.make(matches[0].projectId));
  });
  const run = Effect.fn("ProjectGitHubCredentials.run")(function* (
    threadId: ThreadId,
    input: ProjectGitHubCommandInput,
  ) {
    const permitted =
      input.command === "git"
        ? ["push", "fetch", "pull", "ls-remote", "clone"]
        : [
            "api",
            "pr",
            "issue",
            "repo",
            "search",
            "run",
            "workflow",
            "release",
            "project",
            "label",
            "status",
          ];
    if (!permitted.includes(input.args[0] ?? ""))
      return yield* new ProjectIntegrationsError({ code: "invalid_selection" });
    const readCaller = sql<{
      projectId: string;
      root: string | null;
      mode: string;
      interaction: string;
      run: string | null;
      archived: string | null;
    }>`
      SELECT project_id AS "projectId", json_extract(payload_json, '$.worktreePath') AS root,
      json_extract(payload_json, '$.runtimeMode') AS mode, json_extract(payload_json, '$.interactionMode') AS interaction,
      json_extract(payload_json, '$.activeRunId') AS run, json_extract(payload_json, '$.archivedAt') AS archived
      FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
    );
    const caller = (yield* readCaller)[0];
    if (
      !caller ||
      caller.mode !== "full-access" ||
      caller.interaction !== "default" ||
      caller.run === null ||
      caller.archived !== null
    )
      return yield* new ProjectIntegrationsError({ code: "forbidden" });
    const binding = yield* forProject(ProjectId.make(caller.projectId));
    if (Option.isNone(binding))
      return yield* new ProjectIntegrationsError({ code: "connection_not_found" });
    if (binding.value.account.toLowerCase() !== input.expectedAccount.toLowerCase())
      return yield* new ProjectIntegrationsError({ code: "invalid_selection" });
    const project = yield* projects
      .get(binding.value.projectId)
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
    if (Option.isNone(project))
      return yield* new ProjectIntegrationsError({ code: "project_not_found" });
    const current = (yield* readCaller)[0];
    if (
      !current ||
      current.run !== caller.run ||
      current.root !== caller.root ||
      current.mode !== "full-access" ||
      current.interaction !== "default" ||
      current.archived !== null
    )
      return yield* new ProjectIntegrationsError({ code: "forbidden" });
    const output = yield* process
      .run({
        operation: "ProjectGitHubCredentials.run",
        command: input.command,
        args: input.args,
        cwd: caller.root ?? project.value.workspaceRoot,
        allowNonZeroExit: true,
        maxOutputBytes: 100_000,
        timeoutMs: 120_000,
      })
      .pipe(
        Effect.provideService(SourceControlHost.ProjectCredential, {
          host: "github.com",
          account: binding.value.account,
          repository: binding.value.repository,
          token: binding.value.token,
          fingerprint: binding.value.fingerprint,
        }),
        Effect.mapError(() => new ProjectIntegrationsError({ code: "unavailable" })),
      );
    const redact = (value: string) =>
      value.replaceAll(Redacted.value(binding.value.token), "[REDACTED]");
    return {
      account: binding.value.account,
      repository: binding.value.repository,
      stdout: redact(output.stdout),
      stderr: redact(output.stderr),
      exitCode: output.exitCode,
      truncated: output.stdoutTruncated || output.stderrTruncated,
    };
  });
  return ProjectGitHubCredentials.of({ forProject, forDirectory, forThread, run });
});
export const layer = Layer.effect(ProjectGitHubCredentials, make);
