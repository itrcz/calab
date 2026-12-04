const APP = 'Calab';
const MAX_CONTEXT = 80;

/** Truncates the context part with an ellipsis; whitespace is collapsed (a title may hold newlines). */
function clip(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > MAX_CONTEXT ? `${t.slice(0, MAX_CONTEXT - 1).trimEnd()}…` : t;
}

/** `(N) <context> · Calab`: the unread prefix and the context are both optional. Pure. */
export function formatPageTitle(o: { unread: number; context: string }): string {
  const ctx = clip(o.context);
  const base = ctx ? `${ctx} · ${APP}` : APP;
  return o.unread > 0 ? `(${o.unread > 99 ? '99+' : o.unread}) ${base}` : base;
}
