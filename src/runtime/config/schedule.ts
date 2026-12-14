// TZ is the time zone of every schedule: the digest, the reminders and cron jobs. It is UTC when unset. Only an IANA name is accepted,
// because Node reads TZ as well and a POSIX rule would not be a zone that Intl can evaluate.
export function parseScheduleTimezone(env: NodeJS.ProcessEnv): string {
  const zone = (env.TZ || '').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch {
    throw new Error('TZ must be an IANA time zone such as Europe/Berlin');
  }
  return zone;
}
