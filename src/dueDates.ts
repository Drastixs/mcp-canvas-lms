const MS_PER_DAY = 1000 * 60 * 60;

export function daysUntilDue(dueAt: string, now: Date = new Date()): number {
  const diff = new Date(dueAt).getTime() - now.getTime();
  return Math.ceil(diff / MS_PER_DAY);
}

export function isOverdue(dueAt: string | null, now: Date = new Date()): boolean {
  if (!dueAt) return false;
  return daysUntilDue(dueAt, now) < 0;
}
