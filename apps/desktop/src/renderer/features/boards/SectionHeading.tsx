import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

/** The heading of a task card section («Файлы», «Чек-листы»): a small icon, the title, extras (a counter). */
export function SectionHeading({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }): ReactNode {
  return (
    <h3 className="flex items-center gap-1.5 text-caption font-semibold text-muted">
      <Icon className="size-3.5" aria-hidden /> {title}
      {children}
    </h3>
  );
}
