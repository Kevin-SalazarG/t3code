import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Integrations from "../../../project/ProjectIntegrations.ts";
import * as Database from "../../../project/SupabaseDatabase.ts";
import * as ProjectGitHub from "../../../project/ProjectGitHubCredentials.ts";
import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as Testkit from "../../McpToolAccess.testkit.ts";
import * as Handlers from "./handlers.ts";
import { ProjectIntegrationsToolkit } from "./tools.ts";

it.effect.each(["get", "branches", "outside-thread"] as const)(
  "binds project integrations to the caller and strips credentials: %s",
  (scenario) => {
    const readProjects: Array<ProjectId> = [];
    const threadId = ThreadId.make("integration-caller");
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "test",
      issuedAt: 0,
      capabilities: new Set(),
      client: undefined,
      thread:
        scenario === "outside-thread"
          ? undefined
          : {
              threadId,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerSessionId: "session",
            },
    };
    const dependencies = Layer.mergeAll(
      Testkit.liveThreadsLayer,
      Layer.mock(Database.SupabaseDatabase)({}),
      Layer.mock(ProjectGitHub.ProjectGitHubCredentials)({}),
      Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
      Layer.mock(Integrations.ProjectIntegrations)({
        get: (projectId) =>
          Effect.sync(() => {
            readProjects.push(projectId);
            return {
              supabase: {
                db: {
                  label: "Database",
                  accessToken: "private-token",
                  project: { name: "App", ref: "production" },
                  branch: {
                    id: "branch",
                    name: "dev",
                    projectRef: "development",
                    isDefault: false,
                  },
                },
              },
              github: {
                account: "developer",
                repository: "acme/app",
                accessToken: "private-github-token",
              },
            };
          }),
        catalog: ({ projectId }) =>
          Effect.sync(() => {
            readProjects.push(projectId);
            return { projects: [{ ref: "unrelated", name: "Other project" }], branches: [] };
          }),
      }),
    );
    return Effect.gen(function* () {
      const toolkit = yield* ProjectIntegrationsToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
        ),
      );
      const result = yield* toolkit
        .handle("project_integrations", {
          action: scenario === "branches" ? "branches" : "get",
          connectionId: "db",
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies), Effect.result);
      if (scenario === "outside-thread") {
        expect(readProjects).toEqual([]);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { code: "thread_credential_required" },
        });
        return;
      }
      expect(readProjects).toEqual([Testkit.liveThreadShell(threadId).projectId]);
      if (result._tag === "Failure") return yield* Effect.fail(result.failure);
      const json = JSON.stringify(result.success.at(-1)?.result);
      expect(json).not.toContain("private-token");
      expect(json).not.toContain("accessToken");
      expect(json).not.toContain("unrelated");
      if (scenario === "get") expect(json).toContain("development");
    }).pipe(Effect.provide(dependencies));
  },
);

it.effect.each([
  ["supabase_read", "active", undefined],
  ["supabase_write", "active", undefined],
  ["supabase_read", "outside", "thread_credential_required"],
  ["supabase_write", "outside", "thread_credential_required"],
  ["supabase_write", "ended", "parent_not_active"],
  ["supabase_write", "read-only", "capability_denied"],
  ["project_github", "active", undefined],
  ["project_github", "outside", "thread_credential_required"],
  ["project_github", "ended", "parent_not_active"],
  ["project_github", "read-only", "capability_denied"],
] as const)("checks project operation caller access: %s", ([tool, scenario, refusal]) => {
  const threadId = ThreadId.make("supabase-caller");
  const calls: Array<ThreadId> = [];
  const scope: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment"),
    requestNamespace: "test",
    issuedAt: 0,
    capabilities: new Set(),
    client:
      scenario === "read-only"
        ? { sessionId: "client", label: "Client", access: "read-only" }
        : undefined,
    thread:
      scenario === "outside"
        ? undefined
        : {
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "session",
          },
  };
  const result = {
    target: {
      connectionId: "db",
      projectRef: "development",
      projectName: "App",
      branchId: "dev",
      branchName: "dev",
      isDefault: false,
    },
    rows: [],
    truncated: false,
  };
  const dependencies = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed(
          Testkit.liveThreadShell(id, scenario === "ended" ? { activeRunId: null } : {}),
        ),
    }),
    Layer.mock(Integrations.ProjectIntegrations)({}),
    Layer.mock(ProjectGitHub.ProjectGitHubCredentials)({
      run: (id) =>
        Effect.sync(() => {
          calls.push(id);
          return {
            account: "developer",
            repository: "acme/app",
            stdout: "[]",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }),
    }),
    Layer.mock(Database.SupabaseDatabase)({
      read: (id) =>
        Effect.sync(() => {
          calls.push(id);
          return result;
        }),
      write: (id) =>
        Effect.sync(() => {
          calls.push(id);
          return result;
        }),
    }),
  );
  return Effect.gen(function* () {
    const toolkit = yield* ProjectIntegrationsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(Handlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const outcome = yield* toolkit
      .handle(
        tool,
        tool === "project_github"
          ? { expectedAccount: "developer", command: "gh", args: ["pr", "list"] }
          : {
              action: tool === "supabase_read" ? "query" : "execute",
              connectionId: "db",
              projectRef: "development",
              query: "select 1",
            },
      )
      .pipe(Stream.unwrap, Stream.runCollect, Effect.result);
    if (refusal === undefined) {
      expect(outcome._tag).toBe("Success");
      expect(calls).toEqual([threadId]);
    } else {
      expect(outcome).toMatchObject({ _tag: "Failure", failure: { code: refusal } });
      expect(calls).toEqual([]);
    }
  }).pipe(Effect.provide(dependencies));
});
