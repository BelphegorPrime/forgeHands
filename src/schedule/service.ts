import { type CronSchedule, nextCronRun, parseCron } from './cron.ts';

// One place that knows the zone of every schedule (TZ), so that a job asks for its next run without passing the zone around.
export interface ScheduleService {
  /** The IANA zone every schedule is evaluated in. */
  readonly timezone: string;
  /** Parses a five-field expression or a macro such as @daily. Throws with a message that names the field. */
  parse(expression: string): CronSchedule;
  /** The first run strictly after `after`, or null when the expression never matches. */
  nextRun(schedule: CronSchedule, after: Date): Date | null;
  /** Due when no run is recorded, or when the first time after the last run has come (ms). A missed time runs once. */
  due(schedule: CronSchedule, lastRun: number | undefined, now: number): boolean;
}

export function createScheduleService(timezone: string): ScheduleService {
  return Object.freeze({
    timezone,
    parse: (expression: string) => parseCron(expression),
    nextRun: (schedule: CronSchedule, after: Date) => nextCronRun(schedule, after, timezone),
    due(schedule: CronSchedule, lastRun: number | undefined, now: number): boolean {
      if (lastRun === undefined) return true;
      const next = nextCronRun(schedule, new Date(lastRun), timezone);
      return next !== null && next.getTime() <= now;
    },
  });
}
