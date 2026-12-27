import * as Credentials from "./ProjectIntegrationCredentials.ts";
import { OAuthSession, OAuthTokens, encodeOAuthSession } from "./ProjectIntegrationCredentials.ts";
import {
  ProjectIntegrationsError,
  EMPTY_PROJECT_INTEGRATIONS,
  type ProjectIntegrationSignInInput,
  type ProjectIntegrationSignInPrompt,
  type ProjectIntegrationSignInSession,
} from "@t3tools/contracts/projectIntegrations";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as IntegrationStore from "./ProjectIntegrationStore.ts";
import * as ServerSettings from "../serverSettings.ts";

const CALLBACK_PATH = "/api/project-integrations/oauth/callback";
const RegisteredClient = Schema.Struct({ client_id: Schema.String, client_secret: Schema.String });
interface Pending {
  readonly projectId: ProjectId;
  readonly prompt: ProjectIntegrationSignInPrompt;
  readonly done: Deferred.Deferred<void, ProjectIntegrationsError>;
  readonly oauth: {
    readonly connectionId?: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly verifier: string;
    readonly redirectUri: string;
  };
  consumed: boolean;
}

export class ProjectIntegrationAuth extends Context.Service<
  ProjectIntegrationAuth,
  {
    readonly start: (
      input: ProjectIntegrationSignInInput,
    ) => Effect.Effect<ProjectIntegrationSignInPrompt, ProjectIntegrationsError>;
    readonly wait: (
      input: ProjectIntegrationSignInSession,
    ) => Effect.Effect<void, ProjectIntegrationsError>;
    readonly cancel: (
      input: ProjectIntegrationSignInSession,
    ) => Effect.Effect<void, ProjectIntegrationsError>;
    readonly complete: (query: URLSearchParams) => Effect.Effect<void, ProjectIntegrationsError>;
    readonly accessToken: (
      projectId: ProjectId,
      connectionId: string,
    ) => Effect.Effect<string, ProjectIntegrationsError>;
  }
>()("t3/project/ProjectIntegrationAuth") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* IntegrationStore.ProjectIntegrationStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const pending = new Map<string, Pending>();
  const credentials = yield* Credentials.ProjectIntegrationCredentials;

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
    client: { readonly clientId: string; readonly clientSecret: string },
  ) =>
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyUrlParams(values),
      HttpClientRequest.setHeader(
        "Authorization",
        `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
      ),
    );
  const saveSupabase = Effect.fn("ProjectIntegrationAuth.saveSupabase")(function* (
    projectId: ProjectId,
    connectionId: string,
    session: typeof OAuthSession.Type,
    reconnect: boolean,
  ) {
    const oauthSession = yield* encodeOAuthSession(session).pipe(
      Effect.mapError(() => new ProjectIntegrationsError({ code: "persistence" })),
    );
    yield* store.modify(projectId, (config) => {
      const existing = Object.hasOwn(config.supabase, connectionId)
        ? config.supabase[connectionId]
        : undefined;
      if (reconnect && !existing)
        return Effect.fail(new ProjectIntegrationsError({ code: "connection_not_found" }));
      return Effect.succeed({
        ...config,
        supabase: {
          ...config.supabase,
          [connectionId]: {
            label: existing?.label ?? `Supabase ${Object.keys(config.supabase).length + 1}`,
            accessToken: "",
            oauthSession,
            project: existing?.project ?? null,
            branch: existing?.branch ?? null,
          },
        },
      });
    });
  });
  const start = Effect.fn("ProjectIntegrationAuth.start")(function* (
    input: ProjectIntegrationSignInInput,
  ) {
    const { config } = yield* read(input.projectId);
    if (input.connectionId !== undefined && !Object.hasOwn(config.supabase, input.connectionId))
      return yield* new ProjectIntegrationsError({ code: "connection_not_found" });
    const now = yield* Clock.currentTimeMillis;
    for (const [id, entry] of pending)
      if (entry.prompt.expiresAt < now) {
        pending.delete(id);
        yield* Deferred.fail(entry.done, new ProjectIntegrationsError({ code: "auth_expired" }));
      }
    if (pending.size >= 20) return yield* new ProjectIntegrationsError({ code: "rate_limited" });
    const id = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
    const done = yield* Deferred.make<void, ProjectIntegrationsError>();
    const redirect = yield* Effect.try({
      try: () => new URL(input.redirectUri),
      catch: () => new ProjectIntegrationsError({ code: "invalid_selection" }),
    });
    if (
      !["http:", "https:"].includes(redirect.protocol) ||
      redirect.username ||
      redirect.password ||
      !redirect.pathname.endsWith(CALLBACK_PATH) ||
      redirect.search ||
      redirect.hash
    )
      return yield* new ProjectIntegrationsError({ code: "invalid_selection" });
    const verifier = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
    const challenge = Buffer.from(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
    ).toString("base64url");
    const client = yield* request(
      HttpClientRequest.post("https://api.supabase.com/platform/oauth/apps/register").pipe(
        HttpClientRequest.bodyJsonUnsafe({
          client_name: "T3 Code",
          redirect_uris: [redirect.href],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "client_secret_basic",
          scope: "organizations:read projects:read environment:read database:read database:write",
        }),
      ),
      RegisteredClient,
    );
    const url = new URL("https://api.supabase.com/v1/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect.href,
      response_type: "code",
      state: id,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const prompt = { id, url: url.href, expiresAt: now + 600_000 };
    pending.set(id, {
      projectId: input.projectId,
      prompt,
      done,
      consumed: false,
      oauth: {
        ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        clientId: client.client_id,
        clientSecret: client.client_secret,
        verifier,
        redirectUri: redirect.href,
      },
    });
    return prompt;
  });

  const complete = Effect.fn("ProjectIntegrationAuth.complete")(function* (query: URLSearchParams) {
    const entry = pending.get(query.get("state") ?? "");
    if (!entry || entry.consumed || entry.prompt.expiresAt < (yield* Clock.currentTimeMillis))
      return yield* new ProjectIntegrationsError({ code: "auth_expired" });
    entry.consumed = true;
    const result = yield* Effect.result(
      Effect.gen(function* () {
        if (query.has("error"))
          return yield* new ProjectIntegrationsError({ code: "auth_cancelled" });
        const code = query.get("code");
        if (!code || (query.has("iss") && query.get("iss") !== "https://api.supabase.com"))
          return yield* new ProjectIntegrationsError({ code: "credentials" });
        const oauth = entry.oauth;
        const tokens = yield* request(
          postForm(
            "https://api.supabase.com/v1/oauth/token",
            {
              grant_type: "authorization_code",
              code,
              redirect_uri: oauth.redirectUri,
              code_verifier: oauth.verifier,
            },
            oauth,
          ),
          OAuthTokens,
        );
        if (pending.get(entry.prompt.id) !== entry)
          return yield* new ProjectIntegrationsError({ code: "auth_cancelled" });
        yield* saveSupabase(
          entry.projectId,
          oauth.connectionId ?? entry.prompt.id,
          {
            provider: "supabase",
            clientId: oauth.clientId,
            clientSecret: oauth.clientSecret,
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token ?? "",
            expiresAt: (yield* Clock.currentTimeMillis) + (tokens.expires_in ?? 3600) * 1000,
          },
          oauth.connectionId !== undefined,
        );
      }),
    );
    if (result._tag === "Failure") {
      yield* Deferred.fail(entry.done, result.failure);
      return yield* result.failure;
    }
    yield* Deferred.succeed(entry.done, undefined);
  });
  const sessionFor = (input: ProjectIntegrationSignInSession) => {
    const entry = pending.get(input.id);
    return entry?.projectId === input.projectId
      ? Effect.succeed(entry)
      : Effect.fail(new ProjectIntegrationsError({ code: "auth_expired" }));
  };
  const wait = Effect.fn("ProjectIntegrationAuth.wait")(function* (
    input: ProjectIntegrationSignInSession,
  ) {
    const entry = yield* sessionFor(input);
    yield* Deferred.await(entry.done).pipe(
      Effect.timeout("10 minutes"),
      Effect.catchTags({
        TimeoutError: () => Effect.fail(new ProjectIntegrationsError({ code: "auth_expired" })),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(input.id))),
    );
  });
  const cancel = Effect.fn("ProjectIntegrationAuth.cancel")(function* (
    input: ProjectIntegrationSignInSession,
  ) {
    const entry = yield* sessionFor(input);
    pending.delete(input.id);
    entry.consumed = true;
    yield* Deferred.fail(entry.done, new ProjectIntegrationsError({ code: "auth_cancelled" }));
  });
  return ProjectIntegrationAuth.of({
    start,
    complete,
    wait,
    cancel,
    accessToken: credentials.accessToken,
  });
});

export const layer = Layer.effect(ProjectIntegrationAuth, make);
export const layerCallback = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* ProjectIntegrationAuth;
    return HttpRouter.add(
      "GET",
      CALLBACK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const result = yield* auth
          .complete(new URL(request.url, "http://localhost").searchParams)
          .pipe(Effect.result);
        const message =
          result._tag === "Success"
            ? "Connected. You can return to T3 Code and close this page."
            : result.failure.message;
        return HttpServerResponse.text(message, {
          status: result._tag === "Success" ? 200 : 400,
          headers: {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
          },
        });
      }),
    );
  }),
);
