/**
 * When did the money move? Providers return `Date`s or local-format strings, and
 * day/month order is not always knowable. Every plausible reading is returned so
 * a caller can reject only what is old under all of them.
 */
export function receiptDateReadings(data: unknown): number[] {
  const d = (data ?? {}) as Record<string, unknown>;
  const raw = d.paymentDate ?? d.transactionDate ?? d.date;
  const readings: number[] = [];
  const add = (year: number, month: number, day: number) => {
    // End of that day in UTC: time zones must never make a payment look older.
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31)
      readings.push(Date.UTC(year, month - 1, day, 23, 59, 59));
  };
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return [];
    const [y, m, day] = [raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate()];
    add(y, m, day);
    add(y, day, m); // a day-first string may already have been read month-first
  } else if (typeof raw === 'string') {
    const iso = raw.match(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    const local = raw.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/);
    if (iso) add(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    else if (local) {
      const year = local[3].length === 2 ? 2000 + Number(local[3]) : Number(local[3]);
      add(year, Number(local[2]), Number(local[1]));
      add(year, Number(local[1]), Number(local[2]));
    } else {
      const parsed = Date.parse(raw); // e.g. "5 March 2026"
      if (!Number.isNaN(parsed)) readings.push(parsed + 24 * 3600_000);
    }
  }
  return readings;
}

/** How far before the link's creation a payment may be dated. */
export const PAYMENT_DATE_GRACE_MS = 24 * 3600_000;

export function paidBeforeLink(data: unknown, linkCreatedAt: Date | null | undefined): boolean {
  const readings = receiptDateReadings(data);
  if (!linkCreatedAt || readings.length === 0) return false;
  return readings.every((at) => at < linkCreatedAt.getTime() - PAYMENT_DATE_GRACE_MS);
}
