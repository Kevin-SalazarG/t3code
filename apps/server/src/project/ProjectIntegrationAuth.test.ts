import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";
import * as IntegrationStore from "./ProjectIntegrationStore.ts";
import * as Auth from "./ProjectIntegrationAuth.ts";
import * as Credentials from "./ProjectIntegrationCredentials.ts";

const projectId = ProjectId.make("oauth-project");
const redirectUri = "http://localhost:3773/api/project-integrations/oauth/callback";

const setup = (
  options: {
    readonly beforeToken?: Effect.Effect<void>;
  } = {},
) => {
  const requests: Array<{ path: string; body: string; authorization: string | undefined }> = [];
  let exchanges = 0;
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/token") && options.beforeToken) yield* options.beforeToken;
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({ path, body, authorization: request.headers.authorization });
      const response = path.endsWith("/register")
        ? { client_id: "public-client", client_secret: "private-client-secret" }
        : {
            access_token: `private-access-${++exchanges}`,
            refresh_token: `private-refresh-${exchanges}`,
            expires_in: 120,
          };
      return HttpClientResponse.fromWeb(request, Response.json(response));
    }),
  );
  return {
    requests,
    layer: Auth.layer.pipe(
      Layer.provideMerge(Credentials.layer),
      Layer.provideMerge(IntegrationStore.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Settings.ServerSettingsService.layerTest(),
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.mock(SecretResolver.SecretResolver)({ read: () => Effect.succeed([]) }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) =>
              Effect.succeedSome({
                projectId: id,
                title: "App",
                hasCustomTitle: false,
                workspaceRoot: "/home/user/app",
                trackedFolders: [],
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-11-04T00:00:00Z",
                updatedAt: "2026-11-04T00:00:00Z",
                deletedAt: null,
              }),
          }),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  };
};

it.effect(
  "authorizes with PKCE once and refreshes a vaulted session without losing project selection",
  () => {
    const fixture = setup();
    return Effect.gen(function* () {
      const auth = yield* Auth.ProjectIntegrationAuth;
      const settings = yield* Settings.ServerSettingsService;
      const prompt = yield* auth.start({ projectId, redirectUri });
      const registration = JSON.parse(fixture.requests[0]!.body);
      expect(registration.scope.split(" ")).toEqual(
        expect.arrayContaining(["database:read", "database:write"]),
      );
      const url = new URL(prompt.url);
      expect(url.origin).toBe("https://api.supabase.com");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toHaveLength(43);
      expect(prompt.url).not.toContain("private-client-secret");
      expect(
        (yield* auth
          .wait({ projectId: ProjectId.make("other-project"), id: prompt.id })
          .pipe(Effect.flip)).code,
      ).toBe("auth_expired");
      yield* auth.complete(
        new URLSearchParams({
          state: prompt.id,
          code: "private-code",
          iss: "https://api.supabase.com",
        }),
      );
      yield* auth.wait({ projectId, id: prompt.id });
      expect(
        (yield* auth
          .complete(new URLSearchParams({ state: prompt.id, code: "replay" }))
          .pipe(Effect.flip)).code,
      ).toBe("auth_expired");
      const connection = (yield* settings.getSettings).projectIntegrations[projectId]!.supabase[
        prompt.id
      ]!;
      expect(connection.accessToken).toBe("");
      expect(connection.oauthSession).toContain("private-refresh-1");
      const config = (yield* settings.getSettings).projectIntegrations[projectId]!;
      yield* settings.updateSettings({
        projectIntegrations: {
          [projectId]: {
            ...config,
            supabase: {
              ...config.supabase,
              [prompt.id]: {
                ...connection,
                project: { ref: "production", name: "App" },
                branch: { id: "dev", name: "dev", projectRef: "development", isDefault: false },
              },
            },
          },
        },
      });
      expect(yield* auth.accessToken(projectId, prompt.id)).toBe("private-access-1");
      yield* TestClock.adjust("90 seconds");
      expect(
        yield* Effect.all(
          [auth.accessToken(projectId, prompt.id), auth.accessToken(projectId, prompt.id)],
          { concurrency: "unbounded" },
        ),
      ).toEqual(["private-access-2", "private-access-2"]);
      expect(
        (yield* settings.getSettings).projectIntegrations[projectId]?.supabase[prompt.id]?.branch
          ?.projectRef,
      ).toBe("development");
      const tokenRequests = fixture.requests.filter((request) => request.path.endsWith("/token"));
      expect(tokenRequests).toHaveLength(2);
      const exchange = new URLSearchParams(tokenRequests[0]?.body);
      expect(exchange.get("code")).toBe("private-code");
      expect(exchange.get("code_verifier")).toHaveLength(43);
      expect(tokenRequests[0]?.authorization).toBe(
        `Basic ${Buffer.from("public-client:private-client-secret").toString("base64")}`,
      );
      expect(new URLSearchParams(tokenRequests[1]?.body).get("refresh_token")).toBe(
        "private-refresh-1",
      );
      const reauthorization = yield* auth.start({
        projectId,
        redirectUri,
        connectionId: prompt.id,
      });
      yield* auth.complete(new URLSearchParams({ state: reauthorization.id, code: "new-code" }));
      yield* auth.wait({ projectId, id: reauthorization.id });
      const reconnected = (yield* settings.getSettings).projectIntegrations[projectId]!.supabase;
      expect(Object.keys(reconnected)).toEqual([prompt.id]);
      expect(reconnected[prompt.id]?.branch?.projectRef).toBe("development");
      expect(yield* auth.accessToken(projectId, prompt.id)).toBe("private-access-3");
      const removed = yield* auth.start({
        projectId,
        redirectUri,
        connectionId: prompt.id,
      });
      yield* settings.updateSettings({
        projectIntegrations: { [projectId]: { supabase: {} } },
      });
      expect(
        (yield* auth
          .complete(new URLSearchParams({ state: removed.id, code: "late-code" }))
          .pipe(Effect.flip)).code,
      ).toBe("connection_not_found");
      expect((yield* settings.getSettings).projectIntegrations[projectId]?.supabase).toEqual({});
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect.each(["cancel", "denied", "expired", "wrong-issuer", "invalid-callback"] as const)(
  "refuses an OAuth %s without saving credentials",
  (scenario) => {
    const fixture = setup();
    return Effect.gen(function* () {
      const auth = yield* Auth.ProjectIntegrationAuth;
      const settings = yield* Settings.ServerSettingsService;
      if (scenario === "invalid-callback") {
        expect(
          (yield* auth
            .start({ projectId, redirectUri: "https://example.test/other" })
            .pipe(Effect.flip)).code,
        ).toBe("invalid_selection");
        expect(fixture.requests).toEqual([]);
        return;
      }
      const prompt = yield* auth.start({ projectId, redirectUri });
      if (scenario === "cancel") yield* auth.cancel({ projectId, id: prompt.id });
      if (scenario === "expired") yield* TestClock.adjust("11 minutes");
      const result = yield* auth
        .complete(
          new URLSearchParams({
            state: prompt.id,
            code: "code",
            ...(scenario === "denied" ? { error: "access_denied" } : {}),
            ...(scenario === "wrong-issuer" ? { iss: "https://example.test" } : {}),
          }),
        )
        .pipe(Effect.flip);
      expect(result.code).toBe(
        scenario === "denied"
          ? "auth_cancelled"
          : scenario === "wrong-issuer"
            ? "credentials"
            : "auth_expired",
      );
      expect(fixture.requests.filter((request) => request.path.endsWith("/token"))).toEqual([]);
      expect((yield* settings.getSettings).projectIntegrations).toEqual({});
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect("does not save a cancelled session when the code exchange finishes afterwards", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const fixture = setup({
      beforeToken: Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      ),
    });
    yield* Effect.gen(function* () {
      const auth = yield* Auth.ProjectIntegrationAuth;
      const settings = yield* Settings.ServerSettingsService;
      const prompt = yield* auth.start({ projectId, redirectUri });
      const completing = yield* auth
        .complete(new URLSearchParams({ state: prompt.id, code: "code" }))
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* auth.cancel({ projectId, id: prompt.id });
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(completing)).toMatchObject({
        _tag: "Failure",
        failure: { code: "auth_cancelled" },
      });
      expect((yield* settings.getSettings).projectIntegrations).toEqual({});
    }).pipe(Effect.provide(fixture.layer));
  }),
);
