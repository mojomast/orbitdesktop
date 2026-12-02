// Browser-local navigation into existing shell controls.

import { el, button } from './dom';
import { sessionToken } from './panes';
import { repoStatusRows, type WatchedRepoRow } from './watched-repos-view';
import './hermes-tools.css';
import './orbit-settings.css';

let openDialog: HTMLDialogElement | null = null;
export interface OrbitSettingsLink { title: string; detail: string; run: () => void | Promise<void> }
export interface OrbitSettingsNavigation { appearance?: readonly OrbitSettingsLink[]; layout?: readonly OrbitSettingsLink[] }
let shellNavigation: OrbitSettingsNavigation = {};
export function setOrbitSettingsNavigation(navigation: OrbitSettingsNavigation) { shellNavigation = navigation; }

export function showOrbitSettings(navigation: OrbitSettingsNavigation = shellNavigation): void {
  if (openDialog?.isConnected) {
    openDialog.querySelector<HTMLInputElement>('input')?.focus();
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'hermes-tools-dialog orbit-settings';
  dialog.setAttribute('aria-label', 'Orbit settings');

  const head = el('div', 'orbit-settings-head');
  head.append(el('h2', '', 'Orbit settings'), button('Close', 'Close Orbit settings', () => dialog.close(), 'small-button'));

  dialog.append(head);
  for (const [title, links] of [['Appearance', navigation.appearance], ['Layout & windows', navigation.layout]] as const) {
    if (!links?.length) continue;
    const section = el('section', 'orbit-settings-section');
    section.append(el('h3', '', title));
    for (const link of links) {
      const entry = button('', link.title, () => { dialog.close(); void link.run(); }, 'orbit-settings-link');
      entry.append(el('strong', '', link.title), el('small', '', link.detail));
      section.append(entry);
    }
    dialog.append(section);
  }

  const reposSection = el('section', 'orbit-settings-section');
  reposSection.append(el('h3', '', 'Watched repositories'));
  reposSection.append(el('p', 'orbit-settings-note', 'Status is fetched only when you choose Refresh statuses.'));
  const reposStatus = el('p', 'orbit-settings-note');
  reposStatus.setAttribute('role', 'status');
  const reposRows = el('div', 'orbit-settings-repos');
  const renderRows = (rows: readonly WatchedRepoRow[]) => {
    reposRows.replaceChildren();
    const formatted = repoStatusRows(rows);
    if (formatted.length === 0) {
      reposRows.append(el('p', 'orbit-settings-note', 'No repositories are saved yet.'));
      return;
    }
    for (const row of formatted) {
      const entry = el('div', 'orbit-settings-row');
      const copy = el('div', 'orbit-settings-copy');
      copy.append(el('strong', '', row.repo), el('small', '', row.detail));
      const state = el('span', 'orbit-settings-state', row.state === 'ok' ? 'OK' : 'Unavailable');
      state.dataset.on = row.state === 'ok' ? 'true' : 'false';
      entry.append(copy, state);
      reposRows.append(entry);
    }
  };
  const refresh = button('Refresh statuses', 'Refresh watched repository statuses', () => { void refreshStatuses(); }, 'small-button');
  const refreshStatuses = async () => {
    reposStatus.textContent = '';
    reposRows.replaceChildren();
    if (!sessionToken) {
      reposStatus.textContent = 'Connect host first to refresh watched repositories.';
      return;
    }
    refresh.disabled = true;
    const authHeader = 'Bearer ' + sessionToken;
    try {
      const response = await fetch('/api/settings/repos/refresh', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Authorization: authHeader }
      });
      let data: unknown = null;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok) {
        const failure = data as { error?: unknown } | null;
        const message = typeof failure?.error === 'string' && failure.error.length > 0 && failure.error.length <= 160 ? failure.error : 'Could not refresh repository status.';
        reposStatus.textContent = message;
        return;
      }
      const payload = data as { ok?: unknown; rows?: unknown } | null;
      if (payload?.ok !== true || !Array.isArray(payload.rows)) {
        reposStatus.textContent = 'Could not refresh repository status.';
        return;
      }
      renderRows(payload.rows as readonly WatchedRepoRow[]);
    } catch {
      reposStatus.textContent = 'Could not refresh repository status.';
    } finally {
      refresh.disabled = false;
    }
  };
  reposSection.append(refresh, reposStatus, reposRows);
  dialog.append(reposSection);

  dialog.append(button('Done', 'Done', () => dialog.close(), 'small-button'));
  dialog.addEventListener('close', () => {
    if (openDialog === dialog) openDialog = null;
    dialog.remove();
  }, { once: true });
  openDialog = dialog;
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('.orbit-settings-link')?.focus();
}
