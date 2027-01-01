import type { AppleHealthSettings } from '@/settings/apple-health';
import type { WhatsAppSettings } from '@/settings/whatsapp';
import type { SearchRoutingPreference, WebSearchSettings } from '@/web-search';
import {
  appleHealthStatus,
  searchStatus,
  voiceStatus,
  whatsappStatus,
  type ToolStatus,
} from '@/settings/tool-status';
import { exaSettings, searchSettings } from '../web-search/fixtures';

const summary = (stt: string, tts: string, call: string) =>
  voiceStatus([
    { kind: 'call', isDefault: false, state: 'ready' },
    { kind: 'call', isDefault: true, state: call },
    { kind: 'tts', isDefault: true, state: tts },
    { kind: 'stt', isDefault: true, state: stt },
  ]);

test('Tools distinguishes an offline speech server from missing setup', () => {
  expect(summary('offline', 'ready', 'ready')).toEqual({
    help: 'Live calls ready. Read aloud ready. Dictation offline.',
  });
  expect(summary('not-set-up', 'offline', 'ready')).toEqual({
    help: 'Live calls ready. Read aloud offline. Dictation not set up.',
  });
});

test('Tools reports each default separately when only calls need setup', () => {
  expect(summary('ready', 'ready', 'not-set-up')).toEqual({
    help: 'Live calls not set up. Read aloud ready. Dictation ready.',
  });
});

test('Tools distinguishes saved Apple Health samples from active sync', () => {
  const saved: AppleHealthSettings = {
    connected: true,
    enabled: false,
    fitnessFocus: 'general',
    birthYear: null,
    sex: null,
    sourcePriorityByMetric: { sleep: [], vitals: [], steps: [], workouts: [] },
    webhook: { configured: false, last4: null, endpointTemplate: '' },
    sync: {
      totalSamples: 1,
      lastSyncAt: '2026-12-15T10:00:00Z',
      lastSyncSource: 'ios_healthkit',
      latestSleepAt: null,
      latestHrvAt: null,
      latestWorkoutAt: null,
      detectedSources: [],
    },
  };
  expect(appleHealthStatus(saved).value).toBe('Sync off');
  const active = { ...saved, enabled: true };
  expect(appleHealthStatus(active)).toEqual({ value: 'Synced', help: '1 sample on your server.' });
  expect(appleHealthStatus({ ...active, sync: { ...active.sync, totalSamples: 2 } }).help).toBe(
    '2 samples on your server.',
  );
});

test('Tools surfaces WhatsApp status labels and connected warnings cleanly', () => {
  const base: WhatsAppSettings = {
    storage: true,
    connected: false,
    status: 'disconnected',
    ownerPhone: '+447700900123',
    botPhone: null,
    defaultBotId: null,
    qr: null,
    pairingCode: null,
    pairingMode: null,
    voiceReplies: 'auto',
    followUps: true,
    lastError: null,
    lastConnectedAt: null,
    lastMessageAt: null,
  };
  expect(whatsappStatus(base).value).toBe('Not set up');
  expect(whatsappStatus({ ...base, status: 'connecting' }).value).toBe('Connecting…');
  expect(whatsappStatus({ ...base, status: 'reconnecting' }).value).toBe('Reconnecting…');
  expect(whatsappStatus({ ...base, status: 'logged_out' }).value).toBe('Logged out');
  expect(
    whatsappStatus({
      ...base,
      connected: true,
      status: 'connected',
      botPhone: '+447700900456',
      lastError: 'Some messages could not be decrypted.',
    }),
  ).toEqual({
    value: '+447700900456',
    help: 'Messages go to +447700900123. Some messages could not be decrypted.',
  });
});

test('Tools reports Exa saved-unverified and host-only Automatic status distinctly', () => {
  const exa = exaSettings({ hostConfigured: true });
  expect(searchStatus(searchSettings({ exa }))).toEqual({ value: 'Host Exa (Automatic)' });
  expect(
    searchStatus(
      searchSettings({ exa: { ...exa, connected: true, readable: true, last4: '9012' } }),
    ),
  ).toEqual({
    value: 'Exa key ending 9012',
    help: 'Saved locally, checked on first use.',
  });
});

const exaOnly: SearchRoutingPreference = { strategy: 'priority', order: ['exa'] };
const tavilyOnly: SearchRoutingPreference = { strategy: 'priority', order: ['tavily'] };
const priority: SearchRoutingPreference = { strategy: 'priority', order: ['tavily', 'exa'] };

const searchCases: readonly (readonly [string, Partial<WebSearchSettings>, ToolStatus])[] = [
  [
    'household Tavily',
    { usingHouseholdKey: true },
    {
      value: 'Household Tavily key',
      help: 'Uses the household’s shared key until you add your own.',
    },
  ],
  [
    'readable Exa only',
    { exa: exaSettings({ connected: true, readable: true, last4: '9012' }) },
    { value: 'Exa key ending 9012', help: 'Saved locally, checked on first use.' },
  ],
  [
    'chosen missing Exa',
    { connected: true, readable: true, last4: '1234', routing: exaOnly },
    {
      value: 'Exa unavailable',
      help: 'Exa is selected for web searches. Add a key or change routing in Web search settings.',
    },
  ],
  [
    'chosen missing Tavily',
    {
      routing: tavilyOnly,
      exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
    },
    {
      value: 'Tavily unavailable',
      help: 'Tavily is selected for web searches. Add a key or change routing in Web search settings.',
    },
  ],
  [
    'host-only Exa explicit',
    { routing: exaOnly, exa: exaSettings({ hostConfigured: true }) },
    {
      value: 'Exa unavailable',
      help: 'Host-configured Exa only applies to Automatic. Add your own Exa key or choose Automatic in Web search settings.',
    },
  ],
  [
    'unreadable Exa explicit with host',
    {
      routing: exaOnly,
      availability: { tavily: { status: 'missing' }, exa: { status: 'available' } },
      exa: exaSettings({ connected: true, readable: false, hostConfigured: true, last4: '9012' }),
    },
    { value: 'Can’t read Exa key', help: 'Replace it in Web search settings.' },
  ],
  [
    'unreadable Tavily',
    { connected: true, readable: false },
    { value: 'Can’t read the key', help: 'Replace it in Web search settings.' },
  ],
  [
    'unreadable household Tavily',
    {
      usingHouseholdKey: true,
      availability: { tavily: { status: 'unreadable' }, exa: { status: 'missing' } },
    },
    {
      value: 'Can’t read household key',
      help: 'Ask the household owner to replace the shared Tavily key in Web search settings.',
    },
  ],
  [
    'priority fallback Exa',
    {
      routing: priority,
      exa: exaSettings({ connected: true, readable: true, last4: '9012' }),
    },
    { value: 'Exa key ending 9012', help: 'Saved locally, checked on first use.' },
  ],
  ['missing automatic', {}, { help: 'Add a key so bots can search the web.' }],
];

test.each(searchCases)('Tools web search summary: %s', (_name, overrides, expected) => {
  expect(searchStatus(searchSettings(overrides))).toEqual(expected);
});
