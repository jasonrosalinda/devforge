import { useState } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/hint';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { CopyButton } from '@/components/toolbox/toolbox-shared';
import { describeServiceAccount } from '@/lib/google-analytics';
import type { AzureAppEntry, GoogleServiceAccount, GoogleSettings } from '@/types/settings.types';
import type { GaCustomMetric } from '@shared/types/googleAnalytics.types';

const NONE = '__none';

type TestState = { testing: boolean; ok?: boolean; text?: string; metrics?: GaCustomMetric[]; dimensions?: Array<{ apiName: string; displayName: string }> };

/** Test connection, shared by the account form and the app fields. */
async function runGaTest(opts: { serviceAccountJson: string; propertyId: string; filterDimension?: string | undefined; filterValue?: string | undefined }): Promise<TestState> {
  const api = window.electronAPI?.googleAnalytics;
  if (!api) return { testing: false, ok: false, text: 'Google Analytics needs the desktop app.' };
  try {
    const r = await api.test(opts);
    if (!r.ok) return { testing: false, ok: false, text: r.error };
    const views = `${r.viewsYesterday.toLocaleString()} page views yesterday${r.filtered ? ` where ${opts.filterDimension} = ${opts.filterValue}` : ''}`;
    return {
      testing: false, ok: true, metrics: r.customMetrics, dimensions: r.customDimensions,
      text: `Connected as ${r.clientEmail} · property timezone ${r.timeZone || 'unknown'} · ${views}`
        + (r.quota?.dayRemaining != null ? ` · quota left: ${r.quota.dayRemaining.toLocaleString()} today, ${r.quota.hourRemaining?.toLocaleString() ?? '?'} this hour (shared with the property's dashboards)` : '') + '.',
    };
  } catch (e) {
    return { testing: false, ok: false, text: e instanceof Error ? e.message : String(e) };
  }
}

function TestLine({ test }: { test: TestState }) {
  return test.text ? <span className={`text-[10px] ${test.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{test.text}</span> : null;
}

/**
 * Settings → Google: service accounts, each with the GA4 property and page-load metric every
 * app using it shares. The key is hidden after it is added; only the account email is shown.
 */
export function GoogleAccountsTab({ google, apps, onChange }: {
  google: GoogleSettings;
  apps: AzureAppEntry[];
  onChange: (next: GoogleSettings) => void;
}) {
  // id null = adding a new account; a string = editing that account (blank key = keep it).
  const [form, setForm] = useState<{ id: string | null; label: string; json: string; propertyId: string; pageLoadMetric: string } | null>(null);
  const [test, setTest] = useState<TestState>({ testing: false });
  const info = form?.json.trim() ? describeServiceAccount(form.json.trim()) : null;
  const propertyId = form?.propertyId.trim() ?? '';
  const propertyOk = /^\d{1,20}$/.test(propertyId);
  const canSave = !!form && propertyOk && (info ? info.ok : !!form.id);
  const formJson = info?.ok ? form?.json.trim() : google.serviceAccounts.find(a => a.id === form?.id)?.json;

  const open = (next: typeof form) => { setForm(next); setTest({ testing: false }); };

  function save() {
    if (!form || !canSave) return;
    const json = info?.ok ? form.json.trim() : undefined;
    const label = form.label.trim() || (info?.ok ? info.clientEmail : '');
    const metric = form.pageLoadMetric.trim();
    const withGa = (a: GoogleServiceAccount): GoogleServiceAccount => {
      const n: GoogleServiceAccount = { ...a, propertyId };
      if (metric) n.pageLoadMetric = metric; else delete n.pageLoadMetric;
      return n;
    };
    const accounts = form.id
      ? google.serviceAccounts.map(a => (a.id === form.id ? withGa({ ...a, label: label || a.label, ...(json ? { json } : {}) }) : a))
      : [...google.serviceAccounts, withGa({ id: crypto.randomUUID(), label, json: json ?? '' })];
    onChange({ ...google, serviceAccounts: accounts });
    setForm(null);
  }

  const usedBy = (a: GoogleServiceAccount) => apps.filter(app => app.ga4ServiceAccountId === a.id)
    .map(app => `${app.platformName || app.name}${app.ga4FilterDimension && app.ga4FilterValue ? ` (${app.ga4FilterDimension} = ${app.ga4FilterValue})` : ''}`);

  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-muted-foreground flex flex-col gap-1">
        <span>Google Analytics 4 adds real-user page load and page views to App Investigation, RCA, App Health Check and Service Scorecard. One-time setup:</span>
        <ol className="list-decimal pl-5 flex flex-col gap-0.5">
          <li>In the service account's Google Cloud project, enable <span className="font-medium">Google Analytics Data API</span>.</li>
          <li>Create a JSON key (IAM → Service accounts → Keys → Add key → JSON) and paste it below with the GA4 property ID and page-load metric.</li>
          <li>In GA, open Admin → Property access management and add the account's email as <span className="font-medium">Viewer</span>.</li>
          <li>For each app, pick the account in Settings → Services → the app → Google Analytics, with the dimension that separates the app's data when several apps share the property.</li>
        </ol>
        <span>The key is stored with your other devForge settings on this PC. Give the account Viewer access only.</span>
      </div>

      {google.serviceAccounts.map(a => {
        const d = describeServiceAccount(a.json);
        const users = usedBy(a);
        return (
          <div key={a.id} className="flex items-center justify-between border rounded-md px-3 py-2 text-xs gap-2">
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="font-medium">{a.label}</span>
              {d.ok
                ? <span className="text-muted-foreground flex items-center gap-1 min-w-0">
                    <span className="font-mono truncate">{d.clientEmail}</span>
                    <CopyButton value={d.clientEmail} label="Copy the email to add as Viewer in GA" />
                  </span>
                : <span className="text-destructive">{d.error}</span>}
              <span className={a.propertyId ? 'text-muted-foreground' : 'text-destructive'}>
                {a.propertyId ? <>GA4 property <span className="font-mono">{a.propertyId}</span></> : 'No GA4 property set: edit to add one'}
                {a.pageLoadMetric ? <> · page load <span className="font-mono">{a.pageLoadMetric}</span></> : a.propertyId && ' · no page-load metric (views only)'}
              </span>
              <span className="text-muted-foreground">{users.length ? `Used by ${users.join(', ')}` : 'Not used by any app yet'}</span>
            </div>
            <div className="flex gap-1 flex-shrink-0">
              <Hint label="Edit the label, GA4 property or page-load metric, or replace the key (e.g. after rotating it)">
                <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => open({ id: a.id, label: a.label, json: '', propertyId: a.propertyId ?? '', pageLoadMetric: a.pageLoadMetric ?? '' })}>
                  <Pencil className="w-3 h-3" />
                </Button>
              </Hint>
              <Hint label={users.length ? 'Remove — the apps using it lose Google Analytics until another account is picked' : 'Remove this account'} side="left">
                <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive"
                  onClick={() => onChange({ ...google, serviceAccounts: google.serviceAccounts.filter(x => x.id !== a.id) })}>
                  <Trash2 className="w-3 h-3" />
                </Button>
              </Hint>
            </div>
          </div>
        );
      })}

      {form ? (
        <div className="flex flex-col gap-2 border rounded-md p-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="flex flex-col gap-1">
              <Label className="text-xs">Label</Label>
              <Input value={form.label} onChange={e => setForm(f => f && { ...f, label: e.target.value })} placeholder="MIMS GA reader" className="text-xs" />
            </div>
            <div className="flex flex-col gap-1">
              <Label className="text-xs">GA4 property ID</Label>
              <Input value={form.propertyId} onChange={e => setForm(f => f && { ...f, propertyId: e.target.value })} placeholder="123456789" className="text-xs font-mono" inputMode="numeric" />
              <span className={`text-[10px] ${!propertyId || propertyOk ? 'text-muted-foreground' : 'text-destructive'}`}>
                {!propertyId || propertyOk ? 'GA Admin → Property details. Every app using this account reads it.' : 'Numbers only, from GA Admin → Property details (not G-XXXX).'}
              </span>
            </div>
            <div className="flex flex-col gap-1 col-span-2">
              <Label className="text-xs">Page-load metric</Label>
              <Input value={form.pageLoadMetric} onChange={e => setForm(f => f && { ...f, pageLoadMetric: e.target.value })} placeholder="customEvent:loading_time_sec" className="text-xs font-mono" />
              <span className="text-[10px] text-muted-foreground">Custom event metric (&quot;customEvent:&quot; + its parameter name); Test connection lists them. Blank = page views only.</span>
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Service account JSON key{form.id && <span className="font-normal text-muted-foreground"> (leave empty to keep the current key)</span>}</Label>
            <Textarea
              value={form.json}
              onChange={e => setForm(f => f && { ...f, json: e.target.value })}
              placeholder='{ "type": "service_account", "client_email": "…", "private_key": "…" }'
              className="text-xs font-mono h-28"
              spellCheck={false}
              autoComplete="off"
            />
            {info && (info.ok
              ? <span className="text-[10px] text-muted-foreground">Key for {info.clientEmail}{info.projectId ? ` (project ${info.projectId})` : ''}.</span>
              : <span className="text-[10px] text-destructive">{info.error}</span>)}
          </div>
          {test.metrics && test.metrics.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {test.metrics.map(m => (
                <Hint key={m.apiName} label={`Use as the page-load metric (${m.type.replace('TYPE_', '').toLowerCase() || 'no unit'})`}>
                  <Button size="sm" variant={form.pageLoadMetric === m.apiName ? 'default' : 'outline'} className="h-6 text-[10px] px-2 font-mono"
                    onClick={() => setForm(f => f && { ...f, pageLoadMetric: m.apiName })}>
                    {m.displayName} · {m.apiName}
                  </Button>
                </Hint>
              ))}
            </div>
          )}
          <div className="flex gap-2 items-center justify-end">
            <div className="mr-auto"><TestLine test={test} /></div>
            <Hint label={!formJson || !propertyOk ? 'Paste a key and enter the property ID first' : 'Check access and list the property\'s custom metrics'}>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={test.testing || !formJson || !propertyOk}
                onClick={async () => { setTest({ testing: true }); setTest(await runGaTest({ serviceAccountJson: formJson!, propertyId })); }}>
                {test.testing ? 'Testing…' : 'Test connection'}
              </Button>
            </Hint>
            <Button size="sm" variant="ghost" onClick={() => setForm(null)} className="h-7 text-xs gap-1"><X className="w-3 h-3" /> Cancel</Button>
            <Hint label="Keep this account — nothing is written until you Save the settings">
              <Button size="sm" onClick={save} disabled={!canSave} className="h-7 text-xs gap-1">
                <Check className="w-3 h-3" /> {!form.id ? 'Add' : info?.ok ? 'Replace key' : 'Update'}
              </Button>
            </Hint>
          </div>
        </div>
      ) : (
        <div>
          <Button size="sm" variant="outline" onClick={() => open({ id: null, label: '', json: '', propertyId: '', pageLoadMetric: '' })} className="h-7 text-xs gap-1">
            <Plus className="w-3 h-3" /> Add service account
          </Button>
        </div>
      )}
    </div>
  );
}

/** The per-app Google Analytics fields in the Azure tab's app editor: the account, and the dimension that separates this app's data. */
export function AppGaFields({ app, setApp, google }: {
  app: AzureAppEntry;
  setApp: (update: (a: AzureAppEntry) => AzureAppEntry) => void;
  /** The draft, so an account added in the Google tab works before Save. */
  google: GoogleSettings;
}) {
  const [test, setTest] = useState<TestState>({ testing: false });
  const account = google.serviceAccounts.find(a => a.id === app.ga4ServiceAccountId);
  const dimension = app.ga4FilterDimension ?? '';
  const value = app.ga4FilterValue ?? '';
  const halfFilter = !dimension !== !value;

  const setField = (key: 'ga4ServiceAccountId' | 'ga4FilterDimension' | 'ga4FilterValue', next: string) =>
    setApp(a => { const n = { ...a }; const v = next.trim(); if (v) n[key] = v; else delete n[key]; return n; });

  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Google Analytics <span className="normal-case font-normal">(optional)</span></span>
      <div className="grid grid-cols-3 gap-2">
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Service account</Label>
          <Select value={account ? account.id : NONE} onValueChange={v => setField('ga4ServiceAccountId', v === NONE ? '' : v)}>
            <SelectTrigger className="text-xs h-8"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {google.serviceAccounts.map(a => <SelectItem key={a.id} value={a.id}>{a.label}{a.propertyId ? ` · ${a.propertyId}` : ''}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="text-[10px] text-muted-foreground">
            {google.serviceAccounts.length === 0 ? 'Add one in the Google tab first.' : account && !account.propertyId ? 'This account has no GA4 property yet (Google tab).' : 'Property and page-load metric come from the account.'}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Dimension name</Label>
          <Input value={dimension} onChange={e => setField('ga4FilterDimension', e.target.value)} placeholder="customEvent:SITE_SECTION" className="text-xs font-mono" />
          <span className="text-[10px] text-muted-foreground">GA API name; Test lists the custom ones. hostName works too.</span>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Dimension value</Label>
          <Input value={value} onChange={e => setField('ga4FilterValue', e.target.value)} placeholder="MIMS_EDUCATION" className="text-xs font-mono" />
          <span className={`text-[10px] ${halfFilter ? 'text-destructive' : 'text-muted-foreground'}`}>
            {halfFilter ? 'Set both name and value, or neither.' : 'Only this app\'s rows. Blank = the whole property.'}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Hint label={!account?.propertyId ? 'Pick a service account that has a GA4 property first' : 'Check access and show yesterday\'s views for this app\'s filter'}>
          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={test.testing || !account?.propertyId || halfFilter}
            onClick={async () => {
              if (!account?.propertyId) return;
              setTest({ testing: true });
              setTest(await runGaTest({ serviceAccountJson: account.json, propertyId: account.propertyId, filterDimension: dimension || undefined, filterValue: value || undefined }));
            }}>
            {test.testing ? 'Testing…' : 'Test connection'}
          </Button>
        </Hint>
        <TestLine test={test} />
      </div>
      {test.dimensions && test.dimensions.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {test.dimensions.map(d => (
            <Hint key={d.apiName} label="Use as the dimension name">
              <Button size="sm" variant={dimension === d.apiName ? 'default' : 'outline'} className="h-6 text-[10px] px-2 font-mono"
                onClick={() => setField('ga4FilterDimension', d.apiName)}>
                {d.displayName} · {d.apiName}
              </Button>
            </Hint>
          ))}
        </div>
      )}
    </div>
  );
}
