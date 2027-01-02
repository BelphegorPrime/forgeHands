// The server secrets of the process: values ForgeHands reads for its own use (the forge webhook, OpenHands, the status and control
// bearers, the Epic, priority and audit anchor credentials, the release key and the notification credentials). An agent that received one could use it
// against ForgeHands itself, so AGENT_SECRETS may not name them. FORGE_TOKEN is absent on purpose: it is the worker's own forge credential,
// which AGENT_SECRETS hands over by design (see the README).
export const SERVER_SECRET_NAMES = [
  'CONTROL_TOKEN',
  'STATUS_TOKEN',
  'FORGE_WEBHOOK_SECRET',
  'FORGEJO_WEBHOOK_SECRET',
  'OPENHANDS_API_KEY',
  'OPENHANDS_WEBHOOK_SECRET',
  'PRIORITY_CONTROL_FORGE_TOKEN',
  'EPIC_REVIEWER_METADATA_TOKEN',
  'AUDIT_ANCHOR_TOKEN',
  'GITLAB_RELEASE_PREPARATION_KEY',
  'SMTP_PASSWORD',
  'SMTP_USER',
  'NOTIFY_WEBHOOK_AUTH',
] as const;

const serverSecrets: ReadonlySet<string> = new Set<string>(SERVER_SECRET_NAMES);

// Stops the start at the first AGENT_SECRETS name that is a server secret. Only the name is in the message, never a value.
export function assertAgentSecretsNameNoServerSecret(names: readonly string[]): void {
  for (const name of names) {
    if (serverSecrets.has(name))
      throw new Error(
        'AGENT_SECRETS must not name ' +
          name +
          ': it is a ForgeHands server secret, and the agents must never receive it (see docs/UPGRADING.md)',
      );
  }
}
