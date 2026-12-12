import * as Dropdown from '../../components/radix/dropdown-menu';
import { FileText, Plus } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { CreateButton } from '../../components/CreateButton';
import { cx } from '../../components/ui';
import { t, useLocale } from '../../i18n';
import { createPage, createPageFromTemplate, loadTemplates } from '../../services/wiki';
import { useWikiTemplates, type TemplateLoadState } from '../../stores/wikiTemplates';
import { menuBox, menuItem, menuLabel, menuSeparator } from '../shell/menu';

/**
 * The Wiki's «+» (CBF-304): with no templates in the workspace it stays the plain «новая страница»
 * button — no extra click for everyone. With templates it opens a menu: the «Шаблоны» section
 * (each row creates a copy of that template) above «Новая страница». One component for the
 * desktop's tree column and the phone's tab root.
 */
export function NewPageMenu({ workspaceId, parentId, testId, tip = true }: { workspaceId: string; parentId: string; testId: string; tip?: boolean }): ReactNode {
  useLocale();
  const state = useWikiTemplates((s): TemplateLoadState | undefined => s.load[workspaceId]);
  const templates = useWikiTemplates((s) => s.templates[workspaceId]);
  useEffect(() => {
    if (!state) void loadTemplates(workspaceId);
  }, [state, workspaceId]);
  if (state !== 'ready' || !templates?.length) {
    // Not loaded yet or none: the plain button (a failed load is not worth a dead «+»).
    return <CreateButton label={t('wiki.newPage')} tip={tip} onClick={() => void createPage(workspaceId, parentId)} data-testid={testId} />;
  }
  return (
    <Dropdown.Root modal={false}>
      <Dropdown.Trigger asChild>
        <CreateButton label={t('wiki.newPage')} tip={tip} data-testid={testId} />
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={cx(menuBox, 'min-w-64')} sideOffset={6} align="end" collisionPadding={16} onCloseAutoFocus={(e) => e.preventDefault()} data-testid={`${testId}-menu`}>
          <Dropdown.Label className={menuLabel}>{t('wiki.template.section')}</Dropdown.Label>
          {templates.map((tpl) => (
            <Dropdown.Item key={tpl.id} className={menuItem} onSelect={() => void createPageFromTemplate(workspaceId, parentId, tpl)} data-testid="wiki-template-row">
              <span className="grid size-4 shrink-0 place-items-center text-body" aria-hidden>
                {tpl.icon || <FileText className="size-4 text-muted" strokeWidth={1.75} />}
              </span>
              <span className="min-w-0 flex-1 truncate">{tpl.title || t('wiki.untitled')}</span>
            </Dropdown.Item>
          ))}
          <Dropdown.Separator className={menuSeparator} />
          <Dropdown.Item className={menuItem} onSelect={() => void createPage(workspaceId, parentId)} data-testid="wiki-new-plain">
            <Plus className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
            {t('wiki.newPage')}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}
