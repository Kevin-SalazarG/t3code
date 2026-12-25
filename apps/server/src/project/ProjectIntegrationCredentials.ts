import {
  EMPTY_PROJECT_INTEGRATIONS,
  ProjectIntegrationsError,
} from "@t3tools/contracts/projectIntegrations";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IntegrationStore from "./ProjectIntegrationStore.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
export const OAuthSession = Schema.Struct({
  provider: Schema.Literals(["supabase", "github"]),
  clientId: Schema.String,
  clientSecret: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
});
const OAuthSessionJson = Schema.fromJsonString(OAuthSession);
export const OAuthTokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Number),
});
export const encodeOAuthSession = Schema.encodeEffect(OAuthSessionJson);
const decodeOAuthSession = Schema.decodeEffect(OAuthSessionJson);
export class ProjectIntegrationCredentials extends Context.Service<
  ProjectIntegrationCredentials,
  {
    readonly accessToken: (
      projectId: ProjectId,
      provider: "supabase" | "github",
      connectionId?: string,
    ) => Effect.Effect<string, ProjectIntegrationsError>;
  }
>()("t3/project/ProjectIntegrationCredentials") {}
const make = Effect.gen(function* () {
  const store = yield* IntegrationStore.ProjectIntegrationStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const refreshLock = yield* KeyedLock.make<string>();
  const read = Effect.fn("ProjectIntegrationAuth.read")(function* (projectId: ProjectId) {
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
    if (Option.isNone(project))
      return yield* new ProjectIntegrationsError({ code: "project_not_found" });
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
    );
    return {
      project: project.value,
      settings: current,
      config: current.projectIntegrations[projectId] ?? EMPTY_PROJECT_INTEGRATIONS,
    };
  });
  const request = Effect.fn("ProjectIntegrationAuth.request")(
    function* <S extends Schema.Top>(request: HttpClientRequest.HttpClientRequest, schema: S) {
      const response = yield* http
        .execute(request)
        .pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "unavailable" })));
      if (response.status < 200 || response.status >= 300)
        return yield* new ProjectIntegrationsError({
          code: response.status === 429 ? "rate_limited" : "credentials",
        });
      const body = yield* response.json.pipe(
        Effect.mapError(() => new ProjectIntegrationsError({ code: "invalid_response" })),
      );
      return yield* Schema.decodeEffect(schema)(body).pipe(
        Effect.mapError(() => new ProjectIntegrationsError({ code: "invalid_response" })),
      );
    },
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.withTracerEnabled(false),
    Effect.timeout("15 seconds"),
    Effect.catchTags({
      TimeoutError: () => Effect.fail(new ProjectIntegrationsError({ code: "unavailable" })),
    }),
  );
  const postForm = (
    url: string,
    values: Record<string, string>,
    client?: { readonly clientId: string; readonly clientSecret: string },
  ) => {
    const request = HttpClientRequest.post(url).pipe(HttpClientRequest.bodyUrlParams(values));
    return client
      ? request.pipe(
          HttpClientRequest.setHeader(
            "Authorization",
            `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
          ),
        )
      : request;
  };
  const accessToken = Effect.fn("ProjectIntegrationAuth.accessToken")(function (
    projectId: ProjectId,
    provider: "supabase" | "github",
    connectionId?: string,
  ) {
    return refreshLock.withLock(
      `${projectId}:${provider}:${connectionId ?? ""}`,
      Effect.gen(function* () {
        const { config } = yield* read(projectId);
        const connection =
          provider === "github" ? config.github : config.supabase[connectionId ?? ""];
        if (!connection)
          return yield* new ProjectIntegrationsError({ code: "connection_not_found" });
        const resolve = (value: SettingsSecretValue) =>
          requireSettingsSecret(secrets, value).pipe(
            Effect.mapError(() => new ProjectIntegrationsError({ code: "credentials" })),
          );
        if (connection.oauthSession === undefined) return yield* resolve(connection.accessToken);
        const encoded = yield* resolve(connection.oauthSession);
        const session = yield* decodeOAuthSession(encoded).pipe(
          Effect.mapError(() => new ProjectIntegrationsError({ code: "credentials" })),
        );
        const now = yield* Clock.currentTimeMillis;
        if (session.provider !== provider)
          return yield* new ProjectIntegrationsError({ code: "credentials" });
        if (session.expiresAt > now + 60_000) return session.accessToken;
        if (!session.refreshToken)
          return yield* new ProjectIntegrationsError({ code: "credentials" });
        const url =
          provider === "supabase"
            ? "https://api.supabase.com/v1/oauth/token"
            : "https://github.com/login/oauth/access_token";
        const tokens = yield* request(
          postForm(
            url,
            {
              grant_type: "refresh_token",
              refresh_token: session.refreshToken,
              ...(provider === "github" ? { client_id: session.clientId } : {}),
            },
            provider === "supabase" ? session : undefined,
          ).pipe(HttpClientRequest.setHeader("Accept", "application/json")),
          OAuthTokens,
        );
        const oauthSession = yield* encodeOAuthSession({
          ...session,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token ?? session.refreshToken,
          expiresAt: now + (tokens.expires_in ?? 3600) * 1000,
        }).pipe(Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })));
        yield* store.modify(projectId, (latest) =>
          Effect.gen(function* () {
            const current =
              provider === "github" ? latest.github : latest.supabase[connectionId ?? ""];
            if (!current?.oauthSession || (yield* resolve(current.oauthSession)) !== encoded)
              return yield* new ProjectIntegrationsError({ code: "credentials" });
            return provider === "github"
              ? { ...latest, github: { ...latest.github!, oauthSession } }
              : {
                  ...latest,
                  supabase: {
                    ...latest.supabase,
                    [connectionId!]: { ...latest.supabase[connectionId!]!, oauthSession },
                  },
                };
          }),
        );
        return tokens.access_token;
      }),
    );
  });
  return ProjectIntegrationCredentials.of({ accessToken });
});
export const layer = Layer.effect(ProjectIntegrationCredentials, make);
