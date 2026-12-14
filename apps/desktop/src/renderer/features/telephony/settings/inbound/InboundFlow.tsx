import { SipInboundMode, SipRegistrationStatus, type SipRegistration, type SipSchedule, type SipSettings } from '@calaba/protocol';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Clock, Phone } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { cx } from '../../../../components/ui';
import { t, useLocale } from '../../../../i18n';
import { describeError } from '../../../../lib/api/errors';
import { api } from '../../../../lib/api/endpoints';
import { fmt } from '../../../../lib/format';
import { formatPhone } from '../../../../lib/sip';
import { targetInit, targetValue } from '../../../../lib/sipPbx';
import { reportPlanError } from '../../../../services/plan';
import { toast } from '../../../../stores/toasts';
import { useMemberName } from '../../../../stores/workspaces';
import { formatDuration, useNow } from '../../../shell/voiceFormat';
import { Exchange, GroupsCard, MenusCard, WithExchange, type ExchangeLists } from '../Exchange';
import { openAt, weekSummary } from '../hours';
import { FORM_INBOUND, FORM_SCHEDULE, pushTelSettings, useTelSettingsUi } from '../pages';
import { DAY_SHORT, DEFAULT_TZ, SchedulePage, hoursOf, scheduleKey } from '../Schedule';
import { TargetField } from '../Targets';
import { StateDot, usePhoneSettings } from '../ui';
import { buildFlow, type Flow, type FlowLink, type FlowNode, type RefWhere } from './flowTree';
import { Line, LeafCard, LinkLabel, NodeCard, TreeNode, type NodeEnv } from './FlowNode';

/*
 * «Настройки телефонии → Входящие звонки» (CBF-314 C6; MANAGE_INTEGRATIONS): what happens to an
 * inbound call, on one page — ① the company number (takes calls, how they arrive, the
 * registration), ② the working hours (and where an off-hours call goes), ③ where the call goes:
 * the entry point and the tree of menus and groups under it (flowTree.ts), then «Все группы» and
 * «Все меню» — the unused ones too, so nothing of the old four pages is lost. Every step is
 * changed in place: «Изменить» unfolds the existing form (inbound, schedule, group, menu — same
 * fields, same requests) inside its card, one at a time; a phone opens the form's screen. The
 * entry point («Куда попадает звонок») changes from its <select> at once (PUT …/sip/inbound with
 * the saved fields, the mode and the registration kept). Data: the settings and the three lists
 * the old pages read — no request of its own.
 */

export function InboundFlow({ workspaceId, settings }: { workspaceId: string; settings: SipSettings }): ReactNode {
  return <WithExchange workspaceId={workspaceId}>{(lists) => <FlowPage workspaceId={workspaceId} settings={settings} lists={lists} />}</WithExchange>;
}

function FlowPage({ workspaceId, settings, lists }: { workspaceId: string; settings: SipSettings; lists: ExchangeLists }): ReactNode {
  useLocale();
  const phone = usePhoneSettings();
  const { exts, groups, menus } = lists;
  const flow = useMemo(() => buildFlow({ entry: settings.inboundTarget, schedule: settings.schedule, exts, groups, menus }), [settings.inboundTarget, settings.schedule, exts, groups, menus]);
  // The unfolded node, and the nodes whose forms stay mounted (hidden) with their drafts. Arriving
  // from the broken bar («Открыть входящие звонки») the company number's form is open at once.
  const [arrival] = useState(() => (phone ? null : (useTelSettingsUi.getState().focus?.node ?? null)));
  const [open, setOpen] = useState<string | null>(arrival);
  const [kept, setKept] = useState<readonly string[]>(arrival ? [arrival] : []);
  useEffect(() => {
    // Taken once: the next visit opens with everything folded.
    if (useTelSettingsUi.getState().focus) useTelSettingsUi.getState().focusNode(null);
    if (arrival) document.querySelector(`[data-flow-key="${arrival}"]`)?.scrollIntoView({ block: 'start' });
  }, [arrival]);
  const onToggle = useCallback((key: string) => {
    setOpen((cur) => (cur === key ? null : key));
    setKept((k) => (k.includes(key) ? k : [...k, key]));
  }, []);
  const onDone = useCallback((key: string) => {
    setOpen((cur) => (cur === key ? null : cur));
    setKept((k) => k.filter((x) => x !== key));
  }, []);
  // A reference to a menu or group shown only in the lists: open it there (the desktop's list form).
  const [listOpen, setListOpen] = useState<{ of: 'menu' | 'group'; id: string; n: number } | null>(null);
  const onJump = useCallback(
    (of: 'menu' | 'group', id: string, where: RefWhere) => {
      if (where === 'list') {
        if (phone) pushTelSettings(`${of}:${id}`);
        else setListOpen((cur) => ({ of, id, n: (cur?.n ?? 0) + 1 }));
        return;
      }
      document.querySelector(`[data-flow-key="${of}:${id}"]`)?.scrollIntoView({ block: 'center' });
    },
    [phone],
  );
  const env = useMemo<NodeEnv>(() => ({ workspaceId, lists, phone, onToggle, onDone, onJump }), [workspaceId, lists, phone, onToggle, onDone, onJump]);
  const groupOpen = listOpen?.of === 'group' ? listOpen : null;
  const menuOpen = listOpen?.of === 'menu' ? listOpen : null;
  return (
    <div className="flex flex-col gap-6" data-testid="tel-inbound-flow">
      <Summary workspaceId={workspaceId} settings={settings} flow={flow} />
      <ol className="flex min-w-0 flex-col" aria-label={t('tset.page.inbound')}>
        <Step n={1} title={t('tset.flow.number')}>
          <NumberNode settings={settings} env={env} open={open === 'number'} kept={kept.includes('number')} />
        </Step>
        <Step n={2} title={t('tset.flow.hours')}>
          <HoursNode settings={settings} flow={flow} env={env} open={open === 'hours'} kept={kept.includes('hours')} />
        </Step>
        <Step n={3} title={t('tset.flow.entry')} action={phone ? null : <EntryField workspaceId={workspaceId} settings={settings} lists={lists} />}>
          {flow.entry.kind === 'node' ? <Subtree node={flow.entry.node} env={env} open={open} kept={kept} /> : <LeafCard link={flow.entry} env={env} testId="tel-flow-entry-leaf" />}
        </Step>
      </ol>
      <section className="flex flex-col gap-6" data-flow-list="group">
        <GroupsCard workspaceId={workspaceId} exts={exts} groups={groups} menus={menus} title={`${t('tset.flow.allGroups')} (${groups.length})`} openRequest={groupOpen} />
      </section>
      <section className="flex flex-col gap-6" data-flow-list="menu">
        <MenusCard workspaceId={workspaceId} exts={exts} groups={groups} menus={menus} title={`${t('tset.flow.allMenus')} (${menus.length})`} openRequest={menuOpen} />
      </section>
    </div>
  );
}

/** A step of the path: the number in a circle on the connecting line, the title, its card(s). */
function Step({ n, title, action, children }: { n: number; title: string; action?: ReactNode; children: ReactNode }): ReactNode {
  return (
    <li className={cx('relative flex min-w-0 flex-col', n > 1 && "pt-4 before:absolute before:left-5 before:top-0 before:h-4 before:w-px before:bg-line before:content-['']")} data-testid={`tel-flow-step-${n}`}>
      <div className="relative flex min-h-7 items-center gap-2 pl-2.5 after:absolute after:left-5 after:top-full after:h-1.5 after:w-px after:bg-line after:content-['']">
        <span className="relative grid size-5 shrink-0 place-items-center rounded-full border border-line bg-[var(--color-sheet-pane)] text-micro font-semibold tabular-nums text-muted" aria-hidden>
          {n}
        </span>
        <h3 className="min-w-0 flex-1 truncate text-caption font-semibold text-muted">{title}</h3>
        {action}
      </div>
      <div className="mt-1.5 flex min-w-0 flex-col">{children}</div>
    </li>
  );
}

/** The child nodes of a node (each expanded once by construction). */
function childrenOf(node: FlowNode): FlowNode[] {
  const links: FlowLink[] = node.kind === 'menu' ? [...node.keys.map((k) => k.to), node.noInput] : node.fallback ? [node.fallback.to] : [];
  return links.flatMap((l) => (l.kind === 'node' ? [l.node] : []));
}

/**
 * A node and its children nested under it: 24 px in (12 on a phone), a vertical line from the
 * parent's icon and a tick into each child's head; the last child's line stops at its tick.
 */
const CHILD =
  "relative pl-6 pt-2 before:absolute before:left-0 before:top-0 before:h-full before:w-px before:bg-line before:content-[''] last:before:h-[34px] after:absolute after:left-0 after:top-[34px] after:h-px after:w-6 after:bg-line after:content-[''] mobile:pl-3 mobile:after:w-3";

function Subtree({ node, env, open, kept }: { node: FlowNode; env: NodeEnv; open: string | null; kept: readonly string[] }): ReactNode {
  const children = childrenOf(node);
  return (
    <>
      <TreeNode node={node} open={open === node.key} kept={kept.includes(node.key)} env={env} />
      {children.length ? (
        <ul className="ml-5 flex min-w-0 flex-col mobile:ml-3">
          {children.map((c) => (
            <li key={c.key} className={CHILD}>
              <Subtree node={c} env={env} open={open} kept={kept} />
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** ① The company number: takes calls or not, how they arrive, the registration's state. */
function NumberNode({ settings, env, open, kept }: { settings: SipSettings; env: NodeEnv; open: boolean; kept: boolean }): ReactNode {
  const on = settings.inboundEnabled && settings.inboundSaved;
  const register = settings.inboundMode === SipInboundMode.REGISTER;
  const reg = settings.inboundSaved && register ? registration(settings.registration) : null;
  return (
    <NodeCard
      anchor="number"
      icon={Phone}
      title={<span className="tabular-nums">{settings.callerId ? formatPhone(settings.callerId) : '—'}</span>}
      meta={
        <span className="flex items-center gap-1.5" data-testid="tel-flow-number-state">
          <StateDot tone={on ? 'ok' : 'off'} />
          {t(on ? 'tset.flow.on' : settings.inboundSaved ? 'tset.flow.off' : 'tset.flow.notSaved')}
        </span>
      }
      warn={reg?.error === true || !settings.inboundAvailable}
      lines={
        <>
          {settings.inboundSaved ? (
            <Line testId="tel-flow-number-mode">
              {t(register ? 'pbx.in.modeRegister' : 'pbx.in.modeDirect')}
              {reg ? (
                <>
                  {' · '}
                  <span className={reg.tone} data-testid="tel-flow-reg">
                    {reg.text}
                  </span>
                </>
              ) : null}
            </Line>
          ) : null}
          {settings.inboundAvailable ? null : (
            <Line warn testId="sip-inbound-off">
              {t('pbx.inboundOff')}
            </Line>
          )}
        </>
      }
      open={open}
      form={kept ? <Exchange workspaceId={env.workspaceId} settings={settings} part="inbound" /> : null}
      editable={settings.inboundAvailable}
      phone={env.phone}
      onToggle={() => env.onToggle('number')}
      onOpenScreen={() => pushTelSettings(FORM_INBOUND)}
      testId="tel-flow-number"
      well
    />
  );
}

/** The registration's state in words (the form's own line, ADR-0121 §8). */
function registration(reg: SipRegistration | undefined): { text: string; tone: string; error: boolean } {
  switch (reg?.status ?? SipRegistrationStatus.OFF) {
    case SipRegistrationStatus.REGISTERED:
      return { text: t('pbx.in.reg.registered', { time: reg?.expiresAt ? fmt.time(timestampDate(reg.expiresAt)) : '—' }), tone: 'text-ok', error: false };
    case SipRegistrationStatus.REGISTERING:
      return { text: t('pbx.in.reg.registering'), tone: 'text-muted', error: false };
    case SipRegistrationStatus.FAILED:
      return { text: t('pbx.in.reg.failed', { error: reg?.error.startsWith('auth') ? t('pbx.in.reg.failedAuth') : reg?.error || '—' }), tone: 'text-danger-text', error: true };
    case SipRegistrationStatus.UNAVAILABLE:
      return { text: t('pbx.in.reg.unavailable'), tone: 'text-danger-text', error: true };
    default:
      return { text: t('pbx.in.reg.off'), tone: 'text-muted', error: false };
  }
}

/** ② The working hours: the week, the calendar, where an off-hours call goes (after its notice). */
function HoursNode({ settings, flow, env, open, kept }: { settings: SipSettings; flow: Flow; env: NodeEnv; open: boolean; kept: boolean }): ReactNode {
  const s = settings.schedule;
  const on = !!s?.enabled;
  const ru = !!s?.productionCalendarRu;
  const week = on ? weekSummary(hoursOf(s), DAY_SHORT.map((k) => t(k))) || t('tset.sched.noHours') : t('tset.sched.off');
  const off = flow.offHours;
  return (
    <NodeCard
      anchor="hours"
      icon={Clock}
      title={week}
      meta={on && ru ? t('tset.sched.ruShort') : null}
      warn={off?.kind === 'missing'}
      lines={
        off ? (
          <Line warn={off.kind === 'missing'} testId="tel-flow-off-hours">
            {t('tset.flow.offHours')} <LinkLabel link={off} env={env} />
            {s?.noticeFileId ? <> · {t('tset.flow.notice', { time: formatDuration(s.noticeDurationMs) })}</> : null}
          </Line>
        ) : null
      }
      open={open}
      form={kept ? <SchedulePage key={scheduleKey(settings)} workspaceId={env.workspaceId} settings={settings} lists={env.lists} /> : null}
      phone={env.phone}
      onToggle={() => env.onToggle('hours')}
      onOpenScreen={() => pushTelSettings(FORM_SCHEDULE)}
      testId="tel-flow-hours"
      well
      clamp={false}
    />
  );
}

/**
 * ③ The entry point as a <select> (desktop): saved at once — PUT …/sip/inbound with the saved
 * switch and addresses, the mode and the registration unset (the server keeps them). Off until
 * the inbound calls are saved once (the company number's form does that).
 */
function EntryField({ workspaceId, settings, lists }: { workspaceId: string; settings: SipSettings; lists: ExchangeLists }): ReactNode {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (target: string) => api.sip.saveInbound(workspaceId, { enabled: settings.inboundEnabled, target: targetInit(target === 'missing' ? 'hangup' : target), allowedCidrs: settings.inboundAllowedCidrs }),
    onSuccess: () => {
      toast.info(t('pbx.saved'));
      void qc.invalidateQueries({ queryKey: ['sip', workspaceId] });
    },
    onError: (e) => {
      if (!reportPlanError(e, workspaceId)) toast.error(describeError(e).text);
    },
  });
  const ready = settings.inboundAvailable && settings.inboundSaved;
  return (
    <fieldset disabled={!ready || save.isPending} className="min-w-0 shrink" title={ready ? undefined : t('tset.flow.saveFirst')}>
      <TargetField value={targetValue(settings.inboundTarget) || 'hangup'} onChange={(v) => save.mutate(v)} {...lists} label={t('tset.flow.entry')} testId="tel-flow-entry" className="max-w-64" />
    </fieldset>
  );
}

/**
 * The line under the title: what happens to a call right now. With a schedule it is a leaf with a
 * minute clock (useNow: one shared timer, asleep while the window is hidden); the production
 * calendar is the server's — then «по графику» and a note that holidays follow the calendar.
 */
function Summary({ workspaceId, settings, flow }: { workspaceId: string; settings: SipSettings; flow: Flow }): ReactNode {
  if (!settings.inboundAvailable) return null;
  const s = settings.schedule;
  if (!settings.inboundEnabled || !settings.inboundSaved) return <SummaryLine>{t('tset.flow.sum.off')}</SummaryLine>;
  if (!s?.enabled) {
    return (
      <SummaryLine>
        <Goes workspaceId={workspaceId} when={t('tset.flow.sum.always')} link={flow.entry} />
      </SummaryLine>
    );
  }
  return <SummaryNow workspaceId={workspaceId} schedule={s} flow={flow} />;
}

function SummaryNow({ workspaceId, schedule, flow }: { workspaceId: string; schedule: SipSchedule; flow: Flow }): ReactNode {
  const now = useNow(60_000);
  const calendar = schedule.productionCalendarRu;
  const open = openAt(hoursOf(schedule), schedule.timeZone || DEFAULT_TZ, new Date(now));
  const when = t(calendar ? (open ? 'tset.flow.sum.openCal' : 'tset.flow.sum.closedCal') : open ? 'tset.flow.sum.open' : 'tset.flow.sum.closed');
  return (
    <SummaryLine note={calendar ? t('tset.flow.sum.calNote') : null}>
      <Goes workspaceId={workspaceId} when={when} link={open ? flow.entry : (flow.offHours ?? flow.entry)} />
    </SummaryLine>
  );
}

function SummaryLine({ children, note = null }: { children: ReactNode; note?: string | null }): ReactNode {
  return (
    <div className="flex flex-col gap-0.5 px-1">
      <p className="text-body text-muted" data-testid="tel-flow-summary">
        {children}
      </p>
      {note ? <p className="text-caption text-faint">{note}</p> : null}
    </div>
  );
}

function Goes({ workspaceId, when, link }: { workspaceId: string; when: string; link: FlowLink }): ReactNode {
  const ext = link.kind === 'ext' ? link : null;
  const person = useMemberName(workspaceId, ext?.userId ?? '');
  switch (link.kind) {
    case 'node':
    case 'ref': {
      const of = link.kind === 'node' ? link.node.kind : link.of;
      const name = link.kind === 'node' ? link.node.name : link.name;
      return t(of === 'menu' ? 'tset.flow.sum.menu' : 'tset.flow.sum.group', { when, name });
    }
    case 'ext':
      return t('tset.flow.sum.ext', { when, name: `${person} (${link.number})` });
    default:
      return t('tset.flow.sum.hangup', { when });
  }
}
