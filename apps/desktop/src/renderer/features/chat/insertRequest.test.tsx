// @vitest-environment jsdom
import { create } from '@bufbuild/protobuf';
import { InlineButtonKind, InlineKeyboardSchema, MessageSchema, PERMISSION_BITS, RoomSchema, RoomType, type InlineKeyboard } from '@calaba/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertIntoComposer, needsEditor, visibleText, withInserted } from './insertRequest';

/** CBF-355, ADR-0201: a bot's «insert text» button fills the composer and sends nothing. */
vi.mock('../../platform', () => ({ platform: { kind: 'electron', app: { log: () => undefined }, menu: {} }, isWeb: false }));
const { send, interact } = vi.hoisted(() => ({ send: vi.fn(), interact: vi.fn() }));
vi.mock('../../services/chat', async (orig) => ({ ...(await orig<typeof import('../../services/chat')>()), sendMessage: send }));
vi.mock('../../lib/api/endpoints', async (orig) => {
  const m = await orig<typeof import('../../lib/api/endpoints')>();
  return { ...m, api: { ...m.api, messages: { ...m.api.messages, interact, get: () => Promise.reject(new Error('offline')) } } };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false }) as unknown as MediaQueryList;
globalThis.ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};

const ME = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a01';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a02';
const DRAFT = 'Добрый день!\n\nДоговор во вложении.\n\nС уважением, Анна';
const PERMS = PERMISSION_BITS.VIEW_ROOM | PERMISSION_BITS.SEND_MESSAGES;

let root: Root | null = null;
const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 40)));
const field = (): HTMLTextAreaElement => document.querySelector<HTMLTextAreaElement>('textarea:not([data-testid=editor-field])') as HTMLTextAreaElement;
const editor = (): HTMLTextAreaElement | null => document.querySelector<HTMLTextAreaElement>('[data-testid=editor-field]');
const status = (): string => document.querySelector('[data-testid=inline-keyboard] [role=status]')?.textContent ?? '';
const press = async (label = 'Поправить'): Promise<void> => {
  act(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label)?.click());
  await settle();
};
const type = (text: string): void =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });

const keyboard = (text = DRAFT, allowedUserIds: string[] = []): InlineKeyboard =>
  create(InlineKeyboardSchema, {
    allowedUserIds,
    rows: [{ buttons: [{ id: 'send', label: 'Отправить', data: 'v1' }, { id: 'fix', label: 'Поправить', kind: InlineButtonKind.INSERT_TEXT, text }] }],
  });

async function mount(type_: RoomType, k: InlineKeyboard, withComposer = true): Promise<void> {
  const { Composer } = await import('./Composer');
  const { InlineKeyboardView } = await import('./InlineKeyboard');
  const room = create(RoomSchema, { id: 'r', workspaceId: type_ === RoomType.DM ? '' : 'w', type: type_, name: 'общий' });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const node: ReactNode = (
    <QueryClientProvider client={new QueryClient()}>
      <InlineKeyboardView messageId="m" roomId="r" botId="bot" revision={1n} keyboard={k} canSend />
      {withComposer ? <Composer workspaceId={room.workspaceId} room={room} perms={PERMS} files={[]} setFiles={() => undefined} addFiles={() => undefined} /> : null}
    </QueryClientProvider>
  );
  act(() => root?.render(node));
}

beforeEach(async () => {
  send.mockClear();
  interact.mockReset().mockResolvedValue({ interactionId: 'i' });
  const { useSession } = await import('../../stores/session');
  const { useUi } = await import('../../stores/ui');
  const { clearAllDrafts } = await import('./drafts');
  clearAllDrafts();
  useUi.setState({ editing: null, editPlace: null, replyTo: {} });
  useSession.setState({ me: { user: { id: ME } } } as never);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('withInserted', () => {
  it('sets an empty draft, appends to a non-empty one after a blank line, keeps line breaks', () => {
    expect(withInserted('', DRAFT)).toEqual({ text: DRAFT, caret: DRAFT.length });
    expect(withInserted(' \n', DRAFT).text).toBe(DRAFT);
    const next = withInserted('моё\n', DRAFT);
    expect(next).toEqual({ text: `моё\n\n${DRAFT}`, caret: next.text.length });
    expect(withInserted('', 'a\r\n\r\nb').text).toBe('a\n\nb');
  });

  it('drops what the person would not see, keeps emoji, marks of right-to-left text and flags', () => {
    expect(visibleText('a\u200b\u202eb\u2066c\ufeff\u{E0041}\u{E0142}')).toBe('abc');
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    const seen = `👩\u200d💻 ❤\ufe0f \u200fשלום\n\tда ${flag}`;
    expect(visibleText(seen)).toBe(seen);
  });

  it('opens the editor for what the field cannot show whole', () => {
    expect(needsEditor(DRAFT)).toBe(false);
    expect(needsEditor('1\n2\n3\n4\n5\n6\n7')).toBe(true);
    expect(needsEditor('а'.repeat(601))).toBe(true);
  });
});

describe.each([
  ['a room', RoomType.TEXT],
  ['a DM', RoomType.DM],
  ['task comments', RoomType.TASK],
])('the button in %s', (_name, roomType) => {
  it('fills the empty field after the server took the press: focus, caret at the end, nothing sent', async () => {
    await mount(roomType, keyboard());
    let accept: (v: unknown) => void = () => undefined;
    interact.mockReturnValueOnce(new Promise((r) => (accept = r)));
    await press();
    expect(interact).toHaveBeenCalledWith('m', { buttonId: 'fix', keyboardRevision: 1n, nonce: expect.any(String) as string, kind: InlineButtonKind.INSERT_TEXT });
    expect(field().value).toBe('');
    act(() => accept({ interactionId: 'i' }));
    await settle();
    expect(field().value).toBe(DRAFT);
    expect(document.activeElement).toBe(field());
    expect(field().selectionStart).toBe(DRAFT.length);
    expect(editor()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('appends to a typed text after a blank line', async () => {
    await mount(roomType, keyboard());
    type('уже набрано');
    await press();
    expect(field().value).toBe(`уже набрано\n\n${DRAFT}`);
  });

  it('inserts nothing when the press is refused or did not get through', async () => {
    const { ApiError } = await import('../../lib/api/client');
    const { t } = await import('../../i18n');
    await mount(roomType, keyboard());
    type('моё');
    interact.mockRejectedValueOnce(new TypeError('network'));
    await press();
    expect(status()).toBe(t('chat.inlineFailed'));
    expect(field().value).toBe('моё');
    interact.mockRejectedValueOnce(Object.assign(Object.create(ApiError.prototype) as object, { status: 403 }));
    await press();
    expect(status()).toBe(t('chat.inlineForbidden'));
    expect(field().value).toBe('моё');
  });

  it('opens the expanded editor for a long text', async () => {
    const long = Array.from({ length: 12 }, (_, i) => `Абзац ${i}`).join('\n\n');
    await mount(roomType, keyboard(long));
    await press();
    expect(editor()?.value).toBe(long);
    expect(editor()?.selectionStart).toBe(long.length);
  });
});

describe('the button and the state around it', () => {
  it('is inactive for a person the keyboard is not for', async () => {
    await mount(RoomType.TEXT, keyboard(DRAFT, [OTHER]));
    await press();
    expect(interact).not.toHaveBeenCalled();
    expect(field().value).toBe('');
  });

  it('a callback button still inserts nothing', async () => {
    await mount(RoomType.TEXT, keyboard());
    await press('Отправить');
    expect(interact).toHaveBeenCalledTimes(1);
    expect(field().value).toBe('');
  });

  it('two texts accepted in the same tick are both kept', async () => {
    await mount(RoomType.TEXT, keyboard());
    type('моё');
    act(() => {
      insertIntoComposer(ME, 'r', 'один');
      insertIntoComposer(ME, 'r', 'два');
    });
    expect(field().value).toBe('моё\n\nодин\n\nдва');
  });

  it('does not take the focus from another field the person types in by then', async () => {
    await mount(RoomType.TEXT, keyboard(Array.from({ length: 12 }, () => 'абзац').join('\n')));
    const search = document.body.appendChild(document.createElement('input'));
    let accept: (v: unknown) => void = () => undefined;
    interact.mockReturnValueOnce(new Promise((r) => (accept = r)));
    await press();
    search.focus();
    act(() => accept({ interactionId: 'i' }));
    await settle();
    expect(field().value).toContain('абзац');
    expect(document.activeElement).toBe(search);
    expect(editor()).toBeNull();
  });

  it('waits in the draft when the composer is gone by the answer', async () => {
    const { loadDraft, saveDraft } = await import('./drafts');
    saveDraft(ME, 'r', 'моё', new Map());
    await mount(RoomType.TEXT, keyboard(), false);
    await press();
    expect(loadDraft(ME, 'r').text).toBe(`моё\n\n${DRAFT}`);
  });

  it('while a message is being edited joins the draft, not that message', async () => {
    const { useMessages } = await import('../../stores/messages');
    const { useUi } = await import('../../stores/ui');
    useMessages.getState().setWindow('r', [create(MessageSchema, { id: 'own', roomId: 'r', authorId: ME, content: 'старое' })], false, false);
    await mount(RoomType.TEXT, keyboard());
    type('черновик');
    act(() => useUi.getState().setEditing('own'));
    expect(field().value).toBe('старое');
    await press();
    expect(field().value).toBe('старое');
    act(() => useUi.getState().setEditing(null));
    await settle();
    expect(field().value).toBe(`черновик\n\n${DRAFT}`);
  });

  it('a kind this build does not know is not shown', async () => {
    const later = JSON.parse('99') as InlineButtonKind; // a kind of a newer contract
    await mount(RoomType.TEXT, create(InlineKeyboardSchema, { rows: [{ buttons: [{ id: 'ok', label: 'Отправить' }, { id: 'x', label: 'Поправить', kind: later }] }] }));
    expect(document.querySelector('[data-testid=inline-keyboard]')?.textContent).toContain('Отправить');
    expect(document.querySelector('[data-testid=inline-keyboard]')?.textContent).not.toContain('Поправить');
  });
});
