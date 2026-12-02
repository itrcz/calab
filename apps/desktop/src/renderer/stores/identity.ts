import { create } from 'zustand';
import type { WorkspaceIdentityAccess } from '@calaba/protocol';
export const useIdentity = create<{
  access: Record<string, WorkspaceIdentityAccess>;
  /**
   * The workspace whose two-factor lock stays on screen although access already opened (ADR-0178
   * §10): the server unlocks it the moment the factor is confirmed, while the lock still shows the
   * recovery codes — they must not vanish unseen. Cleared by «Готово». An id, never a secret.
   */
  twoFactorHold: string | null;
  setAccess: (a: WorkspaceIdentityAccess) => void;
  setTwoFactorHold: (workspaceId: string | null) => void;
  reset: () => void;
}>()((set) => ({
  access: {},
  twoFactorHold: null,
  setAccess: (a) => set((s) => ({ access: { ...s.access, [a.workspaceId]: a } })),
  setTwoFactorHold: (twoFactorHold) => set({ twoFactorHold }),
  reset: () => set({ access: {}, twoFactorHold: null }),
}));
