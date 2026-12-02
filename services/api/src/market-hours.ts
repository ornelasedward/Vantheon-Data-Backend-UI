const nyDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
const nyClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const nyWall = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const DAY_MS = 86_400_000;

// The New York calendar date of an instant, 'YYYY-MM-DD'.
export function nyDate(at: Date | number): string {
  return nyDay.format(at);
}

// A 'YYYY-MM-DD' date moved by n calendar days.
export function addDays(date: string, n: number): string {
  return new Date(Date.parse(date) + n * DAY_MS).toISOString().slice(0, 10);
}

// Whether from..to (inclusive, 'YYYY-MM-DD') holds a Monday-Friday. No holiday calendar.
export function hasWeekday(from: string, to: string): boolean {
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const weekday = new Date(d).getUTCDay();
    if (weekday !== 0 && weekday !== 6) return true;
  }
  return false;
}

// Regular session, weekdays 09:30-16:00 New York. No holiday calendar.
export function isMarketOpen(at: Date): boolean {
  const parts = Object.fromEntries(nyClock.formatToParts(at).map((p) => [p.type, p.value]));
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

// 09:30 New York on a calendar date, as a UTC instant. The offset is read at 09:30 UTC that day,
// which is after the 02:00 DST switch in both directions, so it is the offset in force at 09:30 local.
function openOn(year: number, month: number, day: number): number {
  const guess = Date.UTC(year, month, day, 9, 30);
  const p = Object.fromEntries(nyWall.formatToParts(guess).map((x) => [x.type, Number(x.value)]));
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return guess + (guess - wall);
}

// The next weekday 09:30 New York strictly after `at`. No holiday calendar.
export function nextMarketOpen(at: Date): Date {
  const [year, month, day] = nyDay.format(at).split('-').map(Number);
  for (let i = 0; ; i++) {
    const date = new Date(Date.UTC(year, month - 1, day) + i * DAY_MS);
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const open = openOn(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    if (open > at.getTime()) return new Date(open);
  }
}
