import { useEffect, useMemo, useState } from 'react';
import type { ActivityReceiptDto, ActivityResponse, UsageDto, UsageRowDto } from '@shitsuji/shared';
import {
  dayOf,
  fetchActivity,
  fetchUsage,
  formatMoney,
  startOfMonthUtc,
  UsageApiError,
} from '../api/usage';

interface DayTotal {
  day: string;
  calls: number;
  cost: { micros: number; currency: string } | null;
}

interface PurposeTotal {
  purpose: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost: { micros: number; currency: string } | null;
}

/** Sums the priced rows of one currency, like `/api/usage` does for its total. */
function sumCosts(rows: readonly UsageRowDto[]): { micros: number; currency: string } | null {
  const priced = rows.filter((row) => row.cost);
  if (priced.length === 0) return null;
  const currency = priced[0]!.cost!.currency;
  const micros = priced
    .filter((row) => row.cost!.currency === currency)
    .reduce((total, row) => total + row.cost!.micros, 0);
  return { micros, currency };
}

function byDay(rows: readonly UsageRowDto[]): DayTotal[] {
  const days = new Map<string, UsageRowDto[]>();
  for (const row of rows) {
    const day = dayOf(row.at);
    const bucket = days.get(day);
    if (bucket) bucket.push(row);
    else days.set(day, [row]);
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([day, dayRows]) => ({ day, calls: dayRows.length, cost: sumCosts(dayRows) }));
}

function byPurpose(rows: readonly UsageRowDto[]): PurposeTotal[] {
  const purposes = new Map<string, UsageRowDto[]>();
  for (const row of rows) {
    const purpose = row.purpose ?? 'unspecified';
    const bucket = purposes.get(purpose);
    if (bucket) bucket.push(row);
    else purposes.set(purpose, [row]);
  }
  return [...purposes.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([purpose, purposeRows]) => ({
      purpose,
      calls: purposeRows.length,
      inputTokens: purposeRows.reduce((total, row) => total + row.inputTokens, 0),
      outputTokens: purposeRows.reduce((total, row) => total + row.outputTokens, 0),
      cost: sumCosts(purposeRows),
    }));
}

function describeFailure(error: unknown): string {
  if (error instanceof UsageApiError) {
    if (error.status === 401) return 'Your session ended. Sign in again to see usage.';
    return `Usage is not available (HTTP ${error.status}). Try again.`;
  }
  return 'Shitsuji is not reachable. Check that it is running, then try again.';
}

function Receipt({ receipt }: { receipt: ActivityReceiptDto }) {
  return (
    <li className="receipt">
      <p className="receipt-line">
        <strong>{receipt.tool}</strong> <span className="receipt-outcome">{receipt.outcome}</span>
        {receipt.target ? <span className="receipt-target"> · {receipt.target}</span> : null}
      </p>
      <p className="receipt-meta">
        <time dateTime={receipt.at}>{receipt.at}</time>
        {receipt.durationMs !== undefined ? ` · ${Math.round(receipt.durationMs)} ms` : ''}
        {receipt.allowedBy ? ` · allowed by ${receipt.allowedBy.kind}` : ''}
      </p>
      {receipt.deniedBecause ? (
        <p className="receipt-denied">Refused: {receipt.deniedBecause}</p>
      ) : null}
    </li>
  );
}

/**
 * Usage (S67): this month's spend from `/api/usage`, grouped by day and by purpose as the rows
 * arrive, and the newest tool receipts from `/api/activity`. It invents no fields: a row without a
 * price is counted as unpriced, and a currency other than the first is left out of the total.
 */
export function UsagePage() {
  const [usage, setUsage] = useState<UsageDto | null>(null);
  const [activity, setActivity] = useState<ActivityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const monthStart = useMemo(() => startOfMonthUtc(new Date()), []);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    Promise.all([fetchUsage(monthStart), fetchActivity(monthStart, 50)])
      .then(([nextUsage, nextActivity]) => {
        if (cancelled) return;
        setUsage(nextUsage);
        setActivity(nextActivity);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(describeFailure(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [monthStart]);

  const days = useMemo(() => (usage ? byDay(usage.rows) : []), [usage]);
  const purposes = useMemo(() => (usage ? byPurpose(usage.rows) : []), [usage]);
  const receipts = activity?.receipts ?? [];

  return (
    <section className="page-section usage-page" aria-labelledby="usage-title">
      <h1 id="usage-title">Usage</h1>
      <p className="lede">
        This month&rsquo;s spend by day and purpose, and the agent&rsquo;s recent actions with their
        receipts.
      </p>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}

      {!usage && !error ? <p role="status">Loading usage…</p> : null}

      {usage ? (
        <>
          <section className="usage-summary" aria-label="This month">
            <p className="usage-label">Spend since {usage.since.slice(0, 10)}</p>
            <p className="usage-total">{formatMoney(usage.cost)}</p>
            <p className="usage-detail">
              {usage.calls} model {usage.calls === 1 ? 'call' : 'calls'} ·{' '}
              {usage.inputTokens.toLocaleString()} in · {usage.outputTokens.toLocaleString()} out
            </p>
          </section>

          <div className="usage-columns">
            <section aria-labelledby="usage-day-title">
              <h2 id="usage-day-title">By day</h2>
              {days.length === 0 ? (
                <p className="hint">No model calls yet this month.</p>
              ) : (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th scope="col">Day</th>
                      <th scope="col">Calls</th>
                      <th scope="col">Spend</th>
                    </tr>
                  </thead>
                  <tbody>
                    {days.map((day) => (
                      <tr key={day.day}>
                        <td>
                          <time dateTime={day.day}>{day.day}</time>
                        </td>
                        <td>{day.calls}</td>
                        <td>{formatMoney(day.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            <section aria-labelledby="usage-purpose-title">
              <h2 id="usage-purpose-title">By purpose</h2>
              {purposes.length === 0 ? (
                <p className="hint">No model calls yet this month.</p>
              ) : (
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th scope="col">Purpose</th>
                      <th scope="col">Calls</th>
                      <th scope="col">Tokens</th>
                      <th scope="col">Spend</th>
                    </tr>
                  </thead>
                  <tbody>
                    {purposes.map((purpose) => (
                      <tr key={purpose.purpose}>
                        <td>{purpose.purpose}</td>
                        <td>{purpose.calls}</td>
                        <td>{(purpose.inputTokens + purpose.outputTokens).toLocaleString()}</td>
                        <td>{formatMoney(purpose.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </div>
        </>
      ) : null}

      <section className="activity" aria-labelledby="usage-activity-title">
        <h2 id="usage-activity-title">Recent actions</h2>
        {activity === null && !error ? <p role="status">Loading actions…</p> : null}
        {activity !== null && receipts.length === 0 ? (
          <p className="hint">No tool calls yet this month.</p>
        ) : null}
        {receipts.length > 0 ? (
          <ul className="receipt-list">
            {receipts.map((receipt) => (
              <Receipt key={`${receipt.turnId}:${receipt.toolCallId}`} receipt={receipt} />
            ))}
          </ul>
        ) : null}
      </section>
    </section>
  );
}
