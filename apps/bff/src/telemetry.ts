/**
 * Sanitized M7-01 BFF stage and turn telemetry.
 *
 * Only allow-listed identifiers, status codes and monotonic timings are emitted.
 * Chat questions, model messages, cookies, CSRF tokens, JWTs and API keys must
 * never be passed to emitBffTrace.
 */

export type BffTraceRecord = {
  ts: string;
  service: 'bff';
  event: string;
  [key: string]: unknown;
};

type TraceSink = (record: BffTraceRecord) => void;

let customSink: TraceSink | null = null;

export function setBffTraceSink(sink: TraceSink | null): void {
  customSink = sink;
}

export function roundMs(ms: number | null | undefined): number | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return Math.round(Math.max(0, ms) * 1000) / 1000;
}

export function emitBffTrace(event: string, fields: Record<string, unknown>): BffTraceRecord {
  const record: BffTraceRecord = {
    ts: new Date().toISOString(),
    service: 'bff',
    event,
  };
  for (const [key, value] of Object.entries(fields)) {
    record[key] = typeof value === 'number' && !Number.isInteger(value) ? roundMs(value) : value;
  }
  if (customSink) {
    customSink(record);
  } else {
    console.info('m7_trace ' + JSON.stringify(record));
  }
  return record;
}
