'use client';

import { useEffect, useRef, useState } from 'react';
import { createRequestQueue, usePollingResource } from '../lib/polling';
import {
  ApiError,
  getEvent,
  listEvents,
  retryEvent,
  STATUS_LABELS,
  type EventDetail,
  type EventStatus,
  type EventSummary,
} from '../lib/webhooks';

const PAGE_SIZE = 10;
const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  dateStyle: 'medium',
  timeStyle: 'medium',
});

function Timestamp({ value }: { value: string | null }) {
  return value ? <time dateTime={value}>{dateFormatter.format(new Date(value))}</time> : '—';
}

function Status({ status }: { status: EventStatus }) {
  return <span className={'badge ' + status}>{STATUS_LABELS[status]}</span>;
}

function EventRow({ event, open }: { event: EventSummary; open: () => void }) {
  return (
    <tr>
      <td>
        <button className="event-link" onClick={open}>
          {event.eventId}
        </button>
        <span className="event-type">{event.type}</span>
      </td>
      <td>
        <Status status={event.status} />
      </td>
      <td className="tabular-nums">{event.attemptCount}</td>
      <td className="tabular-nums">
        {event.attemptsInCycle} / {event.maxAttempts}
      </td>
      <td>
        <Timestamp value={event.createdAt} />
      </td>
      <td>
        <Timestamp value={event.updatedAt} />
      </td>
      <td className="error-cell" title={event.lastError ?? undefined}>
        <span>{event.lastError ?? '—'}</span>
      </td>
    </tr>
  );
}

function DetailContent({ event }: { event: EventDetail }) {
  return (
    <>
      <dl className="details-grid">
        <div>
          <dt>Type</dt>
          <dd>{event.type}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <Status status={event.status} />
          </dd>
        </div>
        <div>
          <dt>Lifetime attempts</dt>
          <dd>{event.attemptCount}</dd>
        </div>
        <div>
          <dt>Retry budget used</dt>
          <dd>
            {event.attemptsInCycle} / {event.maxAttempts}
          </dd>
        </div>
        <div>
          <dt>Received</dt>
          <dd>
            <Timestamp value={event.createdAt} />
          </dd>
        </div>
        <div>
          <dt>Updated</dt>
          <dd>
            <Timestamp value={event.updatedAt} />
          </dd>
        </div>
        <div>
          <dt>Completed</dt>
          <dd>
            <Timestamp value={event.completedAt} />
          </dd>
        </div>
        {(event.status === 'pending' || event.status === 'retry_wait') && (
          <div>
            <dt>Eligible at</dt>
            <dd>
              <Timestamp value={event.nextAttemptAt} />
            </dd>
          </div>
        )}
      </dl>
      {event.lastError && (
        <p className="notice error">
          <strong>Last error</strong> {event.lastError}
        </p>
      )}
      <section className="detail-section">
        <h3>Processing attempts</h3>
        {event.attempts.length === 0 ? (
          <p className="muted">No attempts recorded.</p>
        ) : (
          <ol className="attempts">
            {event.attempts.map((attempt) => (
              <li key={attempt.attemptNumber}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong>Attempt {attempt.attemptNumber}</strong>
                  <span className={'badge capitalize ' + attempt.result}>{attempt.result}</span>
                </div>
                <dl className="details-grid attempt-fields">
                  <div>
                    <dt>Worker</dt>
                    <dd>{attempt.workerId}</dd>
                  </div>
                  <div>
                    <dt>Started</dt>
                    <dd>
                      <Timestamp value={attempt.startedAt} />
                    </dd>
                  </div>
                  <div>
                    <dt>Finished</dt>
                    <dd>
                      <Timestamp value={attempt.finishedAt} />
                    </dd>
                  </div>
                </dl>
                {attempt.error && <p className="attempt-error">{attempt.error}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section className="detail-section">
        <h3>Processed business record</h3>
        {event.processedOrder ? (
          <dl className="details-grid">
            <div>
              <dt>Order ID</dt>
              <dd>{event.processedOrder.orderId}</dd>
            </div>
            <div>
              <dt>Event ID</dt>
              <dd>{event.processedOrder.eventId}</dd>
            </div>
            <div>
              <dt>Processed</dt>
              <dd>
                <Timestamp value={event.processedOrder.processedAt} />
              </dd>
            </div>
          </dl>
        ) : (
          <p className="muted">No processed order.</p>
        )}
      </section>
      <section className="detail-section">
        <h3 id="payload-heading">Original payload</h3>
        <pre tabIndex={0} aria-labelledby="payload-heading">
          {event.payloadJson}
        </pre>
      </section>
    </>
  );
}

export function Dashboard() {
  const [status, setStatus] = useState<EventStatus | ''>('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [enqueue] = useState(createRequestQueue);
  const [retrying, setRetrying] = useState(false);
  const retryInProgress = useRef(false);
  const [notice, setNotice] = useState<{ eventId: string; text: string; error: boolean }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
  if (status) query.set('status', status);
  const list = usePollingResource(query.toString(), revision, listEvents, enqueue);
  const detail = usePollingResource(selected, revision, getEvent, enqueue);

  const dialogOpen = selected !== null;
  useEffect(() => {
    const element = dialog.current;
    if (dialogOpen && !element?.open) element?.showModal();
    if (!dialogOpen && element?.open) element.close();
  }, [dialogOpen]);

  function refresh() {
    setRevision((value) => value + 1);
  }

  async function handleRetry(event: EventDetail) {
    if (retryInProgress.current) return;
    retryInProgress.current = true;
    setRetrying(true);
    setNotice(undefined);
    try {
      await enqueue(() => retryEvent(event.eventId, event.attemptCount));
      setNotice({ eventId: event.eventId, text: 'Retry requested.', error: false });
    } catch (error) {
      const text =
        error instanceof ApiError && error.status === 409
          ? 'This event changed before the retry was accepted. Its current state is being refreshed.'
          : error instanceof ApiError
            ? error.message
            : 'Could not request a retry.';
      setNotice({ eventId: event.eventId, text, error: true });
    } finally {
      refresh();
      retryInProgress.current = false;
      setRetrying(false);
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="shell flex items-center justify-between gap-4">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true">
              S
            </span>{' '}
            Surpluss
          </span>
          <span className="connection" aria-hidden="true">
            <span className={list.error ? 'offline' : list.data ? 'live' : ''} />
            {list.error ? 'API unavailable' : list.data ? 'Auto-refresh on' : 'Connecting'}
          </span>
        </div>
      </header>
      <main className="shell py-9 sm:py-12">
        <div className="mb-7">
          <h1>Webhook operations</h1>
          <p className="muted mt-2">Monitor event delivery, processing attempts, and retries.</p>
        </div>
        <section className="panel" aria-labelledby="events-heading">
          <div className="toolbar">
            <h2 id="events-heading">Received events</h2>
            <div className="toolbar-actions">
              <label className="filter">
                Status
                <select
                  value={status}
                  onChange={(change) => {
                    setStatus(change.target.value as EventStatus | '');
                    setOffset(0);
                  }}
                >
                  <option value="">All statuses</option>
                  {Object.entries(STATUS_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <button className="button" onClick={refresh}>
                Refresh
              </button>
            </div>
          </div>
          {list.error && (
            <p className="notice error list-notice" role="alert">
              {list.error}
            </p>
          )}
          {!list.data && !list.error && (
            <p className="placeholder" role="status">
              Loading events…
            </p>
          )}
          {list.data && list.data.events.length === 0 && (
            <p className="placeholder" role="status">
              {offset > 0
                ? 'No events on this page.'
                : status
                  ? 'No events match this status.'
                  : 'No events received.'}
            </p>
          )}
          {!!list.data?.events.length && (
            <div
              className="table-scroll"
              tabIndex={0}
              aria-label="Scrollable events table"
              role="region"
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Event ID / Type</th>
                    <th scope="col">Status</th>
                    <th scope="col">Attempts</th>
                    <th scope="col">Retry budget</th>
                    <th scope="col">Received (UTC)</th>
                    <th scope="col">Updated (UTC)</th>
                    <th scope="col">Last error</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.events.map((event) => (
                    <EventRow
                      key={event.eventId}
                      event={event}
                      open={() => {
                        setNotice(undefined);
                        setSelected(event.eventId);
                      }}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <nav className="pagination" aria-label="Event pages">
            <span aria-live="polite">Page {Math.floor(offset / PAGE_SIZE) + 1}</span>
            <div className="flex gap-2">
              <button
                className="button"
                disabled={offset === 0}
                onClick={() => setOffset(offset - PAGE_SIZE)}
              >
                Previous
              </button>
              <button
                className="button"
                disabled={!list.data?.hasMore}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          </nav>
        </section>
      </main>
      <dialog ref={dialog} aria-labelledby="detail-heading" onCancel={() => setSelected(null)}>
        <div className="drawer-header">
          <div className="min-w-0">
            <h2 id="detail-heading">Event details</h2>
            <p className="drawer-id">{selected}</p>
          </div>
          <button className="button" onClick={() => setSelected(null)}>
            Close
          </button>
        </div>
        <div className="drawer-body">
          <p className="muted mb-4 text-sm">Timestamps in UTC</p>
          {!detail.data && !detail.error && <p role="status">Loading event details…</p>}
          {detail.error && (
            <p className="notice error" role="alert">
              {detail.error}
            </p>
          )}
          {notice && notice.eventId === selected && (
            <p
              className={'notice ' + (notice.error ? 'error' : 'success')}
              role={notice.error ? 'alert' : 'status'}
            >
              {notice.text}
            </p>
          )}
          {detail.data?.status === 'failed' && (
            <button
              className="button primary mb-5"
              disabled={retrying || detail.refreshing || !!detail.error}
              onClick={() => {
                if (detail.data) void handleRetry(detail.data);
              }}
            >
              {retrying ? 'Requesting retry…' : 'Retry event'}
            </button>
          )}
          {detail.data && <DetailContent event={detail.data} />}
        </div>
      </dialog>
    </>
  );
}
