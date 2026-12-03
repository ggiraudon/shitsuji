import type { ActivityResponse, UsageDto } from '@shitsuji/shared';

/** The read-only F22 routes the Usage page uses (S67). */
export const USAGE_PATH = '/api/usage';
export const ACTIVITY_PATH = '/api/activity';

/** A usage or activity read that failed. */
export class UsageApiError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`The usage route ${path} answered HTTP ${status}`);
    this.name = 'UsageApiError';
    this.status = status;
  }
}

async function read(path: string, query: URLSearchParams): Promise<Response> {
  const response = await fetch(`${path}?${query.toString()}`, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!response.ok) throw new UsageApiError(path, response.status);
  return response;
}

/** Every model call since `since`, as `/api/usage` reports it. */
export async function fetchUsage(since: Date): Promise<UsageDto> {
  return (
    await read(USAGE_PATH, new URLSearchParams({ since: since.toISOString() }))
  ).json() as Promise<UsageDto>;
}

/** Tool receipts since `since`, newest first; `limit` is 1 to 500 on the API. */
export async function fetchActivity(since: Date, limit = 50): Promise<ActivityResponse> {
  const query = new URLSearchParams({ since: since.toISOString(), limit: String(limit) });
  return (await read(ACTIVITY_PATH, query)).json() as Promise<ActivityResponse>;
}

/** The first instant of the current calendar month in UTC, the budget's period. */
export function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Micro-dollars (or another currency's millionths) as a short money string. */
export function formatMoney(cost: { micros: number; currency: string } | null): string {
  if (!cost) return 'No price reported';
  const amount = cost.micros / 1_000_000;
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: cost.currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(amount);
}

/** The UTC day (`YYYY-MM-DD`) of an ISO timestamp. */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}
