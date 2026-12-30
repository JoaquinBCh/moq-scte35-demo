/** The page's sections fold, and each stays as the viewer left it. */
const PREFIX = 'panel:';

/** What is kept can be missing: a browser may refuse to store anything. */
function kept(id: string): string | null {
  try { return localStorage.getItem(PREFIX + id); } catch { return null; }
}

export function rememberPanels(): void {
  const panels = document.querySelectorAll<HTMLDetailsElement>('details.panel');
  for (const p of panels) {
    const was = kept(p.id);
    if (was !== null) p.open = was === 'open';
    p.addEventListener('toggle', () => {
      try { localStorage.setItem(PREFIX + p.id, p.open ? 'open' : 'closed'); } catch { /* not kept */ }
    });
  }
  // A link to a section unfolds it.
  document.addEventListener('click', (e) => {
    const hash = (e.target as Element).closest?.<HTMLAnchorElement>('a[href^="#"]')?.hash;
    const p = hash ? document.getElementById(hash.slice(1)) : null;
    if (p instanceof HTMLDetailsElement) p.open = true;
  });
}
