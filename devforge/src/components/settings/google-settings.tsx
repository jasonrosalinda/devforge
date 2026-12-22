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

/**
 * Settings → Google: service account keys, pasted once and picked per app. The key is
 * hidden after it is added; only the account email is shown, to add in GA.
 */
export function GoogleAccountsTab({ google, apps, onChange }: {
  google: GoogleSettings;
  apps: AzureAppEntry[];
  onChange: (next: GoogleSettings) => void;
}) {
  // id null = adding a new account; a string = replacing that account's key.
  const [form, setForm] = useState<{ id: string | null; label: string; json: string } | null>(null);
  const info = form?.json.trim() ? describeServiceAccount(form.json.trim()) : null;

  function save() {
    if (!form || !info?.ok) return;
    const label = form.label.trim() || info.clientEmail;
    const accounts = form.id
      ? google.serviceAccounts.map(a => (a.id === form.id ? { ...a, label, json: form.json.trim() } : a))
      : [...google.serviceAccounts, { id: crypto.randomUUID(), label, json: form.json.trim() }];
    onChange({ ...google, serviceAccounts: accounts });
    setForm(null);
  }

  const usedBy = (a: GoogleServiceAccount) => apps.filter(app => app.ga4ServiceAccountId === a.id).map(app => app.platformName || app.name);

  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-muted-foreground flex flex-col gap-1">
        <span>Google Analytics 4 adds real-user page load and page views to App Investigation, RCA, App Health Check and Service Scorecard. One-time setup:</span>
        <ol className="list-decimal pl-5 flex flex-col gap-0.5">
          <li>In the service account's Google Cloud project, enable <span className="font-medium">Google Analytics Data API</span>.</li>
          <li>Create a JSON key (IAM → Service accounts → Keys → Add key → JSON) and paste it below.</li>
          <li>In GA, open Admin → Property access management and add the account's email as <span className="font-medium">Viewer</span>.</li>
          <li>For each app, pick the account and enter the GA4 property in Settings → Services → the app → Google Analytics.</li>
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
              <span className="text-muted-foreground">{users.length ? `Used by ${users.join(', ')}` : 'Not used by any app yet'}</span>
            </div>
            <div className="flex gap-1 flex-shrink-0">
              <Hint label="Replace this account's key (e.g. after rotating it)">
                <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => setForm({ id: a.id, label: a.label, json: '' })}>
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
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Label</Label>
            <Input value={form.label} onChange={e => setForm(f => f && { ...f, label: e.target.value })} placeholder="MIMS GA reader" className="text-xs" />
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs">Service account JSON key</Label>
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
          <div className="flex gap-2 justify-end">
            <Button size="sm" variant="ghost" onClick={() => setForm(null)} className="h-7 text-xs gap-1"><X className="w-3 h-3" /> Cancel</Button>
            <Hint label="Keep this account — nothing is written until you Save the settings">
              <Button size="sm" onClick={save} disabled={!info?.ok} className="h-7 text-xs gap-1">
                <Check className="w-3 h-3" /> {form.id ? 'Replace key' : 'Add'}
              </Button>
            </Hint>
          </div>
        </div>
      ) : (
        <div>
          <Button size="sm" variant="outline" onClick={() => setForm({ id: null, label: '', json: '' })} className="h-7 text-xs gap-1">
            <Plus className="w-3 h-3" /> Add service account
          </Button>
        </div>
      )}
    </div>
  );
}

type TestState = { testing: boolean; ok?: boolean; text?: string; metrics?: GaCustomMetric[] };

/** The per-app Google Analytics fields in the Azure tab's app editor. */
export function AppGaFields({ app, setApp, google }: {
  app: AzureAppEntry;
  setApp: (update: (a: AzureAppEntry) => AzureAppEntry) => void;
  /** The draft, so an account added in the Google tab works before Save. */
  google: GoogleSettings;
}) {
  const [test, setTest] = useState<TestState>({ testing: false });
  const account = google.serviceAccounts.find(a => a.id === app.ga4ServiceAccountId);

  const setField = (key: 'ga4ServiceAccountId' | 'ga4PropertyId' | 'ga4HostName' | 'ga4PageLoadMetric', value: string) =>
    setApp(a => { const n = { ...a }; const v = value.trim(); if (v) n[key] = v; else delete n[key]; return n; });

  async function runTest() {
    const api = window.electronAPI?.googleAnalytics;
    if (!api || !account || !app.ga4PropertyId) return;
    setTest({ testing: true });
    try {
      const r = await api.test({ serviceAccountJson: account.json, propertyId: app.ga4PropertyId });
      setTest(r.ok
        ? { testing: false, ok: true, metrics: r.customMetrics,
            text: `Connected as ${r.clientEmail} · property timezone ${r.timeZone || 'unknown'} · ${r.viewsYesterday.toLocaleString()} page views yesterday · ${r.customMetrics.length} custom metric${r.customMetrics.length === 1 ? '' : 's'}`
              + (r.quota?.dayRemaining != null ? ` · quota left: ${r.quota.dayRemaining.toLocaleString()} today, ${r.quota.hourRemaining?.toLocaleString() ?? '?'} this hour (shared with the property's dashboards)` : '') + '.' }
        : { testing: false, ok: false, text: r.error });
    } catch (e) {
      setTest({ testing: false, ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Google Analytics <span className="normal-case font-normal">(optional)</span></span>
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Service account</Label>
          <Select value={account ? account.id : NONE} onValueChange={v => setField('ga4ServiceAccountId', v === NONE ? '' : v)}>
            <SelectTrigger className="text-xs h-8"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {google.serviceAccounts.map(a => <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {google.serviceAccounts.length === 0 && <span className="text-[10px] text-muted-foreground">Add one in the Google tab first.</span>}
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">GA4 property ID</Label>
          <Input value={app.ga4PropertyId ?? ''} onChange={e => setField('ga4PropertyId', e.target.value)} placeholder="123456789" className="text-xs font-mono" inputMode="numeric" />
          <span className="text-[10px] text-muted-foreground">GA Admin → Property details (numbers, not G-XXXX)</span>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Hostname filter</Label>
          <Input value={app.ga4HostName ?? ''} onChange={e => setField('ga4HostName', e.target.value)} placeholder="www.example.com" className="text-xs font-mono" />
          <span className="text-[10px] text-muted-foreground">Only when the property covers several sites</span>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-xs">Page-load metric</Label>
          <Input value={app.ga4PageLoadMetric ?? ''} onChange={e => setField('ga4PageLoadMetric', e.target.value)} placeholder="customEvent:page_load_time" className="text-xs font-mono" />
          <span className="text-[10px] text-muted-foreground">Custom event metric; Test lists them. Blank = page views only</span>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Hint label={!account || !app.ga4PropertyId ? 'Pick a service account and enter the property ID first' : 'Check access and list the property\'s custom metrics'}>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={runTest} disabled={test.testing || !account || !app.ga4PropertyId}>
            {test.testing ? 'Testing…' : 'Test connection'}
          </Button>
        </Hint>
        {test.text && <span className={`text-[10px] ${test.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{test.text}</span>}
      </div>
      {test.metrics && test.metrics.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {test.metrics.map(m => (
            <Hint key={m.apiName} label={`Use as the page-load metric (${m.type.replace('TYPE_', '').toLowerCase() || 'no unit'})`}>
              <Button size="sm" variant={app.ga4PageLoadMetric === m.apiName ? 'default' : 'outline'} className="h-6 text-[10px] px-2 font-mono"
                onClick={() => setField('ga4PageLoadMetric', m.apiName)}>
                {m.displayName} · {m.apiName}
              </Button>
            </Hint>
          ))}
        </div>
      )}
    </div>
  );
}
