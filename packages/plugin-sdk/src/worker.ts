export interface PluginInvocationContext {
  requestId: string;
  workspaceId: string;
  actorId: string;
  resource: string;
  actionId: string;
  pluginKey: string;
  version: string;
  entryPoint: string;
  config: Record<string, unknown>;
  records: Record<string, unknown>[];
  timeoutMs: number;
}

export interface PluginAbortSignal {
  readonly aborted: boolean;
  addEventListener?(type: 'abort', listener: () => void): void;
}

export interface PluginWorkerResult {
  ok: true;
  summary: string;
  output: Record<string, unknown>;
}

export interface PluginWorkerError {
  ok: false;
  code: string;
  message: string;
}

export type PluginWorkerResponse = PluginWorkerResult | PluginWorkerError;

export type PluginWorkerHandler = (
  ctx: PluginInvocationContext,
  signal: PluginAbortSignal,
) => Promise<{ summary: string; output: Record<string, unknown> }> | { summary: string; output: Record<string, unknown> };

const MAX_PAYLOAD_BYTES = 1024 * 1024;

interface RuntimeProcess {
  stdin: AsyncIterable<Uint8Array | string>;
  stdout: { write(chunk: string): unknown };
  exitCode?: number;
}

interface RuntimeGlobals {
  process?: RuntimeProcess;
  AbortController?: new () => { signal: PluginAbortSignal; abort(reason?: unknown): void };
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  TextDecoder?: new () => { decode(input: Uint8Array): string };
}

export async function executeInvocationJson(
  rawJson: string,
  handler: PluginWorkerHandler,
): Promise<PluginWorkerResponse> {
  if (rawJson.length > MAX_PAYLOAD_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Invocation payload exceeds 1 MiB limit' };
  }
  let input: PluginInvocationContext;
  try {
    input = JSON.parse(rawJson) as PluginInvocationContext;
    if (!input || typeof input !== 'object' || !input.pluginKey || !input.version) {
      throw new Error('Missing plugin invocation metadata');
    }
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: err instanceof Error ? err.message : 'Invalid JSON input',
    };
  }

  const rt = globalThis as unknown as RuntimeGlobals;
  const controller = rt.AbortController ? new rt.AbortController() : undefined;
  let aborted = false;
  const fallbackSignal: PluginAbortSignal = {
    get aborted() {
      return aborted;
    },
  };
  const signal = controller ? controller.signal : fallbackSignal;
  const timeout = Math.min(Math.max(Number(input.timeoutMs) || 5000, 100), 15000);
  const timer = rt.setTimeout(() => {
    aborted = true;
    controller?.abort(new Error('Plugin handler timed out'));
  }, timeout);

  try {
    const result = await handler(input, signal);
    return { ok: true, summary: result.summary, output: result.output };
  } catch (err) {
    return {
      ok: false,
      code: signal.aborted ? 'TIMEOUT' : 'EXECUTION_ERROR',
      message: err instanceof Error ? err.message : 'Plugin execution failed',
    };
  } finally {
    rt.clearTimeout(timer);
  }
}

export async function runPluginWorker(handler: PluginWorkerHandler): Promise<void> {
  const rt = globalThis as unknown as RuntimeGlobals;
  const proc = rt.process;
  if (!proc) {
    throw new Error('runPluginWorker requires a Node.js stdio runtime');
  }
  const decoder = rt.TextDecoder ? new rt.TextDecoder() : undefined;
  let raw = '';
  for await (const chunk of proc.stdin) {
    raw += typeof chunk === 'string' ? chunk : decoder ? decoder.decode(chunk) : String(chunk);
    if (raw.length > MAX_PAYLOAD_BYTES) {
      proc.stdout.write(JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Invocation payload exceeds 1 MiB limit' }) + '\n');
      proc.exitCode = 1;
      return;
    }
  }
  const response = await executeInvocationJson(raw, handler);
  proc.stdout.write(JSON.stringify(response) + '\n');
  if (!response.ok) proc.exitCode = 1;
}
