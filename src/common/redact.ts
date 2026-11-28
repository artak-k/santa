/** Replaces every occurrence of a secret (bot token, API keys) so it can never reach a log line. */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined> = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join('[REDACTED]');
  // Telegram bot tokens look like 123456789:AAH... and appear inside Bot API URLs.
  return out.replace(/(?<![0-9])\d{6,12}:[A-Za-z0-9_-]{30,}/g, '[REDACTED]').replace(/\bsk[_-][A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
}
