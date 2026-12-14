// A five-field cron expression (minute, hour, day of month, month, day of week), evaluated in one IANA time zone. Day fields follow the
// classic cron rule: when both are restricted a day matches if either matches, and when one is `*` the other decides. A local time that
// does not exist (the spring-forward gap) never fires; a repeated local time fires once, at its first occurrence.

export interface CronSchedule {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

const MAX_LENGTH = 100;
const MINUTE = 60_000;
const DAY = 86_400_000;
// The longest gap between two matches is about 28 years (Feb 29 on one weekday), so 400 years cover every expression.
const MAX_DAYS = 146_097;
const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

type FieldSpec = { name: string; min: number; max: number; names?: string[]; nameOffset?: number };
const FIELDS: readonly FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, nameOffset: 1 },
  { name: 'day of week', min: 0, max: 7, names: DAY_NAMES },
];

function numberOf(token: string, spec: FieldSpec): number {
  const named = spec.names?.indexOf(token.toLowerCase());
  if (named !== undefined && named !== -1) return named + (spec.nameOffset ?? 0);
  if (!/^\d+$/.test(token)) throw new Error(`cron ${spec.name} "${token}" is not a number or a name`);
  return Number(token);
}

function parseField(text: string, spec: FieldSpec): { values: number[]; restricted: boolean } {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range, step, extra] = part.split('/');
    if (extra !== undefined || part === '') throw new Error(`cron ${spec.name} "${text}" is not valid`);
    let from: number;
    let to: number;
    if (range === '*') {
      from = spec.min;
      to = spec.max;
    } else if (range.includes('-')) {
      const [start, end, more] = range.split('-');
      if (more !== undefined) throw new Error(`cron ${spec.name} "${text}" is not valid`);
      from = numberOf(start, spec);
      to = numberOf(end, spec);
    } else {
      from = numberOf(range, spec);
      to = step === undefined ? from : spec.max;
    }
    const increment = step === undefined ? 1 : Number(step);
    if (step !== undefined && (!/^\d+$/.test(step) || increment < 1))
      throw new Error(`cron ${spec.name} step "${step}" must be a positive whole number`);
    if (from < spec.min || to > spec.max || from > to)
      throw new Error(`cron ${spec.name} "${text}" must be between ${spec.min} and ${spec.max}`);
    for (let value = from; value <= to; value += increment) values.add(value);
  }
  return { values: [...values].sort((a, b) => a - b), restricted: !text.startsWith('*') };
}

export function parseCron(expression: string): CronSchedule {
  const text = expression.trim();
  if (text.length > MAX_LENGTH) throw new Error(`cron expression is longer than ${MAX_LENGTH} characters`);
  const expanded = MACROS[text.toLowerCase()] ?? text;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5)
    throw new Error('cron expression needs five fields: minute hour day-of-month month day-of-week');
  const [minute, hour, dom, month, dow] = fields.map((field, index) => parseField(field, FIELDS[index]));
  // Sunday is 0 and 7; both mean the same day.
  const daysOfWeek = [...new Set(dow.values.map((day) => day % 7))].sort((a, b) => a - b);
  return {
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek,
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

// The wall-clock time of an instant in the zone, as if it were UTC.
function wallOf(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
  );
}

// The instant at which a zone shows this wall-clock time, or null when the zone never shows it (the gap). A repeated time gives its earlier instant.
function instantOf(wall: number, timeZone: string): number | null {
  const candidates = [wall - DAY, wall + DAY]
    .map((near) => wall - (wallOf(near, timeZone) - near))
    .filter((instant) => wallOf(instant, timeZone) === wall);
  return candidates.length ? Math.min(...candidates) : null;
}

function dayMatches(schedule: CronSchedule, day: Date): boolean {
  if (!schedule.months.includes(day.getUTCMonth() + 1)) return false;
  const domHit = schedule.daysOfMonth.includes(day.getUTCDate());
  const dowHit = schedule.daysOfWeek.includes(day.getUTCDay());
  if (schedule.domRestricted && schedule.dowRestricted) return domHit || dowHit;
  return (!schedule.domRestricted || domHit) && (!schedule.dowRestricted || dowHit);
}

/** The first run strictly after `after`, in `timeZone`, or null when the expression never matches. */
export function nextCronRun(schedule: CronSchedule, after: Date, timeZone: string): Date | null {
  const floor = Math.floor(after.getTime() / MINUTE) * MINUTE;
  const earliest = floor + MINUTE;
  const startDay = Math.floor(wallOf(earliest, timeZone) / DAY);
  for (let offset = 0; offset < MAX_DAYS; offset++) {
    const day = startDay + offset;
    const date = new Date(day * DAY);
    if (!dayMatches(schedule, date)) continue;
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        const instant = instantOf(day * DAY + hour * 60 * MINUTE + minute * MINUTE, timeZone);
        if (instant !== null && instant >= earliest) return new Date(instant);
      }
    }
  }
  return null;
}
