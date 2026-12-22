/**
 * Write a window bound so that stored times can be compared with it as text:
 * UTC with milliseconds. Stored times are `…:50Z` or `…:50.364Z`, and `.` sorts before
 * `Z`, so `…:50.000Z` stands before every row of its second while `…:50Z` stands
 * after them. A value that is no date, or lies outside four-digit years, is
 * passed on as it is.
 */
export function windowBound(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  const iso = new Date(time).toISOString();
  return /^\d{4}-/.test(iso) ? iso : value;
}
