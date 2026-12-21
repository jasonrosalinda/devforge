// "Open App Health Check on this app and window" from a page that can't navigate itself
// (Release Runbook's live mode). App opens the tab; the reload request goes first so a tab
// that mounts from the open still picks it up.
import { createHandoff } from './handoff';
import { requestHealthCheckReload, type HealthCheckReload } from './health-check-reload';

const opener = createHandoff<true>();

export const openHealthCheck = (req: HealthCheckReload): void => {
  requestHealthCheckReload(req);
  opener.request(true);
};

/** For App: open the App Health Check tab. Returns an unsubscribe. */
export const onOpenHealthCheck = (cb: () => void): (() => void) => opener.subscribe(() => cb());
