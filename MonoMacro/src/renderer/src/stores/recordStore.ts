/**
 * Recording state. Raw input is converted into macro steps in the main
 * process; batches arrive here and are appended to the open macro by the
 * editor. The store also tracks how many steps were captured in the session.
 */
import { create } from 'zustand';
import type { RecordedStep } from '@core/recorder';
import type { RecordState, RecordStreamEvent } from '@shared/api';
import { toast, toastError } from './appStore';
import { useRunStore } from './runStore';

const api = window.monomacro;

interface RecordStoreState {
  state: RecordState;
  starting: boolean;
  stopping: boolean;
  startedAt: number | null;
  stepsCount: number;
  /** Most recent batch of recorded steps (consumed by the editor). */
  batch: RecordedStep[];
  batchSeq: number;
  handleEvent: (ev: RecordStreamEvent) => void;
  startRecording: () => Promise<boolean>;
  stopRecording: () => Promise<void>;
}

export const useRecordStore = create<RecordStoreState>((set, get) => ({
  state: { active: false, sessionId: null, backend: 'hooks' },
  starting: false,
  stopping: false,
  startedAt: null,
  stepsCount: 0,
  batch: [],
  batchSeq: 0,

  handleEvent(ev) {
    if (ev.type === 'steps') {
      if (ev.steps.length === 0) return;
      set((s) => ({ batch: ev.steps, batchSeq: s.batchSeq + 1, stepsCount: s.stepsCount + ev.steps.length }));
      return;
    }
    // state event
    const prev = get().state;
    const next = ev.state;
    if (next.active) {
      if (!prev.active || prev.sessionId !== next.sessionId) {
        set({ state: next, startedAt: Date.now(), stepsCount: 0 });
      } else {
        set({ state: next });
      }
      return;
    }
    // Became inactive.
    set({ state: next, startedAt: null });
    if (prev.active) {
      const count = get().stepsCount;
      if (next.backend === 'unavailable' && next.message) {
        toast('error', 'Recording stopped unexpectedly', `${next.message}${count > 0 ? ` ${count} step${count === 1 ? '' : 's'} captured so far were kept.` : ''}`);
      } else {
        toast('success', 'Recording stopped', count > 0 ? `${count} step${count === 1 ? '' : 's'} added to the timeline.` : 'No input was captured.');
      }
    }
  },

  async startRecording() {
    if (get().starting || get().state.active) return false;
    if (useRunStore.getState().info) {
      toast('warn', 'A macro is running', 'Stop the run before you start recording.');
      return false;
    }
    set({ starting: true });
    try {
      const res = await api.record.start();
      if (!res.ok) {
        set({ state: res.state });
        toast('error', 'Could not start recording', res.error ?? 'The recorder backend is unavailable.');
        return false;
      }
      if (res.state.active) set({ state: res.state, startedAt: get().startedAt ?? Date.now() });
      return true;
    } catch (err) {
      toastError('Could not start recording', err);
      return false;
    } finally {
      set({ starting: false });
    }
  },

  async stopRecording() {
    if (!get().state.active || get().stopping) return;
    set({ stopping: true });
    try {
      await api.record.stop();
    } catch (err) {
      toastError('Could not stop recording', err);
    } finally {
      set({ stopping: false });
    }
  }
}));
