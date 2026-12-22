import { useState, useEffect } from 'react';
import { Trash2, Plus, Pencil, Check, X, FolderOpen } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/hint';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { PAGESPEED_DEFAULTS, PAGESPEED_MIN_RUNS, pagespeedMonitorConfig } from '@/monitor/pagespeedAlerts';
import { isElectron } from '@/lib/environment';
import { useSettings } from '@/context/settings-context';
import type { AppSettings, AzureAppEntry } from '@/types/settings.types';
import { DEFAULT_SLO_MS } from '@/types/settings.types';
import { Eye, EyeOff, Laptop, Moon, Sun } from 'lucide-react';
import { useTheme } from '@/components/provider/theme-provider';
import { ReleaseNotesList } from '@/components/release-notes/release-notes-list';
import { AppGaFields, GoogleAccountsTab } from './google-settings';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Tab to land on when the dialog opens. Defaults to Azure. */
  initialTab?: SettingsTab | undefined;
}

const EMPTY_APP: AzureAppEntry = {
  type: 'appservice',
  resourceGroup: '',
  name: '',
};

type SourceKey = 'sourcePath' | 'apiSourcePath';
const SOURCE_FIELDS: { key: SourceKey; label: string }[] = [
  { key: 'sourcePath', label: 'App repository' },
  { key: 'apiSourcePath', label: 'API repository' },
];

export type SettingsTab ='azure' | 'apikeys' | 'google' | 'atlassian' | 'monitor' | 'appearance' | 'releases';

const THEME_OPTIONS = [
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
  { value: 'system', label: 'System', Icon: Laptop },
] as const;

export function SettingsModal({ open, onClose, initialTab }: SettingsModalProps) {
  const { settings, updateSettings } = useSettings();
  const { theme, setTheme } = useTheme();
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? 'azure');
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [editingApp, setEditingApp] = useState<AzureAppEntry | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [showPagespeed, setShowPagespeed] = useState(false);
  const [showUptimeRobot, setShowUptimeRobot] = useState(false);
  const [showAtlassianToken, setShowAtlassianToken] = useState(false);
  const [tokenTest, setTokenTest] = useState<{ testing: boolean; state?: string; text?: string }>({ testing: false });
const [newMonitorId, setNewMonitorId] = useState('');
  const [newPlatformUrl, setNewPlatformUrl] = useState('');

  // Check the token the user just typed, before saving — an expired token is
  // otherwise only discovered when a runbook load fails.
  async function testAtlassianToken() {
    const { confluenceBaseUrl, email, apiToken } = draft.atlassian;
    if (!confluenceBaseUrl || !email || !apiToken) {
      setTokenTest({ testing: false, state: 'missing', text: 'Fill in base URL, email, and token first.' });
      return;
    }
    setTokenTest({ testing: true });
    try {
      const r = await window.electronAPI?.confluence?.tokenStatus({ baseUrl: confluenceBaseUrl, email, apiToken });
      const state = r?.state ?? 'error';
      const text =
        state === 'valid' ? `Token valid${r?.displayName ? ` — ${r.displayName}` : ''}.`
          : state === 'expired' ? 'Rejected (401) — expired, revoked, or the email does not match this token.'
          : state === 'forbidden' ? `Forbidden (403) — token has no Confluence access${r?.detail ? `: ${r.detail}` : ''}.`
          : r?.detail || 'Could not reach Confluence.';
      setTokenTest({ testing: false, state, text });
    } catch (e) {
      setTokenTest({ testing: false, state: 'error', text: e instanceof Error ? e.message : String(e) });
    }
  }

  function addPlatformUrl() {
    const url = newPlatformUrl.trim();
    if (!url) return;
    setEditingApp(a => (a ? { ...a, platformUrls: [...(a.platformUrls ?? []), url] } : null));
    setNewPlatformUrl('');
  }

  useEffect(() => {
    if (!open) return;
    setDraft(settings);
    // Callers can deep-link to a tab (e.g. PageSpeed sending the user to the missing API key).
    if (initialTab) setTab(initialTab);
  }, [open, settings, initialTab]);

  async function handleSave() {
    setSaving(true);
    try {
      await updateSettings(draft);
      onClose();
    } catch (e) {
      // Keep the dialog open so nothing typed is lost.
      toast.error('Settings not saved', { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  function startAddApp() {
    setEditingApp({ ...EMPTY_APP });
    setEditingIndex(null);
  }

  function startEditApp(app: AzureAppEntry, idx: number) {
    setEditingApp({ ...app });
    setEditingIndex(idx);
  }

  function cancelEditApp() {
    setEditingApp(null);
    setEditingIndex(null);
    setNewPlatformUrl('');
    setNewMonitorId('');
  }

  function commitApp() {
    if (!editingApp) return;
    const apps = [...draft.azure.apps];
    if (editingIndex === null) {
      apps.push(editingApp);
    } else {
      apps[editingIndex] = editingApp;
    }
    setDraft(d => ({ ...d, azure: { ...d.azure, apps } }));
    setEditingApp(null);
    setEditingIndex(null);
    setNewPlatformUrl('');
    setNewMonitorId('');
  }

  function setSourcePath(key: SourceKey, value: string) {
    setEditingApp(a => {
      if (!a) return null;
      const n = { ...a };
      if (value.trim()) n[key] = value.trim(); else delete n[key];
      return n;
    });
  }

  async function browseSourcePath(key: SourceKey) {
    const res = await window.electronAPI.appInvestigation.pickRepo();
    if (res.success && res.path) setSourcePath(key, res.path);
    else if (!res.canceled && res.error) toast.error('Not a repository', { description: res.error });
  }

  function removeApp(idx: number) {
    const apps = draft.azure.apps.filter((_, i) => i !== idx);
    setDraft(d => ({ ...d, azure: { ...d.azure, apps } }));
  }

  const tabStyle = (t: SettingsTab) => ({
    padding: '6px 14px',
    borderRadius: 6,
    border: 'none',
    background: tab === t ? 'hsl(var(--accent))' : 'transparent',
    color: tab === t ? 'hsl(var(--accent-foreground))' : 'hsl(var(--muted-foreground))',
    fontSize: 13,
    fontWeight: tab === t ? 600 : 400,
    cursor: 'pointer',
  });

  return (
    <Dialog open={open} onOpenChange={v => !v && onClose()}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto scrollable-content">
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
        </DialogHeader>

        {/* Tabs */}
        <div className="flex gap-1 border-b pb-2 mb-4">
          <button style={tabStyle('azure')} onClick={() => setTab('azure')}>Services</button>
          <button style={tabStyle('apikeys')} onClick={() => setTab('apikeys')}>API Keys</button>
          <button style={tabStyle('google')} onClick={() => setTab('google')}>Google</button>
          <button style={tabStyle('atlassian')} onClick={() => setTab('atlassian')}>Atlassian</button>
          <button style={tabStyle('monitor')} onClick={() => setTab('monitor')}>Background monitor</button>
          <button style={tabStyle('appearance')} onClick={() => setTab('appearance')}>Appearance</button>
          <button style={tabStyle('releases')} onClick={() => setTab('releases')}>Release notes</button>
        </div>

        {/* Azure Tab */}
        {tab === 'azure' && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">Subscription ID</Label>
              <Input
                value={draft.azure.subscriptionId}
                onChange={e => setDraft(d => ({ ...d, azure: { ...d.azure, subscriptionId: e.target.value } }))}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                className="text-xs font-mono"
              />
            </div>

            <Separator />

            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">Services</span>
              <Hint label="Register another Azure app service so it shows up in the health check">
                <Button size="sm" variant="outline" onClick={startAddApp} className="h-7 text-xs gap-1">
                  <Plus className="w-3 h-3" /> Add Service
                </Button>
              </Hint>
            </div>

            {/* App form (add/edit) — its own dialog on top of Settings; Esc / outside click closes only this one. */}
            {editingApp && (
              <Dialog open onOpenChange={v => !v && cancelEditApp()}>
              <DialogContent className="max-w-3xl h-[85vh] flex flex-col">
              <DialogHeader>
                <DialogTitle>{editingIndex === null ? 'Add service' : `Edit ${editingApp.platformName || editingApp.resourceGroup || editingApp.name}`}</DialogTitle>
              </DialogHeader>
              <div className="flex flex-col gap-3 flex-1 min-h-0">

                {/* Platform name — what the service is called to a reader. Left blank
                    it falls back to the resource group everywhere it is displayed, so
                    settings written by an older build keep working untouched. */}
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Name</Label>
                  <Input
                    value={editingApp.platformName ?? ''}
                    onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.platformName = v; else delete n.platformName; return n; }); }}
                    placeholder={editingApp.resourceGroup || 'my-rg'}
                    className="text-xs"
                  />
                  <span className="text-[10px] text-muted-foreground">Platform name shown on cards and reports. Defaults to the resource group.</span>
                </div>

                {/* The RCA's file name is its incident number plus this, e.g. "INC-202611-004 (MIMS-CPD)". */}
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Incident file suffix <span className="text-muted-foreground">(optional)</span></Label>
                  <Input
                    value={editingApp.incidentSuffix ?? ''}
                    onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.incidentSuffix = v; else delete n.incidentSuffix; return n; }); }}
                    placeholder="MIMS-CPD"
                    className="text-xs"
                  />
                  <span className="text-[10px] text-muted-foreground">Ends this app&apos;s RCA PDF, Word and Markdown file names: INC-202611-004 (MIMS-CPD).</span>
                </div>

                {/* Platform URLs */}
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Urls <span className="text-muted-foreground">(optional)</span></Label>
                  {(editingApp.platformUrls ?? []).map((url, idx) => (
                    <div key={idx} className="flex items-center gap-1">
                      <span className="text-xs font-mono flex-1 px-2 py-1 rounded border border-border bg-muted/30 truncate" title={url}>{url}</span>
                      <Hint label="Remove this URL" side="left">
                        <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive flex-shrink-0"
                          onClick={() => setEditingApp(a => { if (!a) return null; const urls = (a.platformUrls ?? []).filter((_, i) => i !== idx); const n = { ...a }; if (urls.length) n.platformUrls = urls; else delete n.platformUrls; return n; })}>
                          <Trash2 className="w-3 h-3" />
                        </Button>
                      </Hint>
                    </div>
                  ))}
                  <div className="flex gap-1">
                    <Input
                      value={newPlatformUrl}
                      onChange={e => setNewPlatformUrl(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPlatformUrl(); } }}
                      placeholder="https://mims-cpd.com"
                      className="text-xs font-mono h-7"
                    />
                    <Hint label="Add this URL to the platform's Services Affected list">
                      <Button size="sm" variant="outline" className="h-7 text-xs px-2 flex-shrink-0"
                        disabled={!newPlatformUrl.trim()}
                        onClick={addPlatformUrl}>
                        <Plus className="w-3 h-3" />
                      </Button>
                    </Hint>
                  </div>
                  <span className="text-[10px] text-muted-foreground">Public URLs for this platform — used as "Services Affected" in the RCA report.</span>
                </div>

                <Separator />

                {/* Per-integration settings, split into tabs so the form stays short. Key resets to Azure per service. */}
                <Tabs key={editingIndex ?? 'new'} defaultValue="azure" className="flex flex-col flex-1 min-h-0">
                  <TabsList className="w-full">
                    <TabsTrigger value="azure" className="flex-1 text-xs">Azure</TabsTrigger>
                    <TabsTrigger value="edge" className="flex-1 text-xs">Edge</TabsTrigger>
                    <TabsTrigger value="source" className="flex-1 text-xs">Source code</TabsTrigger>
                    <TabsTrigger value="uptime" className="flex-1 text-xs">UptimeRobot</TabsTrigger>
                    <TabsTrigger value="ga" className="flex-1 text-xs">Google Analytics</TabsTrigger>
                  </TabsList>
                  <TabsContent value="azure" className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto scrollable-content pr-1 data-[state=inactive]:hidden">
                    {/* Shared: Resource Group */}
                    <div className="flex flex-col gap-1">
                      <Label className="text-xs">Resource Group</Label>
                      <Input
                        value={editingApp.resourceGroup}
                        onChange={e => setEditingApp(a => a && ({ ...a, resourceGroup: e.target.value }))}
                        placeholder="my-rg"
                        className="text-xs"
                      />
                    </div>

                    <Separator />

                    {/* Frontend */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Frontend</span>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="flex flex-col gap-1">
                          <Label className="text-xs">Type</Label>
                          <Select
                            value={editingApp.type}
                            onValueChange={v => setEditingApp(a => a && ({ ...a, type: v as AzureAppEntry['type'] }))}
                          >
                            <SelectTrigger className="text-xs h-8"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="appservice">App Service</SelectItem>
                              <SelectItem value="containerapp">Container App</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex flex-col gap-1">
                          <Label className="text-xs">Name</Label>
                          <Input
                            value={editingApp.name}
                            onChange={e => setEditingApp(a => a && ({ ...a, name: e.target.value }))}
                            placeholder="myapp"
                            className="text-xs"
                          />
                          <span className="text-[10px] text-muted-foreground">Application Name</span>
                        </div>
                        <div className="flex flex-col gap-1 col-span-2">
                          <Label className="text-xs">App Insights Application ID <span className="text-muted-foreground">(optional)</span></Label>
                          <Input
                            value={editingApp.appInsightsAppId ?? ''}
                            onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.appInsightsAppId = v; else delete n.appInsightsAppId; return n; }); }}
                            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                            className="text-xs font-mono"
                          />
                          <span className="text-[10px] text-muted-foreground">Azure Portal → App Insights → Overview → Connection string → Application Id</span>
                        </div>
                      </div>
                    </div>

                    <Separator />

                    {/* API */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">API <span className="normal-case font-normal">(optional)</span></span>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="flex flex-col gap-1">
                          <Label className="text-xs">Type</Label>
                          <Select
                            value={editingApp.apiType ?? 'appservice'}
                            onValueChange={v => setEditingApp(a => a && ({ ...a, apiType: v as AzureAppEntry['type'] }))}
                          >
                            <SelectTrigger className="text-xs h-8"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="appservice">App Service</SelectItem>
                              <SelectItem value="containerapp">Container App</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="flex flex-col gap-1">
                          <Label className="text-xs">Name</Label>
                          <Input
                            value={editingApp.apiName ?? ''}
                            onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.apiName = v; else delete n.apiName; return n; }); }}
                            placeholder="myapp-api"
                            className="text-xs"
                          />
                          <span className="text-[10px] text-muted-foreground">Application Name</span>
                        </div>
                        <div className="flex flex-col gap-1 col-span-2">
                          <Label className="text-xs">App Insights Application ID</Label>
                          <Input
                            value={editingApp.apiInsightsAppId ?? ''}
                            onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.apiInsightsAppId = v; else delete n.apiInsightsAppId; return n; }); }}
                            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                            className="text-xs font-mono"
                          />
                          <span className="text-[10px] text-muted-foreground">Azure Portal → App Insights → Overview → Connection string → Application Id</span>
                        </div>
                      </div>
                    </div>

                    <Separator />

                    {/* Database */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Database <span className="normal-case font-normal">(optional)</span></span>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Name</Label>
                        <Input
                          value={editingApp.dbName ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.dbName = v; else delete n.dbName; return n; }); }}
                          placeholder="myapp-db"
                          className="text-xs"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Server name</Label>
                        <Input
                          value={editingApp.dbServerName ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.dbServerName = v; else delete n.dbServerName; return n; }); }}
                          placeholder="myapp-sqlserver"
                          className="text-xs"
                        />
                        <span className="text-[10px] text-muted-foreground">Azure SQL logical server (without .database.windows.net). Both fields required for DB CPU/memory metrics.</span>
                      </div>
                    </div>

                    <Separator />

                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Latency objective <span className="normal-case font-normal">(optional)</span></span>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Target (ms)</Label>
                        <Input
                          type="number"
                          min={1}
                          value={editingApp.sloMs ?? ''}
                          onChange={e => { const v = Number(e.target.value); setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v > 0) n.sloMs = v; else delete n.sloMs; return n; }); }}
                          placeholder={String(DEFAULT_SLO_MS)}
                          className="text-xs [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                        />
                        <span className="text-[10px] text-muted-foreground">A successful response slower than this counts as a policy failure in the Errors signal. Defaults to {DEFAULT_SLO_MS}ms.</span>
                      </div>
                    </div>
                  </TabsContent>
                  <TabsContent value="edge" className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto scrollable-content pr-1 data-[state=inactive]:hidden">
                    {/* Network / Edge diagnostics */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Network / Edge <span className="normal-case font-normal">(optional)</span></span>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Log Analytics Workspace ID</Label>
                        <Input
                          value={editingApp.logAnalyticsWorkspaceId ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.logAnalyticsWorkspaceId = v; else delete n.logAnalyticsWorkspaceId; return n; }); }}
                          placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                          className="text-xs font-mono"
                        />
                        <span className="text-[10px] text-muted-foreground">Azure Portal → Log Analytics workspace → Overview → Workspace ID (required for the edge logs below)</span>
                      </div>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Application Gateway Resource ID</Label>
                        <Input
                          value={editingApp.appGatewayResourceId ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.appGatewayResourceId = v; else delete n.appGatewayResourceId; return n; }); }}
                          placeholder="/subscriptions/.../applicationGateways/my-agw"
                          className="text-xs font-mono"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Front Door / CDN Resource ID</Label>
                        <Input
                          value={editingApp.frontDoorResourceId ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.frontDoorResourceId = v; else delete n.frontDoorResourceId; return n; }); }}
                          placeholder="/subscriptions/.../providers/Microsoft.Cdn/profiles/my-afd"
                          className="text-xs font-mono"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs">Load Balancer Resource ID</Label>
                        <Input
                          value={editingApp.loadBalancerResourceId ?? ''}
                          onChange={e => { const v = e.target.value; setEditingApp(a => { if (!a) return null; const n = { ...a }; if (v) n.loadBalancerResourceId = v; else delete n.loadBalancerResourceId; return n; }); }}
                          placeholder="/subscriptions/.../loadBalancers/my-lb"
                          className="text-xs font-mono"
                        />
                        <span className="text-[10px] text-muted-foreground">Resource → Properties → Resource ID. Edge logs require diagnostic settings sending to the workspace above.</span>
                      </div>
                    </div>
                  </TabsContent>
                  <TabsContent value="source" className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto scrollable-content pr-1 data-[state=inactive]:hidden">
                    {/* Source code — App Investigation reads these repositories, never writes */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Source code <span className="normal-case font-normal">(optional, for App Investigation)</span></span>
                      {SOURCE_FIELDS.map(({ key, label }) => (
                        <div key={key} className="flex flex-col gap-1">
                          <Label className="text-xs">{label}</Label>
                          <div className="flex gap-1">
                            <Input
                              value={editingApp[key] ?? ''}
                              onChange={e => setSourcePath(key, e.target.value)}
                              placeholder="C:\GitProjects\my-app or https://github.com/org/my-app"
                              className="text-xs font-mono h-7"
                            />
                            {isElectron() && (
                              <Hint label="Pick the local git repository">
                                <Button size="sm" variant="outline" className="h-7 text-xs px-2 flex-shrink-0 gap-1" onClick={() => void browseSourcePath(key)}>
                                  <FolderOpen className="w-3 h-3" /> Browse
                                </Button>
                              </Hint>
                            )}
                          </div>
                        </div>
                      ))}
                      <span className="text-[10px] text-muted-foreground">A local clone, or a GitHub URL that devForge clones and keeps fetched for you. App Investigation lets Claude read it (never write) to tie an incident to code and commits.</span>
                    </div>
                  </TabsContent>
                  <TabsContent value="uptime" className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto scrollable-content pr-1 data-[state=inactive]:hidden">
                    {/* UptimeRobot */}
                    <div className="flex flex-col gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">UptimeRobot Monitor IDs <span className="normal-case font-normal">(optional)</span></span>
                      {(editingApp.uptimeRobotMonitorIds ?? []).map((id, idx) => (
                        <div key={idx} className="flex items-center gap-1">
                          <span className="text-xs font-mono flex-1 px-2 py-1 rounded border border-border bg-muted/30">{id}</span>
                          <Hint label="Remove this monitor ID" side="left">
                            <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive flex-shrink-0"
                              onClick={() => setEditingApp(a => { if (!a) return null; const ids = (a.uptimeRobotMonitorIds ?? []).filter((_, i) => i !== idx); const n = { ...a }; if (ids.length) n.uptimeRobotMonitorIds = ids; else delete n.uptimeRobotMonitorIds; return n; })}>
                              <Trash2 className="w-3 h-3" />
                            </Button>
                          </Hint>
                        </div>
                      ))}
                      <div className="flex gap-1">
                        <Input
                          value={newMonitorId}
                          onChange={e => setNewMonitorId(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter' && newMonitorId.trim()) { setEditingApp(a => { if (!a) return null; return { ...a, uptimeRobotMonitorIds: [...(a.uptimeRobotMonitorIds ?? []), newMonitorId.trim()] }; }); setNewMonitorId(''); } }}
                          placeholder="799912345"
                          className="text-xs font-mono h-7"
                        />
                        <Hint label="Add this UptimeRobot monitor to the service">
                          <Button size="sm" variant="outline" className="h-7 text-xs px-2 flex-shrink-0"
                            disabled={!newMonitorId.trim()}
                            onClick={() => { setEditingApp(a => { if (!a) return null; return { ...a, uptimeRobotMonitorIds: [...(a.uptimeRobotMonitorIds ?? []), newMonitorId.trim()] }; }); setNewMonitorId(''); }}>
                            <Plus className="w-3 h-3" />
                          </Button>
                        </Hint>
                      </div>
                      <span className="text-[10px] text-muted-foreground">UptimeRobot → My Monitors → select monitor → ID in URL</span>
                    </div>
                  </TabsContent>
                  <TabsContent value="ga" className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto scrollable-content pr-1 data-[state=inactive]:hidden">
                    <AppGaFields app={editingApp} setApp={update => setEditingApp(a => (a ? update(a) : null))} google={draft.google} />
                  </TabsContent>
                </Tabs>

                <div className="flex gap-2 justify-end shrink-0 border-t pt-3">
                  <Hint label="Discard these changes and close the form">
                    <Button size="sm" variant="ghost" onClick={cancelEditApp} className="h-7 text-xs gap-1">
                      <X className="w-3 h-3" /> Cancel
                    </Button>
                  </Hint>
                  <Hint label={!editingApp.name || !editingApp.resourceGroup ? 'Name and resource group are required' : 'Keep this service in the list — nothing is written until you Save the settings'}>
                    <Button
                      size="sm"
                      onClick={commitApp}
                      disabled={!editingApp.name || !editingApp.resourceGroup}
                      className="h-7 text-xs gap-1"
                    >
                      <Check className="w-3 h-3" /> {editingIndex === null ? 'Add' : 'Save'}
                    </Button>
                  </Hint>
                </div>
              </div>
              </DialogContent>
              </Dialog>
            )}

            {/* App list */}
            {draft.azure.apps.length === 0 && !editingApp && (
              <p className="text-xs text-muted-foreground text-center py-4">No services configured. Click Add Service.</p>
            )}
            {draft.azure.apps.map((app, idx) => (
              <div key={idx} className="flex items-center justify-between border rounded-md px-3 py-2 text-xs">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{app.platformName || app.resourceGroup || app.name}</span>
                  <span className="text-muted-foreground">{app.type === 'appservice' ? 'App Service' : 'Container App'} · {app.name}{app.apiName && ` · ${app.apiName}`}</span>
                  {app.dbName && (
                    <span className="text-muted-foreground">DB: {app.dbName}{app.dbServerName ? ` @ ${app.dbServerName}` : ''}</span>
                  )}
                  {(app.platformUrls?.length ?? 0) > 0 && (
                    <span className="text-muted-foreground truncate" title={app.platformUrls!.join(', ')}>{app.platformUrls!.join(', ')}</span>
                  )}
                </div>
                <div className="flex gap-1">
                  <Hint label="Edit this service">
                    <Button size="icon" variant="ghost" className="h-6 w-6" onClick={() => startEditApp(app, idx)}>
                      <Pencil className="w-3 h-3" />
                    </Button>
                  </Hint>
                  <Hint label="Remove this service" side="left">
                    <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive hover:text-destructive" onClick={() => removeApp(idx)}>
                      <Trash2 className="w-3 h-3" />
                    </Button>
                  </Hint>
                </div>
              </div>
            ))}
          </div>
        )}


        {/* API Keys Tab */}
        {tab === 'apikeys' && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">PageSpeed Insights API Key</Label>
              <div className="relative">
                <Input
                  type={showPagespeed ? 'text' : 'password'}
                  value={draft.apiKeys.pagespeedApiKey}
                  onChange={e => setDraft(d => ({ ...d, apiKeys: { ...d.apiKeys, pagespeedApiKey: e.target.value } }))}
                  placeholder="AIza..."
                  className="text-xs font-mono pr-9"
                />
                <Hint label={showPagespeed ? 'Hide this key' : 'Show this key in plain text'} side="left" className="absolute right-1 top-1/2 -translate-y-1/2">
                  <button
                    type="button"
                    onClick={() => setShowPagespeed(v => !v)}
                    aria-label={showPagespeed ? 'Hide PageSpeed Insights API key' : 'Show PageSpeed Insights API key'}
                    aria-pressed={showPagespeed}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {showPagespeed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </Hint>
              </div>
              <p className="text-xs text-muted-foreground">Used by PageSpeed Insights tool. Get your key at <a href="https://developers.google.com/speed/docs/insights/v5/get-started" target="_blank" rel="noopener noreferrer" className="text-info hover:underline">Google PageSpeed Insights API</a>.</p>
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">UptimeRobot API Key</Label>
              <div className="relative">
                <Input
                  type={showUptimeRobot ? 'text' : 'password'}
                  value={draft.apiKeys.uptimeRobotApiKey}
                  onChange={e => setDraft(d => ({ ...d, apiKeys: { ...d.apiKeys, uptimeRobotApiKey: e.target.value } }))}
                  placeholder="ur1234567-xxxxxxxxxxxxxxxxxxxxxxxx"
                  className="text-xs font-mono pr-9"
                />
                <Hint label={showUptimeRobot ? 'Hide this key' : 'Show this key in plain text'} side="left" className="absolute right-1 top-1/2 -translate-y-1/2">
                  <button
                    type="button"
                    onClick={() => setShowUptimeRobot(v => !v)}
                    aria-label={showUptimeRobot ? 'Hide UptimeRobot API key' : 'Show UptimeRobot API key'}
                    aria-pressed={showUptimeRobot}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {showUptimeRobot ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </Hint>
              </div>
              <p className="text-xs text-muted-foreground">Used to fetch monitor status and downtime logs per app. UptimeRobot → Integration & API → Main API Keys → Read-only API key</p>
            </div>
          </div>
        )}

        {tab === 'google' && (
          <GoogleAccountsTab google={draft.google} apps={draft.azure.apps} onChange={google => setDraft(d => ({ ...d, google }))} />
        )}

        {/* Background monitor Tab */}
        {tab === 'monitor' && (() => {
          const bm = draft.backgroundMonitor;
          const setBm = (patch: Partial<typeof bm>) =>
            setDraft(d => ({ ...d, backgroundMonitor: { ...d.backgroundMonitor, ...patch } }));
          const allKeys = draft.azure.apps.map(a => a.name);
          // Empty = all apps, so show every box ticked in that case.
          const watched = bm.apps.length ? bm.apps : allKeys;
          const toggleApp = (key: string, on: boolean) => {
            // Empty means "all", so the last box cannot be unticked — turn the monitor off instead.
            if (!on && watched.length === 1) return;
            const next = on ? [...new Set([...watched, key])] : watched.filter(k => k !== key);
            // Every box ticked collapses back to "all", so an app added later is watched too.
            setBm({ apps: next.length === allKeys.length ? [] : next });
          };
          return (
            <div className="flex flex-col gap-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex flex-col gap-1">
                  <Label className="text-xs" htmlFor="bm-enabled">Run in the system tray</Label>
                  <p className="text-xs text-muted-foreground">
                    Checks the watched apps every minute over the last 6h at 1m buckets. Clicking an alert opens App
                    Health Check reloaded to today. Closing the window keeps devForge in the tray — quit from the tray menu.
                  </p>
                  {!isElectron() && (
                    <p className="text-xs text-destructive">Desktop app only — has no effect in the browser.</p>
                  )}
                </div>
                <Switch
                  id="bm-enabled"
                  checked={bm.enabled}
                  onCheckedChange={v => setBm({ enabled: v })}
                  disabled={!isElectron()}
                />
              </div>

              {/* Mirrors src/monitor/healthAlerts.ts, releaseAlerts.ts, certAlerts.ts, status.ts, anomalyDetection.ts and appRemarks.tsx — update together. */}
              <div className="grid gap-3 sm:grid-cols-[auto_1fr]">
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Watches</Label>
                  <ul className="list-disc pl-4 text-xs text-muted-foreground space-y-0.5">
                    <li>App Service CPU and memory</li>
                    <li>Database CPU and memory, when a database is set</li>
                    <li>Requests and 5xx errors</li>
                    <li>UptimeRobot downtime, when monitors are set</li>
                    <li>New production releases (checked every 10 min)</li>
                    <li>TLS certificates of each app&apos;s hosts (checked once a day)</li>
                  </ul>
                </div>
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Alerts when</Label>
                  <ul className="list-disc pl-4 text-xs text-muted-foreground space-y-0.5">
                    <li>
                      Status gets worse. Warning: 6h CPU avg &gt; 70%, memory avg &gt; 80%, CPU p99 &gt; 85% or memory
                      p99 &gt; 90%. Critical: CPU avg &gt; 90%, memory avg &gt; 95%, or a p99 at 100%.
                    </li>
                    <li>
                      2 or more of CPU, memory, DB CPU and DB memory spike in the same minute (Critical if all 4). A CPU
                      spike must reach 50% or 20 pts above the 6h average; memory 80% or 10 pts above.
                    </li>
                    <li>5xx errors go above 5% of requests in the latest minute.</li>
                    <li>UptimeRobot reports downtime.</li>
                    <li>Azure is unreachable for 3 checks in a row, and again when it recovers.</li>
                    <li>
                      A release regresses: 70 min after it reaches production, its first hour is compared with the hour
                      before (the Release Verdict) and the verdict is Regressed.
                    </li>
                    <li>A host&apos;s certificate drops under 14 days left, and again when it expires.</li>
                    <li>A scheduled PageSpeed audit (below, when on) finds LCP or TBT really regressed.</li>
                  </ul>
                  <p className="text-xs text-muted-foreground">
                    Each alert fires once. An anomaly alerts again only if it gets worse.
                  </p>
                </div>
              </div>

              <Separator />

              <div className="flex flex-col gap-1.5">
                <Label className="text-xs">Apps to watch</Label>
                {allKeys.length === 0
                  ? <p className="text-xs text-muted-foreground">No apps configured — add them on the Azure tab.</p>
                  : draft.azure.apps.map(a => (
                    <label key={a.name} className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={watched.includes(a.name)}
                        onChange={e => toggleApp(a.name, e.target.checked)}
                        disabled={!bm.enabled}
                      />
                      <span>{a.platformName || a.resourceGroup || a.name}</span>
                      <span className="text-muted-foreground font-mono">{a.name}</span>
                    </label>
                  ))}
              </div>

              <Separator />

              {(() => {
                const ps = { ...PAGESPEED_DEFAULTS, ...bm.pagespeed };
                const setPs = (patch: Partial<typeof ps>) => setBm({ pagespeed: { ...ps, ...patch } });
                const off = !bm.enabled || !ps.enabled;
                const valid = pagespeedMonitorConfig(ps);
                const calls = valid.urls.length * valid.strategies.length * valid.runs;
                const toggleStrategy = (s: 'mobile' | 'desktop', on: boolean) =>
                  setPs({ strategies: on ? [...new Set([...ps.strategies, s])] : ps.strategies.filter(x => x !== s) });
                return (
                  <div className="flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex flex-col gap-1">
                        <Label className="text-xs" htmlFor="bm-pagespeed">Scheduled PageSpeed audits</Label>
                        <p className="text-xs text-muted-foreground">
                          Audits these URLs on a schedule and alerts when LCP or TBT really got worse since the last check
                          (the runs no longer overlap, the same verdict the PageSpeed page uses), never on run-to-run noise.
                          The first check of a URL only records. Clicking the alert opens PageSpeed. Uses the PageSpeed API
                          key from API Keys.
                        </p>
                        {!draft.apiKeys.pagespeedApiKey && (
                          <p className="text-xs text-destructive">No PageSpeed API key set on the API Keys tab.</p>
                        )}
                      </div>
                      <Switch id="bm-pagespeed" checked={ps.enabled} onCheckedChange={v => setPs({ enabled: v })} disabled={!bm.enabled} />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label className="text-xs" htmlFor="bm-pagespeed-urls">URLs, one per line (https only)</Label>
                      <Textarea
                        id="bm-pagespeed-urls"
                        value={ps.urls.join('\n')}
                        onChange={e => setPs({ urls: e.target.value.split('\n') })}
                        placeholder="https://www.example.com/"
                        className="min-h-[72px] text-xs font-mono"
                        disabled={off}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-4 text-xs">
                      {(['mobile', 'desktop'] as const).map(s => (
                        <label key={s} className="flex items-center gap-1.5">
                          <input type="checkbox" checked={ps.strategies.includes(s)} onChange={e => toggleStrategy(s, e.target.checked)} disabled={off} />
                          <span className="capitalize">{s}</span>
                        </label>
                      ))}
                      <label className="flex items-center gap-1.5">
                        Runs
                        <Input type="number" min={PAGESPEED_MIN_RUNS} max={10} value={ps.runs} onChange={e => setPs({ runs: Number(e.target.value) })} className="h-7 w-16 text-xs" disabled={off} />
                      </label>
                      <label className="flex items-center gap-1.5">
                        Every
                        <Input type="number" min={1} max={168} value={ps.everyHours} onChange={e => setPs({ everyHours: Number(e.target.value) })} className="h-7 w-16 text-xs" disabled={off} />
                        hours
                      </label>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Each check costs {calls} PageSpeed API call{calls === 1 ? '' : 's'} (URLs × devices × runs, at least {PAGESPEED_MIN_RUNS} runs so
                      noise can be told apart), against the key&apos;s daily quota.
                    </p>
                  </div>
                );
              })()}
            </div>
          );
        })()}

        {/* Atlassian Tab */}
        {tab === 'atlassian' && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">Confluence Base URL</Label>
              <Input
                value={draft.atlassian.confluenceBaseUrl}
                onChange={e => setDraft(d => ({ ...d, atlassian: { ...d.atlassian, confluenceBaseUrl: e.target.value } }))}
                placeholder="https://your-site.atlassian.net"
                className="text-xs font-mono"
              />
              <p className="text-xs text-muted-foreground">Your Atlassian Cloud site root. The Release Pilot and Release Runbook pages append <span className="font-mono">/wiki/rest/api</span>.</p>
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">Atlassian Account Email</Label>
              <Input
                value={draft.atlassian.email}
                onChange={e => setDraft(d => ({ ...d, atlassian: { ...d.atlassian, email: e.target.value } }))}
                placeholder="you@company.com"
                className="text-xs font-mono"
              />
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <Label className="text-xs">Confluence API Token</Label>
              <div className="relative">
                <Input
                  type={showAtlassianToken ? 'text' : 'password'}
                  value={draft.atlassian.apiToken}
                  onChange={e => setDraft(d => ({ ...d, atlassian: { ...d.atlassian, apiToken: e.target.value } }))}
                  placeholder="ATATT3x..."
                  className="text-xs font-mono pr-9"
                />
                <Hint label={showAtlassianToken ? 'Hide this key' : 'Show this key in plain text'} side="left" className="absolute right-1 top-1/2 -translate-y-1/2">
                  <button
                    type="button"
                    onClick={() => setShowAtlassianToken(v => !v)}
                    aria-label={showAtlassianToken ? 'Hide Confluence API token' : 'Show Confluence API token'}
                    aria-pressed={showAtlassianToken}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {showAtlassianToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </Hint>
              </div>
              <p className="text-xs text-muted-foreground">Used with Basic auth to fetch runbook pages + attachments, and by Release Runbook to save and create pages (your account needs edit permission there; a scoped token needs write scope). Atlassian tokens expire (one year at most) — when one does, Release Pilot and Release Runbook show <span className="text-foreground">API token expired</span> and every load fails with 401.</p>

              <div className="rounded-md border border-border bg-muted/30 px-3 py-2.5">
                <div className="mb-1.5 text-xs font-medium text-foreground">How to create and apply a token</div>
                <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
                  <li>
                    Open{' '}
                    <a href="https://id.atlassian.com/manage-profile/security/api-tokens" target="_blank" rel="noopener noreferrer" className="text-info hover:underline">
                      id.atlassian.com → Security → API tokens
                    </a>.
                  </li>
                  <li>Click <span className="text-foreground">Create API token</span> — the classic one, not “with scopes”; that is what the Confluence REST API here accepts.</li>
                  <li>Name it <span className="font-mono text-foreground">devForge</span>, set an expiry, create it, and copy the value — it is shown only once.</li>
                  <li>Paste it above with the matching account email, then <span className="text-foreground">Test token</span> and <span className="text-foreground">Save</span>.</li>
                  <li>Revoke the old token on that same Atlassian page once the new one tests green.</li>
                </ol>
                <div className="mt-2 flex items-center gap-2">
                  <Hint label="Call Confluence with these credentials and report what it says">
                    <Button size="sm" variant="outline" onClick={testAtlassianToken} disabled={tokenTest.testing}>
                      {tokenTest.testing ? 'Testing…' : 'Test token'}
                    </Button>
                  </Hint>
                  {tokenTest.text && (
                    <span className={`text-xs ${tokenTest.state === 'valid' ? 'text-success' : 'text-destructive'}`}>
                      {tokenTest.text}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Appearance Tab — applies instantly, so nothing here goes through Save. */}
        {tab === 'appearance' && (
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Theme</Label>
            <div className="flex gap-2" role="radiogroup" aria-label="Theme">
              {THEME_OPTIONS.map(({ value, label, Icon }) => (
                <Button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={theme === value}
                  variant={theme === value ? 'secondary' : 'outline'}
                  size="sm"
                  onClick={() => setTheme(value)}
                  className="gap-1.5"
                >
                  <Icon className="size-4" /> {label}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">System follows your operating system's light or dark setting.</p>
          </div>
        )}

        {/* Release notes Tab — read-only list fetched from GitHub Releases. */}
        {tab === 'releases' && <ReleaseNotesList />}

        <div className="flex justify-end gap-2 mt-4 pt-4 border-t">
          {tab === 'appearance' || tab === 'releases' ? (
            <Button variant="ghost" onClick={onClose}>Close</Button>
          ) : (
            <>
              <Hint label="Close without saving — unsaved edits are lost">
                <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
              </Hint>
              <Hint label="Write these settings to disk and close">
                <Button onClick={handleSave} disabled={saving}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </Hint>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
