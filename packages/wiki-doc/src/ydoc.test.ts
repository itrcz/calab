import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decodeFrame, encodeSnapshotPost, encodeUpdate, FRAME_SNAPSHOT_POST, FRAME_UPDATE } from './frames';
import { docMeta, docPlainText, WIKI_FIELD } from './plainText';
import { wikiSchema } from './schema';
import { appendDocMarkdown, clipUtf8, docSnapshotMeta, MAX_TEXT_BYTES, docToJSON, docToMarkdown, setDocMarkdown } from './ydoc';

const MD = `## Plan

Some **bold** and _italic_ text with [a link](https://example.com).

- [ ] open
- [x] done

| A | B |
| --- | --- |
| 1 | 2 |

\`\`\`go
fmt.Println("hi")
\`\`\`
`;

describe('wiki schema', () => {
  it('has the editor node set', () => {
    const s = wikiSchema();
    for (const n of ['doc', 'paragraph', 'heading', 'codeBlock', 'taskList', 'taskItem', 'table', 'tableRow', 'tableHeader', 'tableCell', 'image', 'audio', 'callout', 'toggle', 'mention', 'bulletList', 'orderedList', 'blockquote', 'horizontalRule', 'hardBreak']) {
      expect(s.nodes[n], n).toBeDefined();
    }
    for (const m of ['bold', 'italic', 'strike', 'code', 'link', 'highlight']) expect(s.marks[m], m).toBeDefined();
  });
});

describe('audio in a Y doc (CBF-301)', () => {
  const AUDIO_MD = 'Intro\n\n![audio](calaba-audio:0193a6b2-0000-7000-8000-00000000000a "=5010 AAEC_p")\n\nOutro';

  it('holds an audio node with its number attr and syncs it to a peer as an update', () => {
    const a = new Y.Doc();
    setDocMarkdown(a, AUDIO_MD);
    const json = docToJSON(a);
    expect(json.content?.[1]).toEqual({ type: 'audio', attrs: { fileId: '0193a6b2-0000-7000-8000-00000000000a', title: '', durationMs: 5010, waveform: 'AAEC_p' } });
    // The attr survives as a number in Yjs (what the editor's binding itself writes).
    const el = a.getXmlFragment(WIKI_FIELD).toArray()[1] as Y.XmlElement;
    expect(el.nodeName).toBe('audio');
    expect(el.getAttributes()).toMatchObject({ durationMs: 5010 });
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(docToJSON(b)).toEqual(json);
    expect(docToMarkdown(b).trim()).toBe(docToMarkdown(a).trim());
  });

  it('keeps the audio block while a peer edits the text around it', () => {
    const a = new Y.Doc();
    setDocMarkdown(a, AUDIO_MD);
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    // A peer types after the intro; the diff must not rebuild the audio element.
    const before = Y.encodeStateVector(a);
    setDocMarkdown(a, 'Intro plus more\n\n![audio](calaba-audio:0193a6b2-0000-7000-8000-00000000000a "=5010 AAEC_p")\n\nOutro');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, before));
    expect(JSON.stringify(docToJSON(b))).toContain('"fileId":"0193a6b2-0000-7000-8000-00000000000a"');
    expect(docPlainText(b)).toBe('Intro plus more\nOutro');
  });
});

describe('Y doc ↔ Markdown', () => {
  it('round-trips Markdown through the fragment the editor binds to', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, MD);
    expect(doc.getXmlFragment(WIKI_FIELD).length).toBeGreaterThan(0);
    const md = docToMarkdown(doc);
    expect(md).toContain('## Plan');
    expect(md).toContain('**bold**');
    expect(md).toContain('- [x] done');
    expect(md).toContain('| 1 | 2 |');
    expect(md).toContain('```go\nfmt.Println("hi")\n```');
    expect(docMeta(doc).plain_text).toContain('Plan');
  });

  it('syncs to another doc through an update and keeps unchanged blocks on rewrite', () => {
    const a = new Y.Doc();
    setDocMarkdown(a, 'first\n\nsecond');
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(docToMarkdown(b).trim()).toBe('first\n\nsecond');
    const before = Y.encodeStateVector(a);
    setDocMarkdown(a, 'first\n\nsecond changed');
    const diff = Y.encodeStateAsUpdate(a, before);
    // A diff, not a whole new document: far smaller than the state.
    expect(diff.length).toBeLessThan(Y.encodeStateAsUpdate(a).length);
    Y.applyUpdate(b, diff);
    expect(docToMarkdown(b).trim()).toBe('first\n\nsecond changed');
  });

  it('appends after the content, replacing an empty page', () => {
    const doc = new Y.Doc();
    appendDocMarkdown(doc, 'one');
    appendDocMarkdown(doc, '- two');
    expect(docToMarkdown(doc).trim()).toBe('one\n\n- two');
    expect(docToJSON(doc).content?.[0]?.type).toBe('paragraph');
  });

  it('snapshot meta carries the Markdown with bare page links (CBF-196)', () => {
    const doc = new Y.Doc();
    const id = '0193a6b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b';
    setDocMarkdown(doc, `See [the plan](https://app.calab.io/wiki/${id}) and **this**.`);
    const meta = docSnapshotMeta(doc);
    expect(meta.markdown).toContain(`[/wiki/${id}](/wiki/${id})`); // a page link: its title is resolved on display
    expect(meta.markdown).toContain('**this**');
    expect(meta.plain_text).toBe(docMeta(doc).plain_text);
  });

  it('snapshot meta of a huge page stays under the meta limit: text and Markdown ≤ 256 KiB each', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, 'Абзац с обычным текстом на странице.\n\n'.repeat(6000));
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    expect(bytes(docMeta(doc).plain_text)).toBeGreaterThan(MAX_TEXT_BYTES);
    const meta = docSnapshotMeta(doc);
    expect(bytes(meta.plain_text)).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(bytes(meta.markdown ?? '')).toBeLessThanOrEqual(MAX_TEXT_BYTES);
    expect(docMeta(doc).plain_text.startsWith(meta.plain_text)).toBe(true);
  });

  it('clips to whole UTF-8 characters', () => {
    expect(clipUtf8('abc', 2)).toBe('ab');
    expect(clipUtf8('жжж', 5)).toBe('жж'); // 2 bytes each: never half a character
    expect(clipUtf8('a😀', 4)).toBe('a');
    expect(clipUtf8('short')).toBe('short');
  });
});

describe('frames', () => {
  it('encode and decode an update and a snapshot post', () => {
    const u = decodeFrame(encodeUpdate(Uint8Array.of(1, 2, 3), 7));
    expect(u).toEqual({ type: FRAME_UPDATE, seq: 7, update: Uint8Array.of(1, 2, 3) });
    const p = decodeFrame(encodeSnapshotPost(5, { plain_text: 'x', title: 'T', preview: 'x' }, Uint8Array.of(9), true));
    expect(p).toMatchObject({ type: FRAME_SNAPSHOT_POST, throughSeq: 5, broadcast: true, meta: { title: 'T' } });
    const m = decodeFrame(encodeSnapshotPost(6, { plain_text: 'x', markdown: '# x', title: '', preview: 'x' }, Uint8Array.of(9)));
    expect(m).toMatchObject({ type: FRAME_SNAPSHOT_POST, meta: { markdown: '# x' } });
  });
});
