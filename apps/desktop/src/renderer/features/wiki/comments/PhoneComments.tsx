/**
 * «Комментарии страницы» on the phone (CBF-302): the pushed list of a page's threads (the same
 * rows as the desktop's panel) with «Показать решённые». A tap asks the page to show the thread
 * at its anchor (stores/wikiComments focus; the page screen scrolls there when the anchor still
 * resolves) and goes back. Creating a thread is from the page's edit mode: select text →
 * «Комментировать» in the toolbar above the keyboard.
 */
import { memo, useCallback, type ReactNode } from 'react';
import { PhoneHeader } from '../../../components/PhoneHeader';
import { Toggle } from '../../../components/ui';
import { t, useLocale } from '../../../i18n';
import { phoneBack } from '../../../services/phoneNav';
import { useWikiComments } from '../../../stores/wikiComments';
import { CommentsList } from './CommentsPanel';

export const PhoneComments = memo(function PhoneComments({ workspaceId, pageId }: { workspaceId: string; pageId: string }): ReactNode {
  useLocale();
  const showResolved = useWikiComments((s) => s.showResolved);
  const onOpen = useCallback(
    (id: string) => {
      useWikiComments.getState().setFocus({ pageId, threadId: id });
      useWikiComments.getState().setActive(id);
      phoneBack();
    },
    [pageId],
  );
  return (
    <section className="mat-content relative flex min-h-0 flex-1 flex-col" aria-label={t('wikiComments.screen')} data-testid="phone-wiki-comments-screen">
      <PhoneHeader title={t('wikiComments.screen')}>
        <label className="flex items-center gap-2">
          <span className="text-caption text-muted">{t('wikiComments.showResolved')}</span>
          <Toggle checked={showResolved} onChange={(v) => useWikiComments.getState().setShowResolved(v)} label={t('wikiComments.showResolved')} />
        </label>
      </PhoneHeader>
      <CommentsList workspaceId={workspaceId} pageId={pageId} onOpen={onOpen} phone />
    </section>
  );
});
