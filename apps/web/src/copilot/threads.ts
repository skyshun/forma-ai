import { type CopilotThread } from '@forma-ai/schema';

export const LEGACY_COPILOT_STORAGE_PREFIX = 'forma.copilot.threads.v1:';

export type DateGroupKey = 'pinned' | 'today' | 'yesterday' | 'last7days' | 'older';

export interface ThreadDateGroup {
  key: DateGroupKey;
  label: string;
  items: CopilotThread[];
}

const GROUP_LABELS: Record<DateGroupKey, string> = {
  pinned: '已置顶',
  today: '今天',
  yesterday: '昨天',
  last7days: '近七天',
  older: '更早',
};

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Group threads into 已置顶 (if pinned) followed by non-overlapping local date buckets:
 * 今天、昨天、近七天、更早.
 */
export function groupThreadsByDate(
  threads: readonly CopilotThread[],
  now: Date = new Date(),
): ThreadDateGroup[] {
  const todayStart = startOfLocalDay(now);
  const yesterdayStart = todayStart - 86_400_000;
  const last7Start = todayStart - 6 * 86_400_000;

  const buckets: Record<DateGroupKey, CopilotThread[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    last7days: [],
    older: [],
  };

  for (const item of threads) {
    if (item.pinned) {
      buckets.pinned.push(item);
      continue;
    }
    const ts = Date.parse(item.lastActiveAt || item.updatedAt || item.createdAt);
    if (!Number.isFinite(ts)) {
      buckets.older.push(item);
      continue;
    }
    const dayStart = startOfLocalDay(new Date(ts));
    if (dayStart >= todayStart) {
      buckets.today.push(item);
    } else if (dayStart >= yesterdayStart) {
      buckets.yesterday.push(item);
    } else if (dayStart >= last7Start) {
      buckets.last7days.push(item);
    } else {
      buckets.older.push(item);
    }
  }

  const order: DateGroupKey[] = ['pinned', 'today', 'yesterday', 'last7days', 'older'];
  return order
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: GROUP_LABELS[key], items: buckets[key] }));
}

/**
 * Detect and remove ONLY legacy Forma Copilot localStorage keys (`forma.copilot.threads.v1:*`).
 * Never touches unrelated browser storage keys and never uploads legacy content to the server (H10).
 */
export function clearLegacyCopilotStorage(): number {
  if (typeof window === 'undefined' || !window.localStorage) return 0;
  let removed = 0;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(LEGACY_COPILOT_STORAGE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
      removed++;
    }
  } catch {
    // Ignore storage access errors.
  }
  return removed;
}
