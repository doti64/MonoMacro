/**
 * Helpers to run the PowerShell-based Windows input / recorder workers.
 * Each worker is a child process communicating with JSON lines over stdio.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Absolute path of Windows PowerShell 5.1 (falls back to PATH lookup). */
export function resolvePowerShell(): string {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const full = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

/** Writes an embedded helper script to disk (only when the content changed). */
export function writeHelperScript(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (!existsSync(targetPath) || readFileSync(targetPath, 'utf8') !== content) {
    writeFileSync(targetPath, content, 'utf8');
  }
}

/** Turns PowerShell CLIXML / stderr noise into a short readable message. */
export function cleanPowershellError(text: string): string {
  if (!text) return '';
  let out = text.replace(/#< CLIXML\s*/g, '');
  out = out.replace(/<S S="Error">([\s\S]*?)<\/S>/g, (_m, inner: string) => inner);
  out = out.replace(/_x000D__x000A_/g, '\n').replace(/_x000D_/g, '').replace(/_x000A_/g, '\n');
  out = out.replace(/<[^>]+>/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 600 ? `${out.slice(0, 600)}…` : out;
}

function spawnPowerShell(scriptPath: string): ChildProcess {
  return spawn(resolvePowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A long-lived PowerShell worker that answers JSON-line requests.
 * Used for real mouse/keyboard input and screen pixel reads.
 */
export class JsonWorker {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = '';
  private stderrTail = '';
  private ready = false;
  private expectedExit = false;
  private lastSpawnError = '';
  private startResolve: (() => void) | null = null;
  private startReject: ((err: Error) => void) | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  /** Called when the worker exits without having been asked to. */
  onUnexpectedExit: ((message: string) => void) | null = null;

  constructor(
    private readonly scriptPath: string,
    private readonly label: string,
    private readonly startupTimeoutMs = 20_000
  ) {}

  isReady(): boolean {
    return this.ready && !!this.child && this.child.exitCode === null;
  }

  private start(): Promise<void> {
    if (this.isReady()) return Promise.resolve();
    if (this.starting) return this.starting;

    this.starting = new Promise<void>((resolve, reject) => {
      this.expectedExit = false;
      this.ready = false;
      this.buffer = '';
      this.stderrTail = '';
      this.lastSpawnError = '';
      this.startResolve = resolve;
      this.startReject = reject;

      const child = spawnPowerShell(this.scriptPath);
      this.child = child;

      this.startTimer = setTimeout(() => {
        this.failStart(new Error(`${this.label} did not start within ${Math.round(this.startupTimeoutMs / 1000)} seconds.`));
        this.killChild();
      }, this.startupTimeoutMs);

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (this.child === child) this.onData(chunk);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-2000);
      });
      child.stdin?.on('error', () => {
        /* handled through exit/error events */
      });
      child.on('error', (err) => {
        if (this.child === child) {
          this.lastSpawnError = err.message;
          this.handleExit(child, -1, null);
        }
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) this.handleExit(child, code, signal);
      });
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private failStart(err: Error): void {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    const reject = this.startReject;
    this.startResolve = null;
    this.startReject = null;
    reject?.(err);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line || line[0] !== '{') continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.ready === true && !this.ready) {
        this.ready = true;
        if (this.startTimer) {
          clearTimeout(this.startTimer);
          this.startTimer = null;
        }
        const resolve = this.startResolve;
        this.startResolve = null;
        this.startReject = null;
        resolve?.();
        continue;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const id = Number(msg.id);
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    }
  }

  private describeExit(code: number | null, signal: NodeJS.Signals | null): string {
    const stderr = cleanPowershellError(this.stderrTail);
    if (this.lastSpawnError) return `Could not start PowerShell: ${this.lastSpawnError}`;
    const base = signal ? `exit signal ${signal}` : `exit code ${code ?? 'unknown'}`;
    return stderr ? `${base}: ${stderr}` : base;
  }

  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    const wasExpected = this.expectedExit;
    const detail = this.describeExit(code, signal);
    this.child = null;
    this.ready = false;
    this.expectedExit = false;
    if (this.startReject || this.startResolve) {
      this.failStart(new Error(`${this.label} failed to start (${detail}).`));
    }
    if (this.pending.size > 0) {
      const err = new Error(`${this.label} stopped unexpectedly (${detail}).`);
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    }
    if (!wasExpected) this.onUnexpectedExit?.(detail);
  }

  /** Sends a request and resolves with the raw response object. */
  async request(payload: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
    await this.start();
    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed || !this.ready) {
      throw new Error(`${this.label} is not running.`);
    }
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label} did not respond within ${Math.round(timeoutMs / 1000)}s.`));
        // A wedged helper cannot be trusted anymore — restart it on next use.
        this.killChild();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify({ id, ...payload })}\n`, (err) => {
        if (err) {
          const p = this.pending.get(id);
          if (p) {
            this.pending.delete(id);
            clearTimeout(p.timer);
            p.reject(new Error(`${this.label} connection failed: ${err.message}`));
          }
        }
      });
    });
  }

  /** Terminates the worker. */
  stop(): void {
    if (!this.child) return;
    this.expectedExit = true;
    this.killChild();
  }

  private killChild(): void {
    const child = this.child;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

/** Wrapper around the raw recorder helper process. */
export class RecorderProcess {
  private child: ChildProcess | null = null;
  private buffer = '';
  private stderrTail = '';
  private expected = false;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private readyTimer: NodeJS.Timeout | null = null;
  private lastSpawnError = '';
  onEvent: ((event: Record<string, unknown>) => void) | null = null;
  onUnexpectedExit: ((reason: string) => void) | null = null;

  constructor(private readonly scriptPath: string) {}

  isRunning(): boolean {
    return !!this.child && this.child.exitCode === null;
  }

  start(): Promise<void> {
    if (this.isRunning() && this.readyResolve === null) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.expected = false;
      this.buffer = '';
      this.stderrTail = '';
      this.lastSpawnError = '';
      this.readyResolve = resolve;
      this.readyReject = reject;

      const child = spawnPowerShell(this.scriptPath);
      this.child = child;
      this.readyTimer = setTimeout(() => {
        this.failReady(new Error('The recorder helper did not start within 20 seconds.'));
        this.kill();
      }, 20_000);

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (this.child === child) this.onData(chunk);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-2000);
      });
      child.stdin?.on('error', () => {
        /* ignore */
      });
      child.on('error', (err) => {
        if (this.child === child) {
          this.lastSpawnError = err.message;
          this.handleExit(child, -1, null);
        }
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) this.handleExit(child, code, signal);
      });
    });
  }

  private failReady(err: Error): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    reject?.(err);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line || line[0] !== '{') continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.type === 'ready') {
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        const resolve = this.readyResolve;
        this.readyResolve = null;
        this.readyReject = null;
        resolve?.();
        continue;
      }
      if (msg.type === 'error') {
        this.failReady(new Error(typeof msg.message === 'string' ? msg.message : 'The recorder helper reported an error.'));
        continue;
      }
      this.onEvent?.(msg);
    }
  }

  private describeExit(code: number | null, signal: NodeJS.Signals | null): string {
    const stderr = cleanPowershellError(this.stderrTail);
    if (this.lastSpawnError) return `Could not start PowerShell: ${this.lastSpawnError}`;
    const base = signal ? `exit signal ${signal}` : `exit code ${code ?? 'unknown'}`;
    return stderr ? `${base}: ${stderr}` : base;
  }

  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    const wasExpected = this.expected;
    const detail = this.describeExit(code, signal);
    this.child = null;
    this.expected = false;
    if (this.readyReject || this.readyResolve) {
      this.failReady(new Error(`The recorder helper failed to start (${detail}).`));
    }
    if (!wasExpected) this.onUnexpectedExit?.(detail);
  }

  /** Asks the helper to exit (closes stdin) and kills it if it does not comply. */
  kill(): void {
    this.expected = true;
    const child = this.child;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      if (this.child === child) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
    }, 400).unref();
  }
}
