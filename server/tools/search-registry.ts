import { EXA_API_BASE, EXA_SEARCH } from './exa-search.ts';

export const DPA = Object.freeze({ published: 'published', onRequest: 'on_request', none: 'none' });

export type KeyVerification = 'remote' | 'first_use';

export type SearchProviderSetup = {
  readonly keysUrl: string;
  readonly linkLabel: string;
  readonly steps: readonly string[];
  readonly cost: string;
};

export type SearchProvider = {
  readonly id: string;
  readonly kind: 'index';
  readonly label: string;
  readonly base: string;
  readonly keyPattern: RegExp;
  readonly invalidKeyMessage: string;
  readonly keyVerification: KeyVerification;
  readonly verificationNote: string;
  readonly microsPerQuery: number;
  readonly dpa: string;
  readonly storesResults: 'allowed';
  readonly price: string;
  readonly setup: SearchProviderSetup;
};

const defs: readonly SearchProvider[] = [
  {
    id: 'tavily',
    kind: 'index',
    label: 'Tavily',
    base: 'https://api.tavily.com',
    keyPattern: /^tvly-[A-Za-z0-9_-]{8,200}$/,
    invalidKeyMessage: 'That doesn’t look like a Tavily key. It starts with tvly-.',
    keyVerification: 'remote',
    verificationNote: 'Checked with Tavily before saving.',
    microsPerQuery: 8_000,
    dpa: DPA.onRequest,
    storesResults: 'allowed',
    price: '1,000 free searches a month, then $8 per 1,000.',
    setup: {
      keysUrl: 'https://app.tavily.com',
      linkLabel: 'Open app.tavily.com',
      steps: [
        'Open app.tavily.com and sign up or sign in. No card is needed.',
        'Copy the API key on the overview page. It starts with tvly-.',
        'In Tavily’s settings, turn off “Allow use of query data”.',
        'Paste the key here.',
      ],
      cost: '1,000 free searches a month, then $8 per 1,000.',
    },
  },
  {
    id: EXA_SEARCH,
    kind: 'index',
    label: 'Exa',
    base: EXA_API_BASE,
    keyPattern: /^[!-~]{16,256}$/,
    invalidKeyMessage:
      'That doesn’t look like an Exa API key. Paste a regular Exa API key with no spaces.',
    keyVerification: 'first_use',
    verificationNote: 'Saved locally, checked on first use.',
    microsPerQuery: 7_000,
    dpa: DPA.onRequest,
    storesResults: 'allowed',
    price: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
    setup: {
      keysUrl: 'https://dashboard.exa.ai/api-keys',
      linkLabel: 'Open dashboard.exa.ai',
      steps: [
        'Open dashboard.exa.ai and sign up or sign in. Starter includes $10 in free monthly credits.',
        'Create a regular API key (not an exa_sk_admin_ Admin key) and copy it.',
        'Starter and Developer plans may use query data to improve Exa. Zero Data Retention requires Growth or Enterprise.',
        'Paste the key here. Botroom saves it locally and checks it on first use.',
      ],
      cost: '$10 in free monthly credits on Starter, then $7 per 1,000 Auto searches.',
    },
  },
];

const byId = new Map<string, SearchProvider>(
  defs.map((def) => [
    def.id,
    Object.freeze({
      ...def,
      setup: Object.freeze({ ...def.setup, steps: Object.freeze([...def.setup.steps]) }),
    }),
  ]),
);
export const searchProvider = (id: unknown): SearchProvider | null =>
  typeof id === 'string' ? (byId.get(id) ?? null) : null;
export const DEFAULT_SEARCH_PROVIDER = 'tavily';
