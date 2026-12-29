import { create } from 'zustand';
import { myUserId } from '../../stores/session';

/**
 * Description drafts whose editor is gone while a question about them was open (ADR-0199): the task
 * was closed or switched, then «Отмена». The editor of that task opens with the draft again. In
 * memory only, per account.
 */
const useDrafts = create<{ byKey: Record<string, string> }>()(() => ({ byKey: {} }));
const keyOf = (taskId: string): string => `${myUserId()}:${taskId}`;

export const useDescriptionDraft = (taskId: string): string | undefined => useDrafts((s) => s.byKey[keyOf(taskId)]);

export function holdDescriptionDraft(taskId: string, text: string): void {
  useDrafts.setState((s) => ({ byKey: { ...s.byKey, [keyOf(taskId)]: text } }));
}

export function dropDescriptionDraft(taskId: string): void {
  const key = keyOf(taskId);
  useDrafts.setState((s) => (key in s.byKey ? { byKey: Object.fromEntries(Object.entries(s.byKey).filter(([k]) => k !== key)) } : s));
}
