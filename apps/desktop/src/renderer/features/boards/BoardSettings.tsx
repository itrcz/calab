import { create } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import {
  ApprovalGate,
  BoardStatusType,
  BoardTemplate,
  BoardWebhookPauseReason,
  EstimateScale,
  BoardFeature,
  PermissionTargetType,
  RoomPermissionOverrideSchema,
  WorkspaceRole,
  type Board,
  type BoardStatus,
  type BoardWebhook,
  type Role,
  STATUS_ICONS,
  resolveStatusIcon,
  type StatusIconToken,
} from '@calaba/protocol';
import { Archive, Check, ChevronDown, ChevronUp, Copy, Diamond, GitBranch, Lock, Minus, Plus, Settings2, ShieldCheck, Star, Tag, ToggleRight, Trash2, CircleDot, Webhook, Workflow, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ColorPicker, GridPicker } from '../../components/ColorPicker';
import { confirmAction } from '../../components/Confirm';
import { PlanLock } from '../../components/PlanLock';
import { Avatar } from '../../components/Avatar';
import type { PickerGroup } from '../../components/picker/pickerModel';
import { SettingsWindow, type SettingsSection } from '../../components/SettingsWindow';
import { useUi } from '../../stores/ui';
import { Button, Card, Field, IconButton, Input, Modal, Row, Select, Spinner, TextArea, Tip, Toggle, cx } from '../../components/ui';
import { t } from '../../i18n';
import { gateHolds } from '../../lib/boards/approvals';
import { ESTIMATE_SCALES, FEATURES, featureOn, withFeature } from '../../lib/boards/features';
import { fmt } from '../../lib/format';
import { accessLevelOf, accessSteps, compactDrafts, isPrivateObject, mayManageIntegrations, triOf, withTri, type AccessLevel, type OverrideDraft, type Tri } from '../../lib/permissions';
import { planHas, planHasAI } from '../../lib/plan';
import { isFullRole, rolesOfMember } from '../../lib/roles';
import {
  createBoard,
  createLabel,
  createMilestone,
  copyText,
  createStatus,
  deleteLabel,
  deleteWebhook,
  loadWebhook,
  pingWebhook,
  saveWebhook,
  setBoardFeatures,
  setEstimateScale,
  deleteMilestone,
  moveStatus,
  openBoard,
  removeBoard,
  updateBoard,
  updateLabel,
  updateMilestone,
  updateStatus,
} from '../../services/boards';
import { boardsApi } from '../../services/boardsApi';
import { useBoards } from '../../stores/boards';
import { useBoardsUi } from '../../stores/boardsUi';
import { toast } from '../../stores/toasts';
import { myUserId } from '../../stores/session';
import { memberName, useMemberRoles, useWorkspaces } from '../../stores/workspaces';
import { EmojiPicker } from '../chat/EmojiPicker';
import { RoleMark, roleName } from '../people/MemberBits';
import { MemberPicker } from '../people/MemberPicker';
import { memberItems, type PeoplePickItem, type RolePickItem } from '../people/memberPickItems';
import { CommitInput } from '../settings/CommitInput';
import { AccessLevelPicker } from '../workspace/AccessLevel';
import { ChosenList, FixedAccessRow, PrivateFixedRows, TakeOverButton, chosenIds, useOwnerSeesPrivate, type Chosen } from '../people/PrivateAccess';
import { TriToggle } from '../workspace/RoomDialogs';
import { boardManagers } from '../../lib/boards/access';
import { GitTab } from './GitSettings';
import { DeleteStatusDialog } from './Kanban';
import { RulesTab } from './Rules';
import { CREATE_TASKS, EDIT_TASKS, MANAGE_BOARD, VIEW_BOARD, accessRowNote, lacksView, mayManageAccess, settingsTabShown, sortedStatuses } from './model';
import { PALETTE, STATUS_TYPES, STATUS_TYPE_LABEL, StatusIcon, colorCss, colorName } from './visuals';
import { asEnum } from '../../lib/enums';

/**
 * Board settings (ADR-0042 §5): «Основное» (name, key — locked after the first task, emoji,
 * description, auto-archive), «Статусы», «Лейблы», «Вехи» (the same pieces as in place),
 * «Доступ» (as a room's: roles and people, allow / deny of the four board bits, private board),
 * «Архив и удаление» (delete asks for the key). The create dialog picks a status template.
 */
export function BoardSettingsHost({ screen = false }: { screen?: boolean }): ReactNode {
  const req = useBoardsUi((s) => s.settingsFor);
  const phone = useUi((s) => s.phone.on);
  const close = (): void => useBoardsUi.getState().openSettings(null);
  if (!req) return null;
  if (!req.boardId) return <CreateBoardDialog workspaceId={req.workspaceId} onClose={close} />;
  // On the phone the settings are a screen of their own (features/shell/SettingsScreen.tsx).
  if (phone && !screen) return null;
  return <BoardSettings boardId={req.boardId} tab={req.tab} onClose={close} />;
}

function BoardSettings({ boardId, tab, onClose }: { boardId: string; tab: string | undefined; onClose: () => void }): ReactNode {
  const board = useBoards((s) => s.boards[boardId]);
  // «Вебхук» (ADR-0058 §4): MANAGE_BOARD (this window) and MANAGE_INTEGRATIONS of the workspace.
  const integrations = mayManageIntegrations(useMemberRoles(board?.workspaceId, myUserId()));
  if (!board) return null;
  // CBF-73: «Статусы», «Лейблы», «Вехи» — EDIT_TASKS; «Доступ» — every viewer (read-only
  // without MANAGE_BOARD, CBF-266); every other section — MANAGE_BOARD.
  const all: SettingsSection[] = [
    { id: 'general', label: t('boards.set.general'), icon: Settings2, content: <GeneralTab board={board} /> },
    { id: 'features', label: t('boards.set.features'), icon: ToggleRight, content: <FeaturesTab board={board} /> },
    { id: 'statuses', label: t('boards.set.statuses'), icon: CircleDot, content: <StatusesTab board={board} /> },
    { id: 'labels', label: t('boards.set.labels'), icon: Tag, content: <LabelsTab board={board} /> },
    { id: 'milestones', label: t('boards.set.milestones'), icon: Diamond, content: <MilestonesTab board={board} /> },
    { id: 'access', label: t('boards.access'), icon: ShieldCheck, content: <AccessTab board={board} /> },
    // Automations (ADR-0060 §6): every manager of the board; Git also needs MANAGE_INTEGRATIONS.
    ...(featureOn(board.disabledFeatures, BoardFeature.AUTOMATIONS) ? [{ id: 'rules', label: t('rules.tab'), icon: Workflow, content: <RulesTab board={board} /> }] : []),
    ...(integrations && featureOn(board.disabledFeatures, BoardFeature.GIT_LINKS) ? [{ id: 'git', label: t('git.tab'), icon: GitBranch, content: <GitTab board={board} /> }] : []),
    ...(integrations ? [{ id: 'webhook', label: t('boards.set.webhook'), icon: Webhook, content: <WebhookTab board={board} /> }] : []),
    { id: 'danger', label: t('boards.set.danger'), icon: Archive, content: <DangerTab board={board} onDone={onClose} />, destructive: true },
  ];
  const sections = all.filter((s) => settingsTabShown(s.id, board.permissions));
  const first = sections[0];
  if (!first) return null;
  const initial = sections.some((s) => s.id === tab) ? (tab as string) : first.id;
  return <SettingsWindow title={board.name} titleIcon={<span className="text-headline leading-none">{board.emoji || '📋'}</span>} sections={sections} initial={initial} onClose={onClose} />;
}

async function patch(boardId: string, init: Parameters<typeof updateBoard>[1]): Promise<void> {
  const b = await updateBoard(boardId, init);
  if (!b) throw new Error('refused');
}

function GeneralTab({ board }: { board: Board }): ReactNode {
  return (
    <>
      <Card title={t('card.basics')}>
        <Row label={t('boards.set.name')}>
          <CommitInput label={t('boards.set.name')} value={board.name} maxLength={60} onCommit={(v) => (v ? patch(board.id, { name: v }) : undefined)} />
        </Row>
        <Row label={t('boards.set.key')} hint={board.keyLocked ? t('boards.set.keyLocked') : t('boards.set.keyHint')}>
          {board.keyLocked ? (
            <span className="font-mono text-body" data-testid="board-key">
              {board.key}
            </span>
          ) : (
            <CommitInput label={t('boards.set.key')} value={board.key} maxLength={6} onCommit={(v) => (v ? patch(board.id, { key: v.toUpperCase() }) : undefined)} />
          )}
        </Row>
        <Row label={t('boards.set.emoji')}>
          <EmojiPicker label={t('boards.set.emoji')} inModal onPick={(e) => void patch(board.id, { emoji: e })} closeOnPick>
            <button type="button" className="grid size-8 place-items-center rounded-[var(--radius-icon)] border border-line text-headline hover:bg-hover">
              {board.emoji || '📋'}
            </button>
          </EmojiPicker>
        </Row>
        <Row label={t('boards.set.description')}>
          <CommitInput label={t('boards.set.description')} value={board.description} maxLength={2000} onCommit={(v) => patch(board.id, { description: v })} />
        </Row>
      </Card>
      {/* ADR-0171: a board of people — who writes its tasks and what a task needs to start. */}
      <Card title={t('boards.humans.card')}>
        <Row label={t('boards.humans.label')} hint={t('boards.humans.hint')}>
          <Toggle label={t('boards.humans.label')} checked={board.humansOnly} onChange={(v) => void patch(board.id, { humansOnly: v })} />
        </Row>
        <Row label={t('boards.plan.label')} hint={t('boards.plan.hint')}>
          <Toggle label={t('boards.plan.label')} checked={board.planRequired} onChange={(v) => void patch(board.id, { planRequired: v })} />
        </Row>
      </Card>
      <AiInstructionCard boardId={board.id} workspaceId={board.workspaceId} findDuplicates={board.aiFindDuplicates} />
      <Card title={t('boards.set.archiveCard')} footer={t('boards.set.autoArchiveHint')}>
        <Row label={t('boards.set.autoArchive')}>
          <Select value={String(board.autoArchiveDays)} onChange={(e) => void patch(board.id, { autoArchiveDays: Number(e.target.value) })} aria-label={t('boards.set.autoArchive')} data-testid="auto-archive">
            {[0, 7, 14, 30, 60, 90].map((d) => (
              <option key={d} value={d}>
                {d ? t('boards.set.days', { n: d }) : t('boards.set.never')}
              </option>
            ))}
          </Select>
        </Row>
      </Card>
    </>
  );
}

const AI_INSTRUCTION_MAX = 4000;

/**
 * «Инструкция для ИИ» (CBF-68, ADR-0118): how smart tasks of this board are written. It is not
 * in the board lists or events — GET /api/boards/{id} (VIEW_BOARD) — so the card loads it; one
 * PATCH on «Сохранить». Writable on any plan; smart tasks run on Business only (CBF-69), so
 * without it the card says so. «Искать дубли за 2 недели» (CBF-75, ADR-0123) is a board field
 * (in the lists too): one PATCH per switch.
 */
function AiInstructionCard({ boardId, workspaceId, findDuplicates }: { boardId: string; workspaceId: string; findDuplicates: boolean }): ReactNode {
  const planAI = useWorkspaces((s) => planHasAI(s.byId[workspaceId]?.ws.plan));
  const [saved, setSaved] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    boardsApi.get(boardId, ac.signal).then(
      (r) => {
        const v = r.board?.aiInstruction ?? '';
        setSaved(v);
        setDraft(v);
      },
      (e: unknown) => {
        if (!ac.signal.aborted) toast.fail(e);
      },
    );
    return () => ac.abort();
  }, [boardId]);
  const dirty = saved !== null && draft.trim() !== saved;
  const save = async (): Promise<void> => {
    if (!dirty || busy) return;
    setBusy(true);
    const b = await updateBoard(boardId, { aiInstruction: draft.trim() });
    setBusy(false);
    if (!b) return;
    setSaved(b.aiInstruction);
    setDraft(b.aiInstruction);
    toast.success(t('smart.instruction.saved'));
  };
  return (
    <Card title={t('smart.instruction.card')} footer={t('smart.instruction.hint')}>
      <div className="flex flex-col gap-2 px-3 py-2.5" data-testid="board-ai-instruction">
        <label className="text-body" htmlFor={`ai-instr-${boardId}`}>
          {t('smart.instruction.label')}
        </label>
        {planAI ? null : (
          <span id={`ai-instr-plan-${boardId}`} className="inline-flex items-center gap-1.5 text-caption text-muted" data-testid="board-ai-instruction-plan">
            <Lock className="size-3.5 shrink-0" aria-hidden />
            {t('smart.instruction.plan')}
          </span>
        )}
        {saved === null ? (
          <div className="grid h-24 place-items-center">
            <Spinner />
          </div>
        ) : (
          <TextArea
            id={`ai-instr-${boardId}`}
            aria-describedby={planAI ? undefined : `ai-instr-plan-${boardId}`}
            value={draft}
            maxLength={AI_INSTRUCTION_MAX}
            rows={5}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t('smart.instruction.placeholder')}
            data-testid="board-ai-instruction-text"
          />
        )}
        <div className="flex items-center justify-between gap-3">
          <span className="text-caption tabular-nums text-faint">{t('smart.instruction.count', { n: draft.length })}</span>
          <Button size="sm" onClick={() => void save()} busy={busy} disabled={!dirty} data-testid="board-ai-instruction-save">
            {t('smart.instruction.save')}
          </Button>
        </div>
      </div>
      <Row label={t('smart.dup.label')} hint={t('smart.dup.hint')}>
        <Toggle label={t('smart.dup.label')} checked={findDuplicates} onChange={(v) => void patch(boardId, { aiFindDuplicates: v })} />
      </Row>
    </Card>
  );
}

// ------------------------------------------------------------------ features (ADR-0058 §3)

/**
 * «Фичи»: every switchable feature of the board (data of a switched-off one is kept and comes
 * back when it is on again) and the estimate scale. MANAGE_BOARD; one PATCH per change.
 */
function FeaturesTab({ board }: { board: Board }): ReactNode {
  const disabled = board.disabledFeatures;
  const scale = board.estimateScale || EstimateScale.FIBONACCI;
  return (
    <>
      <Card title={t('boards.feat.card')} footer={t('boards.feat.footer')}>
        <div data-testid="board-features">
          {FEATURES.map((f) => (
            <Row key={f.feature} label={t(f.label)} hint={t(f.hint)}>
              <Toggle label={t(f.label)} checked={featureOn(disabled, f.feature)} onChange={(v) => void setBoardFeatures(board.id, withFeature(disabled, f.feature, v))} />
            </Row>
          ))}
        </div>
      </Card>
      {featureOn(disabled, BoardFeature.APPROVALS) && <ApprovalNotifyCard boardId={board.id} delay={board.approvalNotifyDelaySeconds} holds={gateHolds(board.approvalGate)} />}
      <Card title={t('boards.scale.card')} footer={t('boards.scale.footer')}>
        <Row label={t('boards.scale.label')}>
          <Select value={String(scale)} onChange={(e) => void setEstimateScale(board.id, asEnum(EstimateScale, Number(e.target.value)))} aria-label={t('boards.scale.label')} data-testid="estimate-scale">
            {ESTIMATE_SCALES.map((x) => (
              <option key={x.scale} value={x.scale}>
                {t(x.label)}
              </option>
            ))}
          </Select>
        </Row>
      </Card>
    </>
  );
}

/** The delays of the approval notice (ADR-0082), seconds; the server refuses others. */
const APPROVAL_NOTIFY_DELAYS = [0, 60, 300, 900, 1800, 3600] as const;

const delayLabel = (secs: number): string =>
  secs === 0 ? t('boards.approvalNotify.now') : secs === 3600 ? t('boards.approvalNotify.hour') : t('boards.approvalNotify.min', { n: secs / 60 });

/**
 * «Согласование» while APPROVALS is on: «Согласование держит переходы» (ADR-0160, on = HOLD) and
 * «Уведомлять согласующих» (ADR-0082); one PATCH per change.
 */
const ApprovalNotifyCard = memo(function ApprovalNotifyCard({ boardId, delay, holds }: { boardId: string; delay: number; holds: boolean }): ReactNode {
  return (
    <Card title={t('boards.approvalNotify.card')} footer={t('boards.approvalNotify.hint')}>
      <Row label={t('boards.approvalGate.label')} hint={t('boards.approvalGate.hint')}>
        <Toggle label={t('boards.approvalGate.label')} checked={holds} onChange={(v) => void patch(boardId, { approvalGate: v ? ApprovalGate.HOLD : ApprovalGate.OFF })} />
      </Row>
      <Row label={t('boards.approvalNotify.label')}>
        <Select
          value={String(delay)}
          onChange={(e) => void patch(boardId, { approvalNotifyDelaySeconds: Number(e.target.value) })}
          aria-label={t('boards.approvalNotify.label')}
          data-testid="approval-notify-delay"
        >
          {APPROVAL_NOTIFY_DELAYS.map((d) => (
            <option key={d} value={d}>
              {delayLabel(d)}
            </option>
          ))}
        </Select>
      </Row>
    </Card>
  );
});

// ------------------------------------------------------------------ webhook (ADR-0058 §4)

const tsText = (ts: Parameters<typeof timestampDate>[0] | undefined): string => (ts ? fmt.full(timestampDate(ts)) : '');

/**
 * «Вебхук»: one https address per board that gets every change of its tasks as JSON. The secret
 * is shown once, right after a save; «Проверить» sends a ping; the status tells the last
 * delivery, the failure and why delivery is paused. Business plan only: below it the form is
 * locked (a configured webhook stays, paused — ADR-0058 §5).
 */
function WebhookTab({ board }: { board: Board }): ReactNode {
  const allowed = useWorkspaces((s) => planHas(s.byId[board.workspaceId]?.ws.plan, 'boardWebhooks'));
  const [hook, setHook] = useState<BoardWebhook | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [shown, setShown] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    loadWebhook(board.id, ac.signal).then(
      (w) => {
        setHook(w);
        setUrl(w?.url ?? '');
        setState('ready');
      },
      () => !ac.signal.aborted && setState('error'),
    );
    return () => ac.abort();
  }, [board.id]);
  if (state === 'loading') {
    return (
      <div className="grid h-24 place-items-center">
        <Spinner />
      </div>
    );
  }
  if (state === 'error') return <p className="px-1 text-body text-danger-text">{t('boards.hook.loadFailed')}</p>;
  const save = async (): Promise<void> => {
    setBusy(true);
    const r = await saveWebhook(board.workspaceId, board.id, url.trim(), secret.trim());
    setBusy(false);
    if (!r) return;
    setHook(r.webhook);
    setSecret('');
    setShown(r.secret);
  };
  const remove = async (): Promise<void> => {
    if (!(await confirmAction(t('boards.hook.deleteTitle'), t('boards.hook.deleteText'), t('common.delete')))) return;
    if (await deleteWebhook(board.workspaceId, board.id)) {
      setHook(null);
      setUrl('');
      setShown('');
    }
  };
  const ping = async (): Promise<void> => {
    setBusy(true);
    await pingWebhook(board.workspaceId, board.id);
    setBusy(false);
    const w = await loadWebhook(board.id).catch(() => null);
    if (w) setHook(w);
  };
  const form = (
    <Card title={t('boards.hook.card')} footer={t('boards.hook.footer')}>
      <Row label={t('boards.hook.url')} hint={t('boards.hook.urlHint')}>
        <Input className="w-80" type="url" value={url} maxLength={2048} placeholder="https://" onChange={(e) => setUrl(e.target.value)} aria-label={t('boards.hook.url')} data-testid="webhook-url" />
      </Row>
      <Row label={t('boards.hook.secret')} hint={hook?.hasSecret ? t('boards.hook.secretKept') : t('boards.hook.secretHint')}>
        <Input className="w-80" value={secret} maxLength={256} placeholder={t('boards.hook.secretAuto')} onChange={(e) => setSecret(e.target.value)} aria-label={t('boards.hook.secret')} data-testid="webhook-secret" />
      </Row>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <Button size="sm" busy={busy} disabled={!/^https:\/\/\S+$/i.test(url.trim())} onClick={() => void save()} data-testid="webhook-save">
          {hook ? t('common.save') : t('boards.hook.create')}
        </Button>
        {hook ? (
          <>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void ping()} data-testid="webhook-ping">
              {t('boards.hook.ping')}
            </Button>
            <span className="flex-1" />
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => void remove()} data-testid="webhook-delete">
              <Trash2 className="size-3.5" aria-hidden /> {t('common.delete')}
            </Button>
          </>
        ) : null}
      </div>
    </Card>
  );
  return (
    <>
      {shown ? (
        <Card title={t('boards.hook.secretOnce')} footer={t('boards.hook.secretOnceHint')}>
          <div className="flex items-center gap-2 px-3 py-2" data-testid="webhook-secret-shown">
            <code className="selectable min-w-0 flex-1 truncate font-mono text-caption">{shown}</code>
            <Button size="sm" variant="secondary" onClick={() => copyText(shown, t('boards.hook.secretCopied'))}>
              <Copy className="size-3.5" aria-hidden /> {t('boards.hook.copy')}
            </Button>
          </div>
        </Card>
      ) : null}
      {allowed ? form : <PlanLock plan="business" testId="webhook-lock">{form}</PlanLock>}
      {hook ? <WebhookStatus hook={hook} board={board} /> : null}
    </>
  );
}

/** The state of the deliveries: paused (plan, archive), disabled, failing, the last success, the queue. */
function WebhookStatus({ hook, board }: { hook: BoardWebhook; board: Board }): ReactNode {
  const lines: Array<{ key: string; text: string; tone?: 'danger' | 'warn' }> = [];
  if (hook.pausedReason === BoardWebhookPauseReason.PLAN) lines.push({ key: 'plan', text: t('boards.hook.pausedPlan'), tone: 'warn' });
  if (board.archivedAt) lines.push({ key: 'archived', text: t('boards.hook.pausedArchived'), tone: 'warn' });
  if (!hook.enabled) lines.push({ key: 'off', text: t('boards.hook.disabled', { date: tsText(hook.disabledAt) }), tone: 'danger' });
  else if (hook.failingSince) lines.push({ key: 'fail', text: t('boards.hook.failing', { date: tsText(hook.failingSince) }), tone: 'danger' });
  if (hook.lastError) lines.push({ key: 'err', text: t('boards.hook.lastError', { error: hook.lastError }), tone: 'danger' });
  lines.push({ key: 'ok', text: hook.lastOkAt ? t('boards.hook.lastOk', { date: tsText(hook.lastOkAt) }) : t('boards.hook.neverOk') });
  if (hook.pending) lines.push({ key: 'queue', text: t('boards.hook.pending', { n: hook.pending }) });
  if (hook.createdBy) lines.push({ key: 'by', text: t('boards.hook.createdBy', { name: memberName(board.workspaceId, hook.createdBy) }) });
  return (
    <Card title={t('boards.hook.status')}>
      <ul className="flex flex-col gap-1 px-3 py-2.5 text-body" data-testid="webhook-status">
        {lines.map((l) => (
          <li key={l.key} className={cx('break-words', l.tone === 'danger' ? 'text-danger-text' : l.tone === 'warn' ? 'text-warn' : 'text-muted')}>
            {l.text}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ColorDot({ color, onPick, testId }: { color: number; onPick: (c: number) => void; testId?: string }): ReactNode {
  return <ColorPicker value={color} palette={PALETTE} onPick={onPick} label={t('boards.color')} colorName={colorName} colorCss={colorCss} testId={testId} />;
}

/** The icon of a status (ADR-0093): a grid of the tokens, six in a row, and «По типу» (''). */
function StatusIconPicker({ status, onPick, testId }: { status: BoardStatus; onPick: (icon: string) => void; testId?: string }): ReactNode {
  const own = (STATUS_ICONS as readonly string[]).includes(status.icon) ? (status.icon as StatusIconToken) : undefined;
  const name = (tok: StatusIconToken): string => t(`boards.icon.${tok}`);
  return (
    <GridPicker<StatusIconToken>
      items={STATUS_ICONS}
      value={own}
      cell={32}
      label={t('boards.icon')}
      itemLabel={name}
      renderItem={(tok) => <StatusIcon type={status.type} color={status.color} icon={tok} size={16} />}
      onPick={(tok) => tok !== status.icon && onPick(tok)}
      testId={testId}
      trigger={
        <button type="button" aria-label={`${t('boards.icon')}: ${name(resolveStatusIcon(status.icon, status.type))}`} className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-hover data-[state=open]:bg-active">
          <StatusIcon type={status.type} color={status.color} icon={status.icon} />
        </button>
      }
      footer={(close) => (
        <button
          type="button"
          aria-pressed={!status.icon}
          onClick={() => {
            close();
            if (status.icon) onPick('');
          }}
          className={cx('mt-2 flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-body outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent', !status.icon ? 'text-fg' : 'text-muted')}
        >
          <StatusIcon type={status.type} color={status.color} />
          <span className="flex-1 text-start">{t('boards.icon.byType')}</span>
          {!status.icon ? <Check className="size-4" aria-hidden /> : null}
        </button>
      )}
    />
  );
}

function StatusesTab({ board }: { board: Board }): ReactNode {
  const list = sortedStatuses(board);
  const [deleting, setDeleting] = useState<BoardStatus | null>(null);
  return (
    <Card title={t('boards.set.statuses')} footer={t('boards.set.statusesHint')}>
      <div className="flex flex-col" data-testid="statuses-editor">
        {list.map((s, i) => (
          // A phone has no room for one line: the name takes the first, the type and actions the second.
          <div key={s.id} className="flex h-11 items-center gap-2 border-b border-[var(--color-card-line)] px-3 last:border-b-0 mobile:h-auto mobile:flex-wrap mobile:gap-y-1 mobile:py-1.5" data-settings-row>
            <ColorDot color={s.color} onPick={(color) => void updateStatus(board.id, s.id, { color })} testId={i === 0 ? 'status-color-picker' : undefined} />
            <StatusIconPicker status={s} onPick={(icon) => void updateStatus(board.id, s.id, { icon })} testId={i === 0 ? 'status-icon-picker' : undefined} />
            <CommitInput className="w-44 mobile:w-auto mobile:min-w-0 mobile:flex-1" label={t('boards.set.name')} value={s.name} maxLength={32} onCommit={(v) => (v ? updateStatus(board.id, s.id, { name: v }).then(() => undefined) : undefined)} />
            <span className="hidden mobile:block mobile:basis-full" aria-hidden />
            <Select className="w-36 mobile:w-auto mobile:min-w-32" value={String(s.type)} onChange={(e) => void updateStatus(board.id, s.id, { type: asEnum(BoardStatusType, Number(e.target.value)) })} aria-label={t('boards.statusType')}>
              {STATUS_TYPES.map((ty) => (
                <option key={ty} value={ty}>
                  {t(STATUS_TYPE_LABEL[ty] ?? 'boards.type.unstarted')}
                </option>
              ))}
            </Select>
            <span className="flex-1" />
            <Tip label={s.isDefault ? t('boards.defaultStatus') : t('boards.makeDefault')}>
              <button
                type="button"
                aria-pressed={s.isDefault}
                aria-label={s.isDefault ? t('boards.defaultStatus') : t('boards.makeDefault')}
                onClick={() => !s.isDefault && void updateStatus(board.id, s.id, { isDefault: true })}
                className={cx('grid size-6 place-items-center rounded-full hover:bg-hover', s.isDefault ? 'text-[var(--color-role-owner)]' : 'text-faint hover:text-fg')}
              >
                <Star className="size-3.5" fill={s.isDefault ? 'currentColor' : 'none'} aria-hidden />
              </button>
            </Tip>
            <button type="button" aria-label={t('boards.moveUp')} disabled={i === 0} onClick={() => void moveStatus(board.id, s.id, i - 1)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover disabled:opacity-30">
              <ChevronUp className="size-4" aria-hidden />
            </button>
            <button type="button" aria-label={t('boards.moveDown')} disabled={i === list.length - 1} onClick={() => void moveStatus(board.id, s.id, i + 1)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover disabled:opacity-30">
              <ChevronDown className="size-4" aria-hidden />
            </button>
            <button type="button" aria-label={t('boards.deleteStatus')} disabled={s.isDefault || list.length < 2} onClick={() => setDeleting(s)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover hover:text-danger disabled:opacity-30">
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
        <div className="px-3 py-2">
          <Button variant="secondary" size="sm" onClick={() => void createStatus(board.id, { name: t('boards.newStatus'), type: BoardStatusType.UNSTARTED, color: 0xaeaeb2 })} disabled={list.length >= 20} data-testid="status-add">
            <Plus className="size-3.5" aria-hidden /> {t('boards.addColumn')}
          </Button>
        </div>
      </div>
      {deleting ? <DeleteStatusDialog boardId={board.id} status={deleting} statuses={list} onClose={() => setDeleting(null)} /> : null}
    </Card>
  );
}

function LabelsTab({ board }: { board: Board }): ReactNode {
  const [name, setName] = useState('');
  const list = [...board.labels].sort((a, b) => a.position - b.position);
  const add = (): void => {
    const n = name.trim();
    if (!n) return;
    setName('');
    void createLabel(board.id, { name: n, color: PALETTE[(list.length * 5 + 2) % PALETTE.length] ?? 0x0a84ff });
  };
  return (
    <Card title={t('boards.set.labels')}>
      <div className="flex flex-col" data-testid="labels-editor">
        {list.map((l) => (
          <div key={l.id} className="flex h-11 items-center gap-2 border-b border-[var(--color-card-line)] px-3" data-settings-row>
            <ColorDot color={l.color} onPick={(color) => void updateLabel(board.id, l.id, { color })} />
            <CommitInput className="w-56" label={t('boards.set.name')} value={l.name} maxLength={32} onCommit={(v) => (v ? updateLabel(board.id, l.id, { name: v }).then(() => undefined) : undefined)} />
            <span className="flex-1" />
            <button type="button" aria-label={t('common.delete')} onClick={() => void deleteLabel(board.id, l.id)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover hover:text-danger">
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
        <form
          className="flex items-center gap-2 px-3 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <Input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder={t('boards.labelName')} className="w-56" data-testid="label-name" />
          <Button variant="secondary" size="sm" type="submit" disabled={!name.trim() || list.length >= 50}>
            <Plus className="size-3.5" aria-hidden /> {t('boards.addLabel')}
          </Button>
        </form>
      </div>
    </Card>
  );
}

function MilestonesTab({ board }: { board: Board }): ReactNode {
  const [name, setName] = useState('');
  const [due, setDue] = useState('');
  const list = [...board.milestones].sort((a, b) => a.position - b.position);
  return (
    <Card title={t('boards.set.milestones')} footer={t('boards.set.milestonesHint')}>
      <div className="flex flex-col">
        {list.map((m) => (
          <div key={m.id} className="flex h-11 items-center gap-2 border-b border-[var(--color-card-line)] px-3" data-settings-row>
            <Diamond className="size-3.5 text-muted" aria-hidden />
            <CommitInput className="w-56" label={t('boards.set.name')} value={m.name} maxLength={60} onCommit={(v) => (v ? updateMilestone(board.id, m.id, { name: v }).then(() => undefined) : undefined)} />
            <input type="date" value={m.dueOn} onChange={(e) => void updateMilestone(board.id, m.id, { dueOn: e.target.value })} className="h-7 rounded-[var(--radius-control)] border border-line bg-elev px-2 text-control" aria-label={t('boards.f.dueOn')} />
            <span className="flex-1" />
            <button type="button" aria-label={t('common.delete')} onClick={() => void deleteMilestone(board.id, m.id)} className="grid size-6 place-items-center rounded-full text-muted hover:bg-hover hover:text-danger">
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          </div>
        ))}
        <form
          className="flex items-center gap-2 px-3 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            void createMilestone(board.id, { name: name.trim(), dueOn: due });
            setName('');
            setDue('');
          }}
        >
          <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={t('boards.milestoneName')} className="w-56" />
          <input type="date" value={due} onChange={(e) => setDue(e.target.value)} className="h-7 rounded-[var(--radius-control)] border border-line bg-elev px-2 text-control" aria-label={t('boards.f.dueOn')} />
          <Button variant="secondary" size="sm" type="submit" disabled={!name.trim()}>
            <Plus className="size-3.5" aria-hidden /> {t('boards.addMilestone')}
          </Button>
        </form>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ access

const BITS: ReadonlyArray<{ bit: bigint; label: 'boards.perm.view' | 'boards.perm.create' | 'boards.perm.edit' | 'boards.perm.manage'; hint: 'boards.perm.viewHint' | 'boards.perm.createHint' | 'boards.perm.editHint' | 'boards.perm.manageHint' }> = [
  { bit: VIEW_BOARD, label: 'boards.perm.view', hint: 'boards.perm.viewHint' },
  { bit: CREATE_TASKS, label: 'boards.perm.create', hint: 'boards.perm.createHint' },
  { bit: EDIT_TASKS, label: 'boards.perm.edit', hint: 'boards.perm.editHint' },
  { bit: MANAGE_BOARD, label: 'boards.perm.manage', hint: 'boards.perm.manageHint' },
];

const key = (o: Pick<OverrideDraft, 'targetType' | 'targetId'>): string => `${o.targetType}:${o.targetId}`;

/**
 * «Позванные по карточкам: N» on a closed board (ADR-0076): the members who see it only through
 * cards they were invited to (assignee, approver, watcher). Its own fetch: nothing else re-renders.
 */
function TaskScopedCount({ boardId }: { boardId: string }): ReactNode {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void boardsApi
      .permissions(boardId)
      .then((r) => live && setN(r.taskScopedCount))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [boardId]);
  if (n === null) return null;
  return (
    <Tip label={t('boards.invitedByCardsHint')}>
      <p className="mt-2 text-caption text-muted" tabIndex={0} data-testid="board-access-invited">
        {t('boards.invitedByCards', { n })}
      </p>
    </Tip>
  );
}

const draftsOf = (b: Board): OverrideDraft[] => b.permissionOverrides.map((o) => ({ targetType: o.targetType, targetId: o.targetId, allow: o.allow, deny: o.deny }));

/** How many managers «whom to ask» names before «и ещё N». */
const WHO_NAMES = 5;

/**
 * CBF-266: whom to ask — one line under the creator in a read-only «Доступ». A viewer of the whole
 * board gets the names (lib/boards/access boardManagers over the overrides they already hold); a
 * task-scoped viewer has no overrides, so the line stays generic. Its own subscription to the
 * member list: nothing else re-renders with it.
 */
function WhoChangesAccess({ board, restricted }: { board: Board; restricted: boolean }): ReactNode {
  const members = useWorkspaces((s) => s.byId[board.workspaceId]?.members);
  const roles = useWorkspaces((s) => s.byId[board.workspaceId]?.roles);
  // The owner's «видит приватное» decides whether the owner manages a private board.
  const sees = useOwnerSeesPrivate(board.workspaceId);
  const text = useMemo(() => {
    const generic = t(restricted ? 'boards.access.whoPrivate' : 'boards.access.whoPublic');
    if (board.taskScoped || !members || !roles) return generic;
    // This viewer is read-only by the server's word: never name them, whatever the local count says.
    const me = myUserId();
    const who = boardManagers(board, roles, Object.values(members), sees).filter((m) => m.user?.id !== me);
    if (!who.length) return generic;
    const names = who
      .slice(0, WHO_NAMES)
      .map((m) => m.nickname || m.user?.displayName || '')
      .join(', ');
    return who.length > WHO_NAMES ? t('boards.access.whoNamedMore', { names, n: who.length - WHO_NAMES }) : t('boards.access.whoNamed', { names });
  }, [board, members, roles, restricted, sees]);
  return (
    <p className="flex items-start gap-1.5 pt-1 text-caption text-muted" data-testid="board-access-who">
      <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}

/** CBF-266: an override bit as text in the read-only table (the TriToggle's names). */
function TriValue({ value }: { value: Tri }): ReactNode {
  const Icon = value === 'allow' ? Check : value === 'deny' ? X : Minus;
  const tone = value === 'allow' ? 'text-ok' : value === 'deny' ? 'text-danger-text' : 'text-muted';
  return (
    <span className={cx('inline-flex items-center gap-1 text-body', tone)} data-testid="board-access-value">
      <Icon className="size-4 shrink-0" aria-hidden />
      {t(value === 'allow' ? 'perm.allow' : value === 'deny' ? 'perm.deny' : 'perm.inherit')}
    </span>
  );
}

/**
 * «Доступ» (the room access UI, ADR-0042 §2): targets on the left, the four board bits on the right.
 * CBF-266: every viewer of the board opens it. Without MANAGE_BOARD it is read-only — the level as
 * text, the creator, whom to ask, the targets that have rules with their bits as text; no picker,
 * ×, take-over or invited count. A task-scoped viewer gets the creator, the owner and whom to ask
 * only: the server sends them no overrides (boards.ScopedForm).
 */
function AccessTab({ board }: { board: Board }): ReactNode {
  const readOnly = !mayManageAccess(board.permissions);
  const reduced = board.taskScoped;
  const entry = useWorkspaces((s) => s.byId[board.workspaceId]);
  const roles = useMemo(() => entry?.roles ?? [], [entry?.roles]);
  const members = entry?.members;
  const [local, setDrafts] = useState<OverrideDraft[]>(() => draftsOf(board));
  // Read-only follows the board live (BOARD_UPDATE); the editor keeps its own drafts while saving.
  const live = useMemo(() => draftsOf(board), [board]);
  const drafts = readOnly ? live : local;
  const memberRole = roles.find((r) => r.builtin === WorkspaceRole.MEMBER)?.id ?? 'member';
  const [selected, setSelected] = useState(`${PermissionTargetType.ROLE}:${memberRole}`);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  // A private board (ADR-0058 addendum 2026-10-14): admins and the owner are plain members there —
  // their roles become targets; the owner is fixed only while «Владелец видит приватное» is on.
  const restricted = isPrivateObject(board);
  const ownerFixed = useOwnerSeesPrivate(board.workspaceId);
  const targetable = useCallback(
    (r: Pick<Role, 'builtin'>): boolean => (restricted ? !(ownerFixed && r.builtin === WorkspaceRole.OWNER) : !isFullRole(r)),
    [ownerFixed, restricted],
  );
  const targets = useMemo(() => {
    // Read-only lists only the roles that have a rule here: the rest is the workspace default.
    const ruled = (id: string): boolean => drafts.some((d) => d.targetType === PermissionTargetType.ROLE && d.targetId === id && (d.allow !== 0n || d.deny !== 0n));
    const rs = roles
      .filter((r) => targetable(r) && r.builtin !== WorkspaceRole.GUEST && (!readOnly || ruled(r.id)))
      .map((r) => ({ key: `${PermissionTargetType.ROLE}:${r.id}`, type: PermissionTargetType.ROLE, id: r.id, label: `@${roleName(r)}`, role: r }));
    const us = drafts.filter((d) => d.targetType === PermissionTargetType.USER).map((d) => ({ key: key(d), type: d.targetType, id: d.targetId, label: memberName(board.workspaceId, d.targetId), role: undefined }));
    return [...rs, ...us];
  }, [roles, drafts, board.workspaceId, targetable, readOnly]);
  const current = targets.find((x) => x.key === selected) ?? targets[0];
  const draft = drafts.find((d) => current && key(d) === current.key);
  // Without «Видеть доску» (ADR-0115): neutral VIEW_BOARD gives nothing on a private board unless a
  // role override of the person allows it, a deny nowhere — «Создавать задачи» ✓ is create-only,
  // «Править любые задачи» / «Управлять доской» ✓ do nothing (CBF-51: the rows say so).
  const member = current?.type === PermissionTargetType.USER ? members?.[current.id] : undefined;
  const viaRole = !!member && rolesOfMember(roles, member).some((r) => triOf(drafts.find((d) => d.targetType === PermissionTargetType.ROLE && d.targetId === r.id), VIEW_BOARD) === 'allow');
  const noView = lacksView(triOf(draft, VIEW_BOARD), restricted, viaRole);
  const save = (next: OverrideDraft[]): void => {
    setDrafts(next);
    setBusy(true);
    void boardsApi
      .setPermissions(board.id, { overrides: compactDrafts(next).map((d) => create(RoomPermissionOverrideSchema, d)) })
      .then((r) => r.board && useBoards.getState().upsertBoard(r.board))
      .catch((e: unknown) => {
        toast.fail(e, t('boards.err.save'));
        setDrafts(board.permissionOverrides.map((o) => ({ targetType: o.targetType, targetId: o.targetId, allow: o.allow, deny: o.deny })));
      })
      .finally(() => setBusy(false));
  };
  const setTri = (bit: bigint, v: Tri): void => {
    if (!current) return;
    const exists = drafts.some((d) => key(d) === current.key);
    const base = exists ? drafts : [...drafts, { targetType: current.type, targetId: current.id, allow: 0n, deny: 0n }];
    save(base.map((d) => (key(d) === current.key ? withTri(d, bit, v) : d)));
  };
  // «×» of a person's row: their whole override goes at once (as every bit back to neutral) and the
  // row leaves the list; roles are always listed, never removed.
  const removeUser = (k: string): void => {
    const d = drafts.find((x) => key(x) === k);
    const next = drafts.filter((x) => key(x) !== k);
    if (current?.key === k) setSelected(`${PermissionTargetType.ROLE}:${memberRole}`);
    if (d && (d.allow !== 0n || d.deny !== 0n)) save(next);
    else setDrafts(next); // only added here, never saved
  };
  // One or two PATCHes in order (lib/permissions accessSteps); the answer carries the new overrides
  // (turning «без администраторов» on gives me a personal allow), so the drafts follow the board.
  const setLevel = (to: AccessLevel): void => {
    setBusy(true);
    void accessSteps(accessLevelOf(board), to)
      .reduce<Promise<void>>((p, body) => p.then(() => patch(board.id, body)), Promise.resolve())
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        const b = useBoards.getState().boards[board.id];
        if (b) setDrafts(b.permissionOverrides.map((o) => ({ targetType: o.targetType, targetId: o.targetId, allow: o.allow, deny: o.deny })));
        setBusy(false);
      });
  };
  const pickGroups = useMemo((): Array<PickerGroup<PeoplePickItem>> => {
    const listed = new Set(drafts.filter((d) => d.targetType === PermissionTargetType.USER).map((d) => d.targetId));
    const people = memberItems(Object.values(members ?? {}), { roles, decorate: (m) => (m.role === WorkspaceRole.GUEST ? { disabled: true, note: t('boards.perm.noGuests') } : listed.has(m.user?.id ?? '') ? { note: t('picker.listed') } : undefined) });
    const rs: RolePickItem[] = roles
      .filter((r) => targetable(r) && r.builtin !== WorkspaceRole.GUEST)
      .map((r) => ({ kind: 'role', id: `role:${r.id}`, roleId: r.id, role: r.builtin, color: r.color, label: roleName(r), note: '', search: [roleName(r), r.name] }));
    return [
      { id: 'roles', label: t('picker.roles'), items: rs },
      { id: 'members', label: t('picker.members'), items: people },
    ];
  }, [drafts, members, roles, targetable]);
  const fixed = (
    <div className="flex flex-col gap-1 px-3 pb-2" data-testid="board-access-fixed">
      {/* CBF-266: the creator on every board (a private one adds the owner while they see it). */}
      {restricted ? (
        <PrivateFixedRows workspaceId={board.workspaceId} creatorId={board.createdBy} isPrivate />
      ) : board.createdBy ? (
        <FixedAccessRow workspaceId={board.workspaceId} userId={board.createdBy} kind="creator" />
      ) : null}
      {readOnly ? <WhoChangesAccess board={board} restricted={restricted} /> : null}
      {restricted && !readOnly ? (
        <>
          <TaskScopedCount boardId={board.id} />
          <TakeOverButton
            workspaceId={board.workspaceId}
            itemOwnerId={board.createdBy}
            isPrivate
            name={board.name}
            run={() => boardsApi.takeOver(board.id).then((r) => r.board && useBoards.getState().upsertBoard(r.board))}
            testId="board-take-over"
          />
        </>
      ) : null}
    </div>
  );
  // A task-scoped viewer (CBF-266): who made the board and whom to ask, nothing of its rules.
  if (reduced) {
    return (
      <Card title={t('boards.access')}>
        <div className="pt-2" data-testid="board-access-reduced">
          {fixed}
        </div>
      </Card>
    );
  }
  const table = (
    <div className="flex gap-4 mobile:flex-col" data-testid="board-access">
      <div className="flex w-52 shrink-0 flex-col gap-0.5 mobile:w-full">
        {targets.map((x) => {
          const on = current?.key === x.key;
          const m = x.type === PermissionTargetType.USER ? members?.[x.id] : undefined;
          const user = x.type === PermissionTargetType.USER;
          return (
            <div key={x.key} className={cx('flex h-8 items-center rounded-[var(--radius-row)]', on ? 'bg-accent-strong text-accent-fg' : 'text-fg hover:bg-hover')} data-testid="board-access-target">
              <button type="button" aria-pressed={on} onClick={() => setSelected(x.key)} className={cx('flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left text-body', user && !readOnly && 'pr-0')}>
                {m ? <Avatar userId={x.id} name={x.label} {...(m.user?.avatarFileId ? { fileId: m.user.avatarFileId } : {})} size={20} /> : null}
                <span className="min-w-0 truncate">{x.label}</span>
                {x.role ? <RoleMark role={x.role.builtin} tone={on ? 'inherit' : 'role'} /> : null}
              </button>
              {user && !readOnly ? (
                <IconButton
                  size="sm"
                  label={t('perm.removeTarget', { name: x.label })}
                  className={cx('mr-0.5', on && 'text-accent-fg hover:text-accent-fg')}
                  disabled={busy}
                  onClick={() => removeUser(x.key)}
                  data-testid="board-access-remove"
                >
                  <X className="size-3.5" aria-hidden />
                </IconButton>
              ) : null}
            </div>
          );
        })}
        {readOnly ? null : (
          <MemberPicker
            open={adding}
            onOpenChange={setAdding}
            groups={pickGroups}
            onSelect={(item) => {
              setAdding(false);
              if (item.kind === 'role') {
                setSelected(`${PermissionTargetType.ROLE}:${item.roleId}`);
                return;
              }
              const d: OverrideDraft = { targetType: PermissionTargetType.USER, targetId: item.userId, allow: 0n, deny: 0n };
              if (!drafts.some((x) => key(x) === key(d))) setDrafts([...drafts, d]);
              setSelected(key(d));
            }}
            placeholder={t('picker.searchPeople')}
            label={t('perm.addUser')}
            testId="board-access-picker"
          >
            <Button variant="secondary" size="sm" className="mt-2 justify-start">
              <Plus className="size-3.5" aria-hidden /> {t('perm.addUser')}
            </Button>
          </MemberPicker>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <table className="w-full overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)] text-body">
          <caption className="sr-only">{t('boards.access')}</caption>
          <tbody>
            {BITS.map((b) => (
              <tr key={b.label} className="border-b border-[var(--color-card-line)] last:border-b-0" data-settings-row>
                <th scope="row" className="px-3 py-2 text-left font-normal">
                  <span data-settings-label>{t(b.label)}</span>
                  <span className="block text-caption text-muted">{t(b.hint)}</span>
                  <AccessRowNote note={accessRowNote(b.bit, triOf(draft, b.bit), noView)} />
                </th>
                <td className="w-32 px-3 py-2 text-right">
                  {readOnly ? <TriValue value={triOf(draft, b.bit)} /> : <TriToggle label={t(b.label)} value={triOf(draft, b.bit)} onChange={(v) => setTri(b.bit, v)} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="px-1 pt-2 text-caption text-muted">{t('boards.perm.footer')}</p>
      </div>
    </div>
  );
  return (
    <>
      {/* ADR-0058 addendum 2026-10-14: «Для всех» / «Только выбранные»; read-only without MANAGE_BOARD (CBF-266). */}
      <Card title={t('boards.access')} footer={restricted ? t('boards.set.privateHint') : undefined}>
        <AccessLevelPicker value={accessLevelOf(board)} disabled={busy} onChange={(to) => setLevel(to)} kind="board" workspaceId={board.workspaceId} readOnly={readOnly} />
        {fixed}
      </Card>
      {readOnly && !targets.length ? (
        <p className="px-1 text-body text-muted" data-testid="board-access-no-rules">
          {t('boards.access.noRules')}
        </p>
      ) : (
        table
      )}
      {/* CBF-248, ADR-0182: what people without access see of this board's tasks in «Связи». */}
      <Card title={t('boards.relTitles.card')}>
        <Row label={t('boards.relTitles.label')} hint={t('boards.relTitles.hint')}>
          {readOnly ? (
            <span className="text-body text-muted" data-testid="board-rel-titles-read">
              {t(board.relationTitles ? 'boards.access.on' : 'boards.access.off')}
            </span>
          ) : (
            <Toggle label={t('boards.relTitles.label')} checked={board.relationTitles} onChange={(v) => void patch(board.id, { relationTitles: v })} />
          )}
        </Row>
      </Card>
    </>
  );
}

/** The row's note without «Видеть доску»: create-only (plain), or «не действует» (danger). */
function AccessRowNote({ note }: { note: ReturnType<typeof accessRowNote> }): ReactNode {
  if (!note) return null;
  const inert = note === 'boards.perm.needsView';
  return (
    <span className={cx('block text-caption', inert ? 'text-danger-text' : 'text-fg')} data-testid={inert ? 'board-access-needs-view' : 'board-access-create-only'}>
      {t(note)}
    </span>
  );
}

function DangerTab({ board, onDone }: { board: Board; onDone: () => void }): ReactNode {
  const [confirm, setConfirm] = useState(false);
  return (
    <Card title={t('boards.set.danger')}>
      <Row label={t('boards.archiveBoard')} hint={t('boards.archiveBoardText')}>
        <Button variant="secondary" onClick={() => void removeBoard(board.id, false).then((ok) => ok && onDone())}>
          <Archive className="size-3.5" aria-hidden /> {t('boards.archiveBoard')}
        </Button>
      </Row>
      <Row label={t('boards.deleteBoard')} hint={t('boards.deleteBoardHint')}>
        <Button variant="destructive" onClick={() => setConfirm(true)} data-testid="board-delete">
          <Trash2 className="size-3.5" aria-hidden /> {t('boards.deleteBoard')}
        </Button>
      </Row>
      {confirm ? <DeleteBoardDialog board={board} onClose={() => setConfirm(false)} onDone={onDone} /> : null}
    </Card>
  );
}

/** Deleting for good: type the board key to confirm (ADR-0042 §5). */
export function DeleteBoardDialog({ board, onClose, onDone }: { board: Board; onClose: () => void; onDone: () => void }): ReactNode {
  const [v, setV] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.deleteBoardTitle', { name: board.name })}
      description={t('boards.deleteBoardText', { key: board.key })}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            busy={busy}
            disabled={v.trim().toUpperCase() !== board.key}
            onClick={() => {
              setBusy(true);
              void removeBoard(board.id, true).then((ok) => {
                setBusy(false);
                if (ok) {
                  onClose();
                  onDone();
                }
              });
            }}
            data-testid="board-delete-confirm"
          >
            {t('boards.deleteBoard')}
          </Button>
        </>
      }
    >
      <Field label={t('boards.typeKey', { key: board.key })}>
        <Input autoFocus value={v} onChange={(e) => setV(e.target.value)} data-testid="board-delete-key" />
      </Field>
    </Modal>
  );
}

// ------------------------------------------------------------------ create

const TEMPLATES: ReadonlyArray<{ v: BoardTemplate; label: 'boards.tpl.simple' | 'boards.tpl.dev' | 'boards.tpl.empty'; hint: 'boards.tpl.simpleHint' | 'boards.tpl.devHint' | 'boards.tpl.emptyHint' }> = [
  { v: BoardTemplate.SIMPLE, label: 'boards.tpl.simple', hint: 'boards.tpl.simpleHint' },
  { v: BoardTemplate.DEVELOPMENT, label: 'boards.tpl.dev', hint: 'boards.tpl.devHint' },
  { v: BoardTemplate.EMPTY, label: 'boards.tpl.empty', hint: 'boards.tpl.emptyHint' },
];

/** «+ Доска» (CREATE_BOARDS, ADR-0048): name, key (derived when empty), emoji, private, template. */
export function CreateBoardDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }): ReactNode {
  const [name, setName] = useState('');
  const [boardKey, setKey] = useState('');
  const [emoji, setEmoji] = useState('📋');
  const [level, setLevel] = useState<AccessLevel>('all');
  const [chosen, setChosen] = useState<Chosen[]>([]);
  const priv = level === 'private';
  const [tpl, setTpl] = useState<BoardTemplate>(BoardTemplate.SIMPLE);
  const [busy, setBusy] = useState(false);
  const submit = (): void => {
    if (!name.trim()) return;
    setBusy(true);
    void createBoard(workspaceId, {
      name: name.trim(),
      key: boardKey.trim().toUpperCase(),
      emoji,
      isPrivate: priv,
      template: tpl,
      ...(priv ? chosenIds(chosen) : {}),
    }).then((b) => {
      setBusy(false);
      if (!b) return;
      onClose();
      openBoard(workspaceId, b.id);
    });
  };
  return (
    <Modal
      open
      onClose={onClose}
      title={t('boards.newBoard')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={submit} busy={busy} disabled={!name.trim()} data-testid="create-board-submit">
            {t('common.create')}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        data-testid="create-board"
      >
        <div className="flex items-end gap-2">
          <EmojiPicker label={t('boards.set.emoji')} inModal onPick={setEmoji} closeOnPick>
            <button type="button" className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-control)] border border-line text-headline hover:bg-hover">
              {emoji}
            </button>
          </EmojiPicker>
          <div className="min-w-0 flex-1">
            <Field label={t('boards.set.name')}>
              <Input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} data-testid="create-board-name" />
            </Field>
          </div>
          <div className="w-24">
            <Field label={t('boards.set.key')}>
              <Input value={boardKey} maxLength={6} placeholder="AUTO" onChange={(e) => setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} data-testid="create-board-key" />
            </Field>
          </div>
        </div>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="pb-1.5 text-caption font-medium text-muted">{t('boards.template')}</legend>
          {TEMPLATES.map((x) => (
            <label key={x.v} className={cx('flex cursor-default items-start gap-2.5 rounded-[var(--radius-card)] border px-3 py-2', tpl === x.v ? 'border-accent bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)]' : 'border-line hover:bg-hover')}>
              <input type="radio" name="tpl" checked={tpl === x.v} onChange={() => setTpl(x.v)} className="mt-1 accent-[var(--color-accent)]" />
              <span className="flex flex-col">
                <span className="text-body font-medium">{t(x.label)}</span>
                <span className="text-caption text-muted">{t(x.hint)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {/* Two levels (ADR-0058 addendum 2026-10-14): «Для всех» / «Только выбранные» with the people and roles to add. */}
        <div className="flex flex-col overflow-hidden rounded-[var(--radius-card)] bg-[var(--color-card)]">
          <AccessLevelPicker value={level} onChange={setLevel} disabled={busy} kind="board" workspaceId={workspaceId} />
          {priv ? (
            <div className="px-3 pb-3">
              <ChosenList workspaceId={workspaceId} value={chosen} onChange={setChosen} noGuests testId="board-create-chosen" />
            </div>
          ) : null}
        </div>
      </form>
    </Modal>
  );
}
