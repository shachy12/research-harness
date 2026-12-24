/** The knowledge base's main page: always there, at the top level. */
export const MAIN_PAGE = 'main.md';

/** The folder a page or folder is in ('' = top level). */
export const folderOfPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** Its name in that folder. */
export const nameOfPath = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export const joinPath = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

/** The link from one page to another page (or file): a relative path, encoded for Markdown. */
export function relativeLink(from: string, to: string): string {
  const base = from.split('/').slice(0, -1);
  const target = to.split('/');
  let same = 0;
  while (same < base.length && same < target.length - 1 && base[same] === target[same]) same++;
  return [...base.slice(same).map(() => '..'), ...target.slice(same)]
    .join('/')
    .replace(/[%\s()<>#?]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/** The path a link in page `from` leads to. Null: not a relative link, or it leaves the knowledge base. */
export function linkedPath(href: string, from: string): string | null {
  if (/^[a-z][a-z\d+.-]*:|^[/\\#?]/i.test(href) || !href) return null;
  const parts = from.split('/').slice(0, -1);
  for (const part of decode(href.replace(/[?#].*$/, '')).split('/')) {
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/') || null;
}

/**
 * The text of a page that moves from `from` to `to` (or stays, if they are the same) with its
 * relative links still leading to the same places; `moved` gives a path's new place. Links that are
 * right already, and code, are left exactly as written.
 */
export function rewriteLinks(text: string, from: string, to: string, moved: (path: string) => string): string {
  const fix = (href: string) => {
    const bare = href.startsWith('<') ? href.slice(1, -1) : href;
    const old = linkedPath(bare, from);
    if (old === null || linkedPath(bare, to) === moved(old)) return href;
    return relativeLink(to, moved(old)) + (/[?#].*$/.exec(bare)?.[0] ?? '');
  };
  let fence: string | null = null;
  return text
    .split('\n')
    .map((line) => {
      const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
        fence = fence === null ? mark : null;
        return line;
      }
      if (fence !== null) return line;
      const definition = /^( {0,3}\[[^\]]+\]:\s*)(\S+)(.*)$/.exec(line);
      if (definition) return definition[1] + fix(definition[2]) + definition[3];
      // Inline code first, so links in it are skipped; then `](address`.
      return line.replace(/(`+)(?!`).*?[^`]\1(?!`)|(\]\()(<[^>]*>|(?:[^\s()<>]|\([^\s()]*\))+)/g, (all, _code, open?: string, href?: string) =>
        open && href ? open + fix(href) : all);
    })
    .join('\n');
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
