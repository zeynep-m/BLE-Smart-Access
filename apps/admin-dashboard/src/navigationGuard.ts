// Keeps the dashboard on a page while it holds something that would be lost on leaving it, such as the
// one-time door key after registering a door. beforeunload does not fire for hash navigation (browser
// Back between dashboard pages), so main.tsx asks this guard before it changes the page.
let heldHash: string | null = null;

export function holdNavigation(hash: string | null) {
  heldHash = hash;
}

export function heldNavigation(): string | null {
  return heldHash;
}

// Called on hashchange. If a page is held and the hash moved away, puts the held hash back without a new
// history entry and returns true, so the caller keeps the current page.
export function keepHeldPage(): boolean {
  if (heldHash === null || window.location.hash === heldHash) return false;
  window.history.replaceState(window.history.state, "", heldHash);
  return true;
}
