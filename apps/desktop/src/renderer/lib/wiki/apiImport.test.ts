// The import of an API-written page (CBF-276): the document must become exactly the page's
// Markdown — a seed for an empty page, a diff-replace for one with content — never a merge of
// the two (that would double every block). These are the properties WikiDoc's import relies on.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { docToMarkdown, setDocMarkdown } from '@calaba/wiki-doc/ydoc';

/** The blocks of a fragment as stable strings (yjs types its nodes loosely). */
const blocksOf = (frag: Y.XmlFragment): string[] =>
  frag.toArray().map((n: unknown) => JSON.stringify((n as { toJSON: () => unknown }).toJSON()));

describe('setDocMarkdown as the API import (CBF-276)', () => {
  it('seeds an empty page (a page written only through the API)', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, '# Title\n\nBody.');
    expect(docToMarkdown(doc)).toBe('# Title\n\nBody.\n');
  });

  it('replaces existing content exactly, without doubling blocks', () => {
    const server = new Y.Doc();
    setDocMarkdown(server, '# Old\n\nFirst\n\nSecond');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server)); // the catch-up: the server's state

    setDocMarkdown(doc, '# New\n\nOnly'); // the API write: replace
    expect(docToMarkdown(doc)).toBe('# New\n\nOnly\n');
  });

  it('an append is the same diff: the page keeps its blocks, the section follows', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, '# Old\n\nFirst');
    const kept = blocksOf(doc.getXmlFragment('default'));

    setDocMarkdown(doc, '# Old\n\nFirst\n\n## Section\n\nMore'); // the stored + appended Markdown
    expect(docToMarkdown(doc)).toBe('# Old\n\nFirst\n\n## Section\n\nMore\n');

    // The unchanged blocks stay as they were (a co-author's cursor in them keeps its anchor —
    // the import does not rebuild the whole document), the new ones follow.
    const after = doc.getXmlFragment('default');
    expect(after.length).toBe(4);
    expect(blocksOf(after).slice(0, 2)).toEqual(kept);
  });

  it('empty Markdown clears the page (a replace with "")', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, '# Gone');
    setDocMarkdown(doc, '');
    expect(docToMarkdown(doc)).toBe('\n');
  });

  it('two imports of the same Markdown are stable (idempotent)', () => {
    const doc = new Y.Doc();
    setDocMarkdown(doc, '# A\n\nx');
    setDocMarkdown(doc, '# A\n\nx');
    expect(docToMarkdown(doc)).toBe('# A\n\nx\n');
  });
});
