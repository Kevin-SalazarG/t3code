import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ProjectIntegrationSignInPrompt } from "@t3tools/contracts/projectIntegrations";
import { supabaseIcon } from "@t3tools/client-runtime/state/project-integrations";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { useRef, useState } from "react";
import { Alert, Linking, Platform } from "react-native";
import { projectIntegrations } from "../../state/project-integrations";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SourceControlIcon } from "../projects/SourceControlIcon";
import { SettingsRow } from "./components/SettingsRow";

const failureMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Sign-in did not complete.";

export function IntegrationMark() {
  return (
    <SourceControlIcon
      icon={supabaseIcon}
      size={Platform.OS === "android" ? 24 : 20}
      colorClassName="accent-icon"
    />
  );
}

const openUrl = (url: string) => void Linking.openURL(url).catch(() => undefined);

export function ProjectIntegrationSignInRow({
  environmentId,
  projectId,
  connectionId,
  label,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly connectionId?: string;
  readonly label: string;
  readonly disabled: boolean;
}) {
  const connection = usePreparedConnection(environmentId);
  const baseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const allowed = useAtomValue(projectIntegrations.signIn.permissionAtom(environmentId));
  const start = useAtomCommand(projectIntegrations.signIn, { reportFailure: false });
  const wait = useAtomCommand(projectIntegrations.waitForSignIn, { reportFailure: false });
  const cancel = useAtomCommand(projectIntegrations.cancelSignIn, { reportFailure: false });
  // The attempt a pending `wait` belongs to; a cancel or a newer attempt makes its outcome stale.
  const attempt = useRef<ProjectIntegrationSignInPrompt | null>(null);
  const [pending, setPending] = useState<ProjectIntegrationSignInPrompt | "starting" | null>(null);

  const showPrompt = (prompt: ProjectIntegrationSignInPrompt) =>
    Alert.alert("Sign in with Supabase", "Finish signing in to Supabase in your browser.", [
      {
        text: "Cancel",
        style: "cancel",
        onPress: () => {
          attempt.current = null;
          setPending(null);
          void cancel({ environmentId, input: { projectId, id: prompt.id } });
        },
      },
      { text: "Open Supabase", onPress: () => openUrl(prompt.url) },
    ]);

  const signIn = async () => {
    if (!baseUrl) return;
    setPending("starting");
    const started = await start({
      environmentId,
      input: {
        projectId,
        ...(connectionId === undefined ? {} : { connectionId }),
        redirectUri: new URL(
          "api/project-integrations/oauth/callback",
          baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
        ).href,
      },
    });
    if (started._tag === "Failure") {
      setPending(null);
      Alert.alert("Could not start the sign-in", failureMessage(squashAtomCommandFailure(started)));
      return;
    }
    const prompt = started.value;
    attempt.current = prompt;
    setPending(prompt);
    openUrl(prompt.url);
    const finished = await wait({ environmentId, input: { projectId, id: prompt.id } });
    if (attempt.current !== prompt) return;
    attempt.current = null;
    setPending(null);
    if (finished._tag === "Failure") {
      Alert.alert("Sign-in did not finish", failureMessage(squashAtomCommandFailure(finished)));
    }
  };

  return (
    <SettingsRow
      icon="person.crop.circle"
      leading={<IntegrationMark />}
      label={label}
      value={
        pending === "starting"
          ? "Starting…"
          : pending !== null
            ? "Waiting…"
            : connectionId === undefined
              ? "Sign in"
              : "Reconnect"
      }
      disabled={disabled || !allowed || !baseUrl}
      onPress={() => {
        if (pending === null) void signIn();
        else if (pending !== "starting") showPrompt(pending);
      }}
    />
  );
}
