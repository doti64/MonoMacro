import type { MonoMacroApi } from '@shared/api';

declare global {
  interface Window {
    /** Typed bridge exposed by the preload script. */
    readonly monomacro: MonoMacroApi;
  }
}

export {};
