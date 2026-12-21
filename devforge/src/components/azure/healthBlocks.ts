// The blocks an App Health Check card can show, in the Blocks menu's order. One list, so
// the card's menu, incident mode and the devforge:// link agree on what a block is.

export const HEALTH_BLOCKS = [
  { key: 'remarks',      label: 'Remarks' },
  { key: 'cpu',          label: 'CPU' },
  { key: 'memory',       label: 'Memory' },
  { key: 'database',     label: 'Database' },
  { key: 'users',        label: 'Users' },
  { key: 'pageload',     label: 'Page Load' },
  { key: 'ga',           label: 'Google Analytics' },
  { key: 'performance',  label: 'Performance' },
  { key: 'exceptions',   label: 'Exceptions' },
  { key: 'instances',    label: 'Instances' },
  { key: 'uptimerobot',  label: 'UptimeRobot' },
  { key: 'snat',         label: 'SNAT Ports' },
  { key: 'restarts',     label: 'Restarts' },
  { key: 'crashes',      label: 'Crash Monitoring' },
  { key: 'anomaly',      label: 'Anomaly Detection' },
  { key: 'timeline',     label: 'Incident Timeline' },
  { key: 'frontend',     label: 'Frontend' },
  { key: 'api',          label: 'API' },
] as const;

export type HealthBlockKey = typeof HEALTH_BLOCKS[number]['key'];

export const HEALTH_BLOCK_KEYS: readonly HealthBlockKey[] = HEALTH_BLOCKS.map(b => b.key);

/**
 * Hidden in incident mode. Google Analytics lags 2–6 h, so a live incident is not in it
 * yet (and, fetched only on expand, hiding it skips its call). Users and Page Load are
 * who-and-how-fast context for afterwards, not "what is broken now". SNAT stays: port
 * exhaustion is an incident cause.
 */
export const INCIDENT_HIDDEN_BLOCKS: readonly HealthBlockKey[] = ['ga', 'users', 'pageload'];

export const isHealthBlockKey = (k: string): k is HealthBlockKey => (HEALTH_BLOCK_KEYS as readonly string[]).includes(k);
