/**
 * The anchor of a wiki comment thread (CBF-302, ADR-0189): the text range the commenting client
 * selected, kept as a pair of Yjs RelativePositions — positions bound to the Y.Doc's content, so
 * they survive every later edit (text typed before them shifts them, deletions clamp to the
 * spot). No hard ProseMirror offsets anywhere.
 *
 * The wire / storage form is a small jsonb object the server stores as is ({v, start, end} with
 * base64 bytes). Resolution runs against the live document through the y-tiptap binding
 * (absolutePositionToRelativePosition / relativePositionToAbsolutePosition); a range whose text
 * was deleted resolves to nothing — the thread then lives «without an anchor»: no highlight, the
 * list marks «фрагмент удалён».
 */
import type { JsonObject } from '@bufbuild/protobuf';
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import type { Editor } from '@tiptap/core';
import * as Y from 'yjs';

/** The serialized sides of the range (Y.encodeRelativePosition bytes). */
export interface ThreadAnchor {
  start: Uint8Array;
  end: Uint8Array;
}

export const ANCHOR_VERSION = '1';

function toB64(b: Uint8Array): string {
  let s = '';
  for (const c of b) s += String.fromCharCode(c);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The wire form of an anchor (proto Struct → jsonb on the server). */
export function anchorToStruct(a: ThreadAnchor): JsonObject {
  return { v: ANCHOR_VERSION, start: toB64(a.start), end: toB64(a.end) };
}

/** Parses the wire form; null for anything unexpected (an anchor of a version we do not know). */
export function anchorFromStruct(s: JsonObject | undefined): ThreadAnchor | null {
  const start = s && typeof s === 'object' ? s['start'] : undefined;
  const end = s && typeof s === 'object' ? s['end'] : undefined;
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  try {
    return { start: fromB64(start), end: fromB64(end) };
  } catch {
    return null;
  }
}

/** A decoded anchor: RelativePositions ready to resolve (invalid bytes → null). */
export function decodeAnchor(a: ThreadAnchor): { start: Y.RelativePosition; end: Y.RelativePosition } | null {
  try {
    return { start: Y.decodeRelativePosition(a.start), end: Y.decodeRelativePosition(a.end) };
  } catch {
    return null;
  }
}

/** What a binding needs to map positions both ways (the ySync plugin's own state). */
export interface AnchorBinding {
  doc: Y.Doc;
  type: Y.XmlFragment;
  mapping: Map<unknown, unknown>;
}

/** The binding of an editor state with a Y.Doc behind it (null without one: task descriptions). */
export function bindingOfState(state: { plugins: unknown }): AnchorBinding | null {
  const st = ySyncPluginKey.getState(state as never) as { binding?: AnchorBinding } | undefined;
  const b = st?.binding;
  return b && b.doc instanceof Y.Doc && b.type instanceof Y.XmlFragment ? b : null;
}

/** The binding of an editor with a Y.Doc behind it (null without one: task descriptions). */
export function bindingOf(editor: Editor): AnchorBinding | null {
  return editor.isDestroyed ? null : bindingOfState(editor.state);
}

/**
 * Captures a selection as an anchor: the ProseMirror positions `from` / `to` of the live editor
 * become RelativePositions of its Y.Doc. Null when the editor has no Y.Doc or the mapping fails.
 */
export function anchorOfPositions(editor: Editor, from: number, to: number): ThreadAnchor | null {
  const b = bindingOf(editor);
  if (!b) return null;
  try {
    return {
      start: Y.encodeRelativePosition(absolutePositionToRelativePosition(from, b.type, b.mapping as never)),
      end: Y.encodeRelativePosition(absolutePositionToRelativePosition(to, b.type, b.mapping as never)),
    };
  } catch {
    return null;
  }
}

/** Resolves one side of an anchor to a ProseMirror position of the given document. */
function side(b: AnchorBinding, rp: Y.RelativePosition): number | null {
  try {
    return relativePositionToAbsolutePosition(b.doc, b.type, rp, b.mapping as never);
  } catch {
    return null;
  }
}

/**
 * Where an anchor points in a document: the clamped, ordered range, or null when the text it
 * held is gone (either side unresolvable, or the range collapsed to nothing — a selection is
 * never empty at creation, so an empty range means the deletion ate it).
 */
export function resolveAnchorIn(b: AnchorBinding, doc: { content: { size: number } }, a: ThreadAnchor): { from: number; to: number } | null {
  const dec = decodeAnchor(a);
  if (!dec) return null;
  const start = side(b, dec.start);
  const end = side(b, dec.end);
  if (start === null || end === null) return null;
  const size = doc.content.size;
  const from = Math.max(0, Math.min(start, end, size));
  const to = Math.max(0, Math.min(Math.max(start, end), size));
  return from < to ? { from, to } : null;
}

/** resolveAnchorIn over a live editor's document. */
export function resolveAnchor(editor: Editor, a: ThreadAnchor): { from: number; to: number } | null {
  const b = bindingOf(editor);
  return b ? resolveAnchorIn(b, editor.state.doc, a) : null;
}
