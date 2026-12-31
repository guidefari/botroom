import type { AppleHealthSettings } from '@/settings/apple-health';
import type { WhatsAppSettings } from '@/settings/whatsapp';
import type { WebSearchExaSettings, WebSearchSettings } from '@/web-search';
import {
  appleHealthStatus,
  searchStatus,
  voiceStatus,
  whatsappStatus,
} from '@/settings/tool-status';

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
  const exa: WebSearchExaSettings = {
    provider: 'exa',
    label: 'Exa',
    price: '',
    storage: true,
    allowed: true,
    connected: false,
    usingHouseholdKey: false,
    readable: null,
    last4: null,
    verification: 'first_use',
    verificationNote: 'Saved locally, checked on first use.',
    hostConfigured: true,
    setup: { keysUrl: 'https://dashboard.exa.ai', linkLabel: 'Open', steps: [], cost: '' },
  };
  const base: WebSearchSettings = {
    provider: 'tavily',
    label: 'Tavily',
    price: '',
    storage: true,
    allowed: true,
    connected: false,
    usingHouseholdKey: false,
    readable: null,
    last4: null,
    setup: { keysUrl: 'https://app.tavily.com', linkLabel: 'Open', steps: [], cost: '' },
    budget: { capMicros: null, spentMicros: 0, state: 'ok' },
    exa,
  };
  expect(searchStatus(base)).toEqual({ value: 'Host Exa (Automatic)' });
  expect(
    searchStatus({
      ...base,
      exa: { ...exa, connected: true, readable: true, last4: '9012' },
    }),
  ).toEqual({
    value: 'Exa key ending 9012',
    help: 'Saved locally, checked on first use.',
  });
});
