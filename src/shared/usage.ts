// @tag:app-usage

/** One app's total on one day on one device, as the sync server keeps it. */
export interface UsageItem { day: number, deviceId: string, packageName: string, ms: number }

/** Which days of a period count: every day, Monday to Friday, or Saturday and Sunday — TimeLimit knows no holidays. */
export type DayKind = 'all' | 'weekdays' | 'weekend'

/** Monday is 0, as `localTime().dayOfWeek`; day 0 of the epoch was a Thursday. */
export const weekdayOf = (dayOfEpoch: number): number => (dayOfEpoch + 3) % 7

const counts = (kind: DayKind, day: number): boolean => kind === 'all' || (weekdayOf(day) >= 5) === (kind === 'weekend')

export interface DaySums<T> {
  days: Array<{ day: number, ms: number }>
  totalMs: number
  /** The items the days were summed from: a breakdown of them by anything adds up to `totalMs`. */
  items: T[]
}

/**
 * The one way time is summed over days: the days of `fromDay..toDay` that `kind` lets through, each
 * with its total, and the items behind them. The total of a period and its bars never disagree,
 * because a breakdown is taken from the same `items`.
 */
export function sumByDay<T extends UsageItem> (items: T[], { fromDay, toDay, kind = 'all' }: { fromDay: number, toDay: number, kind?: DayKind }): DaySums<T> {
  const chosen = items.filter((item) => item.day >= fromDay && item.day <= toDay && item.ms > 0 && counts(kind, item.day))
  const days = Array.from({ length: Math.max(toDay - fromDay + 1, 0) }, (_, index) => fromDay + index)
    .filter((day) => counts(kind, day))
    .map((day) => ({ day, ms: 0 }))
  const byDay = new Map(days.map((item) => [item.day, item]))
  for (const item of chosen) byDay.get(item.day)!.ms += item.ms
  return { days, totalMs: chosen.reduce((sum, item) => sum + item.ms, 0), items: chosen }
}

/** Time per key, the longest first. */
export function sumBy<T extends UsageItem, K> (items: T[], key: (item: T) => K): Array<{ key: K, ms: number }> {
  const sums = new Map<K, number>()
  for (const item of items) sums.set(key(item), (sums.get(key(item)) ?? 0) + item.ms)
  return [...sums].map(([found, ms]) => ({ key: found, ms })).sort((a, b) => b.ms - a.ms)
}
