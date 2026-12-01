/**
 * A wiki page's Yjs document ↔ ProseMirror JSON ↔ Markdown, headless (Node and browser). The doc
 * holds the page in the XmlFragment the editor binds to (WIKI_FIELD, Tiptap Collaboration's
 * `field`); the conversion goes through @tiptap/y-tiptap, the same binding the editor uses, so a
 * page written here opens in the editor exactly as written there.
 */
import { prosemirrorToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { Node as PmModelNode } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { fromMarkdown, toMarkdown, type FromMarkdownOptions, type PmNode, type ToMarkdownOptions } from './markdown';
import type { SnapshotMeta } from './frames';
import { docMeta, WIKI_FIELD } from './plainText';
import { wikiSchema } from './schema';

/** The page's content as ProseMirror JSON (a `doc` node). */
export function docToJSON(doc: Y.Doc, field = WIKI_FIELD): PmNode {
  const schema = wikiSchema();
  const fragment = doc.getXmlFragment(field);
  // y-tiptap now builds the root with createChecked, which throws on an empty fragment (a page
  // nobody has typed in yet); createAndFill gives the schema's minimal valid doc, as before.
  if (fragment.length === 0) return schema.topNodeType.createAndFill()!.toJSON() as PmNode;
  return yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON() as PmNode;
}

/** The page as Markdown (no title line). */
export function docToMarkdown(doc: Y.Doc, opts: ToMarkdownOptions = {}, field = WIKI_FIELD): string {
  return toMarkdown(docToJSON(doc, field), opts);
}

/** What the server keeps of a snapshot's plain_text and markdown (bytes, UTF-8; ADR-0096 §4). */
export const MAX_TEXT_BYTES = 256 * 1024;

/** `s` cut to at most `max` UTF-8 bytes at a character boundary. */
export function clipUtf8(s: string, max = MAX_TEXT_BYTES): string {
  if (s.length * 3 <= max) return s; // ≤ 3 bytes per UTF-16 unit
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= max) return s;
  let n = max;
  while (n > 0 && ((bytes[n] ?? 0) & 0xc0) === 0x80) n--; // back to a character's first byte
  return new TextDecoder().decode(bytes.subarray(0, n));
}

/**
 * SNAPSHOT_POST meta of a page (CBF-196): docMeta plus the page as Markdown (≤ 256 KiB, page links
 * as the bare `/wiki/<id>` path), which the server keeps for readers that do not run Yjs (the MCP
 * tool open_link). A doc the serializer cannot read posts without it (the server then keeps none).
 */
export function docSnapshotMeta(doc: Y.Doc, field = WIKI_FIELD): SnapshotMeta {
  const full = docMeta(doc, field);
  // The server keeps ≤ 256 KiB of the text anyway; unclipped, the text plus the Markdown of a page
  // near the state limit would not fit the meta limit (1 MiB) and the post would be refused.
  const meta = { ...full, plain_text: clipUtf8(full.plain_text) };
  try {
    return { ...meta, markdown: clipUtf8(docToMarkdown(doc, {}, field)) };
  } catch {
    return meta;
  }
}

/**
 * Makes the fragment equal to `json` (a `doc` node of the wiki schema) by a diff (the binding's
 * updateYFragment): unchanged blocks keep their Yjs items, so concurrent edits merge. Throws on
 * content the schema does not allow.
 */
export function setDocJSON(doc: Y.Doc, json: PmNode, field = WIKI_FIELD): void {
  const node = PmModelNode.fromJSON(wikiSchema(), json);
  node.check();
  doc.transact(() => {
    prosemirrorToYXmlFragment(node, doc.getXmlFragment(field));
  });
}

/** Replaces the page's content with Markdown. */
export function setDocMarkdown(doc: Y.Doc, md: string, opts: FromMarkdownOptions = {}, field = WIKI_FIELD): void {
  setDocJSON(doc, fromMarkdown(md, opts), field);
}

/** Appends Markdown blocks after the page's content (an empty page is replaced). */
export function appendDocMarkdown(doc: Y.Doc, md: string, opts: FromMarkdownOptions = {}, field = WIKI_FIELD): void {
  const cur = docToJSON(doc, field);
  const added = fromMarkdown(md, opts).content ?? [];
  const blocks = (cur.content ?? []).filter((b, i, all) => !(all.length === 1 && i === 0 && isEmptyParagraph(b)));
  setDocJSON(doc, { type: 'doc', content: [...blocks, ...added] }, field);
}

const isEmptyParagraph = (n: PmNode): boolean => n.type === 'paragraph' && !(n.content?.length ?? 0);
