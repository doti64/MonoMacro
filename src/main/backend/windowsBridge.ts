/**
 * Bridge to the Windows input helper process. Implements both the `InputSink`
 * (real mouse / keyboard input through SendInput) and the `ScreenSource`
 * (pixel reads through GDI) contracts from the core.
 */
import type { InputSink, MouseButton, ScreenSource, Vec2 } from '@core/types';
import { JsonWorker } from './helper';

export class WindowsInputBridge implements InputSink, ScreenSource {
  readonly name = 'windows';
  readonly worker: JsonWorker;

  constructor(scriptPath: string) {
    this.worker = new JsonWorker(scriptPath, 'Windows input helper', 25_000);
  }

  private async cmd(payload: Record<string, unknown>, timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const res = await this.worker.request(payload, timeoutMs);
    if (res.ok !== true) {
      throw new Error(typeof res.error === 'string' && res.error ? res.error : 'The Windows input helper returned an error.');
    }
    return res;
  }

  /** Starts the helper if needed and verifies it answers. */
  async ensureReady(): Promise<void> {
    const res = await this.cmd({ cmd: 'ping' }, 25_000);
    if (res.pong !== true) throw new Error('The Windows input helper gave an unexpected reply.');
  }

  dispose(): void {
    this.worker.stop();
  }

  /* ----------------------------- InputSink ---------------------------- */

  async mouseMove(x: number, y: number): Promise<void> {
    await this.cmd({ cmd: 'move', x: Math.round(x), y: Math.round(y) }, 3_000);
  }

  async mouseButton(button: MouseButton, down: boolean): Promise<void> {
    await this.cmd({ cmd: 'button', button, down }, 3_000);
  }

  async wheel(delta: number): Promise<void> {
    await this.cmd({ cmd: 'wheel', delta: Math.round(delta) }, 3_000);
  }

  async key(vk: number, down: boolean, extended: boolean): Promise<void> {
    await this.cmd({ cmd: 'key', vk, down, extended }, 3_000);
  }

  async typeText(text: string, intervalMs: number): Promise<void> {
    // Delay happens inside the helper; keep the timeout comfortably above it.
    const timeout = Math.max(8_000, [...text].length * (Math.max(0, intervalMs) + 25) + 5_000);
    await this.cmd({ cmd: 'type', text, intervalMs: Math.round(intervalMs) }, timeout);
  }

  async cursorPos(): Promise<Vec2> {
    const res = await this.cmd({ cmd: 'cursor' }, 3_000);
    return { x: Number(res.x) || 0, y: Number(res.y) || 0 };
  }

  /* ---------------------------- ScreenSource --------------------------- */

  async getPixel(x: number, y: number): Promise<{ r: number; g: number; b: number }> {
    const res = await this.cmd({ cmd: 'pixel', x: Math.round(x), y: Math.round(y) }, 6_000);
    return { r: Number(res.r) || 0, g: Number(res.g) || 0, b: Number(res.b) || 0 };
  }

  async size(): Promise<{ width: number; height: number }> {
    const res = await this.cmd({ cmd: 'size' }, 5_000);
    return { width: Number(res.width) || 0, height: Number(res.height) || 0 };
  }
}
