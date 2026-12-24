import { linkedPath, relativeLink, rewriteLinks } from '@harness/shared';
import { describe, expect, it } from 'vitest';

describe('links between pages', () => {
  it('are relative, and lead back to the page', () => {
    for (const [from, to, link] of [
      ['main.md', 'a/b.md', 'a/b.md'], ['a/b.md', 'main.md', '../main.md'], ['a/b.md', 'a/c.md', 'c.md'],
      ['a/x/b.md', 'a/y/c d (1).md', '../y/c%20d%20%281%29.md'], ['a.md', 'é.md', 'é.md'],
    ]) {
      expect(relativeLink(from, to)).toBe(link);
      expect(linkedPath(link, from)).toBe(to);
    }
    for (const other of ['https://x.org/a.md', 'node:1/a.md', '#top', '/a.md', '../a.md', '']) expect(linkedPath(other, 'b.md')).toBeNull();
  });

  it('are rewritten when pages move, and nothing else is', () => {
    const moved = (p: string) => (p === 'keys.md' ? 'crypto/keys.md' : p);
    const fix = (text: string) => rewriteLinks(text, 'notes.md', 'notes.md', moved);
    expect(fix('[k](keys.md) ![i](<keys.md>) [k](keys.md#a "Title") [o](./other.md)')).toBe('[k](crypto/keys.md) ![i](crypto/keys.md) [k](crypto/keys.md#a "Title") [o](./other.md)');
    expect(fix('[k]: keys.md "T"')).toBe('[k]: crypto/keys.md "T"');
    expect(fix('`[k](keys.md)` and ``a ` [k](keys.md)`` [k](keys.md)')).toBe('`[k](keys.md)` and ``a ` [k](keys.md)`` [k](crypto/keys.md)');
    expect(fix('```\n[k](keys.md)\n```\n[k](keys.md)')).toBe('```\n[k](keys.md)\n```\n[k](crypto/keys.md)');
    expect(fix('keys.md [t](https://x.org/keys.md) [up](../keys.md)')).toBe('keys.md [t](https://x.org/keys.md) [up](../keys.md)');
    // A page that moves together with what it links to keeps its links as written.
    expect(rewriteLinks('[b](./b.md) [t](../top.md)', 'x/a.md', 'y/z/a.md', (p) => p.replace(/^x\//, 'y/z/'))).toBe('[b](./b.md) [t](../../top.md)');
  });
});
