import type { DatabaseSync } from 'node:sqlite';
import { WORKSPACE_OWNER } from '../access/index.ts';
import { UNATTENDED_CARD_WINDOW_MS } from '../store/index.ts';
import {
  DEFAULT_SEARCH_PROVIDER,
  EXA_API_BASE,
  SearchPreferenceError,
  isPublicLookupTool,
  readSearchPreference,
  searchProvider,
} from '../tools/index.ts';
import type { TrustDecision } from '../trust/index.ts';
import { hash, toolCallKey } from './call-key.ts';
import { applyHomeOrPublicExemption } from './home-read-exemption.ts';
import type {
  CallArgs,
  PolicyCard,
  RequestTrust,
  RuleDecision,
  ToolCallRequest,
} from './policy-records.ts';
import type { Policy } from './policy.ts';
import { toolSubject } from './tool-subject.ts';
import type { Crossing, ToolArgs } from './tool-sinks.ts';

type SearchProviderId = 'tavily' | 'exa';
type ResolvedSearchProvider = {
  readonly provider: SearchProviderId;
  readonly hostname: string;
};
type ExplicitSearchRoute = {
  readonly kind: 'explicit';
  readonly providers: readonly ResolvedSearchProvider[];
  readonly hosts: readonly string[];
};
type ResolvedSearchRoute =
  | { readonly kind: 'default'; readonly provider: ResolvedSearchProvider }
  | ExplicitSearchRoute
  | { readonly kind: 'corrupt'; readonly reason: string };
type SearchRuleRefusal = {
  readonly decision: RuleDecision;
  readonly reason: string;
  readonly ruleId: string | null;
  readonly destination: string | null;
  readonly capabilityId: null;
};
type ExplicitSearchDecision = TrustDecision & {
  readonly hosts: string[];
  readonly capabilityId: null;
};
type ExplicitSearchEvaluation =
  | { readonly kind: 'rule'; readonly result: SearchRuleRefusal }
  | { readonly kind: 'crossing_deny'; readonly result: ExplicitSearchDecision }
  | { readonly kind: 'ask'; readonly crossing: Crossing; readonly result: ExplicitSearchDecision }
  | {
      readonly kind: 'allow';
      readonly crossing: Crossing;
      readonly usedCapability: boolean;
      readonly result: ExplicitSearchDecision;
    };
type ExplicitSearchInput = {
  readonly args: CallArgs;
  readonly chatId: string;
  readonly botId: string;
  readonly account: string;
  readonly principals: string[];
  readonly rootRunId: string | null;
  readonly trust: RequestTrust;
  readonly grants: string[] | null;
  readonly providers: readonly ResolvedSearchProvider[];
};
type ExplicitSearchCallInput = Pick<
  ToolCallRequest,
  | 'args'
  | 'chatId'
  | 'botId'
  | 'account'
  | 'principals'
  | 'rootRunId'
  | 'trust'
  | 'requestKey'
  | 'deadline'
  | 'page'
  | 'grants'
  | 'cardless'
>;

const PROVIDER_HOST: Readonly<Record<SearchProviderId, string>> = Object.freeze({
  tavily: new URL(searchProvider(DEFAULT_SEARCH_PROVIDER)?.base ?? 'https://api.tavily.com')
    .hostname,
  exa: new URL(EXA_API_BASE).hostname,
});

export function isPublicWebSearch(name: string, args: ToolArgs | null | undefined): boolean {
  return name === 'web_search' && args?.source === undefined;
}

export function resolveSearchRoute(db: DatabaseSync, account: string): ResolvedSearchRoute {
  let preference;
  try {
    preference = readSearchPreference(db, account);
  } catch (error: unknown) {
    return {
      kind: 'corrupt',
      reason:
        error instanceof SearchPreferenceError
          ? error.message
          : 'Web search routing preference could not be read.',
    };
  }
  if (preference === null) {
    return { kind: 'default', provider: { provider: 'tavily', hostname: PROVIDER_HOST.tavily } };
  }
  const providers = preference.order.map((provider) => ({
    provider,
    hostname: PROVIDER_HOST[provider],
  }));
  return {
    kind: 'explicit',
    providers,
    hosts: providers.map((entry) => entry.hostname),
  };
}

export function searchCallKey(
  args: ToolArgs | null | undefined,
  route: Exclude<ResolvedSearchRoute, { kind: 'corrupt' }>,
  page: unknown = null,
): string {
  const base = toolCallKey('web_search', args, page);
  if (route.kind === 'default') return base;
  return hash({
    base,
    searchRoute: {
      hosts: [...route.hosts].sort(),
      methods: ['POST'],
      path: '/search',
    },
  });
}

export function explicitRouteCrossing(
  hosts: readonly string[],
  rootRunId: string | null,
): Crossing {
  const list = [...hosts];
  return {
    sink: 'net.read',
    hosts: list,
    methods: ['POST'],
    path: '/search',
    hasQuery: true,
    destination: list.length === 1 ? list[0] : list,
    ...(typeof rootRunId === 'string' && rootRunId ? { workItem: rootRunId } : {}),
  };
}

export function decideSearchProviderRules(
  policy: Policy,
  provider: ResolvedSearchProvider,
  principals: string[],
): SearchRuleRefusal | null {
  for (const resource of [provider.provider, provider.hostname]) {
    const ruled = policy.decide({ action: 'web_read', resource }, principals);
    if (ruled.decision !== 'allow') {
      return {
        decision: ruled.decision,
        reason: ruled.reason,
        ruleId: ruled.ruleId ?? null,
        destination: provider.hostname,
        capabilityId: null,
      };
    }
  }
  return null;
}

export function evaluateExplicitSearchRoute(
  policy: Policy,
  input: ExplicitSearchInput,
): ExplicitSearchEvaluation {
  const hosts = input.providers.map((entry) => entry.hostname);
  let ruleAsk: SearchRuleRefusal | null = null;
  let crossingAsk: (TrustDecision & { hosts: string[] }) | null = null;
  let firstAllow: (TrustDecision & { hosts: string[] }) | null = null;
  let usedCapability = false;

  for (const provider of input.providers) {
    const ruled = decideSearchProviderRules(policy, provider, input.principals);
    if (ruled) {
      if (ruled.decision === 'deny') return { kind: 'rule', result: ruled };
      ruleAsk ??= ruled;
      continue;
    }
    const crossing = explicitRouteCrossing([provider.hostname], input.rootRunId);
    const subject = toolSubject(
      {
        name: 'web_search',
        args: input.args,
        chatId: input.chatId,
        botId: input.botId,
        account: input.account,
        grants: input.grants,
        trust: input.trust,
      },
      crossing,
    );
    const decision = applyHomeOrPublicExemption(
      {
        ...policy.decideCrossing(subject, crossing, input.principals, null, null),
        hosts: [provider.hostname],
      },
      'web_search',
      crossing,
      input.trust,
      isPublicLookupTool('web_search'),
    );
    if (decision.decision === 'deny') {
      return { kind: 'crossing_deny', result: { ...decision, capabilityId: null } };
    }
    if (decision.decision === 'ask') {
      crossingAsk ??= decision;
    } else {
      firstAllow ??= decision;
      if (decision.capabilityId) usedCapability = true;
    }
  }

  if (ruleAsk) return { kind: 'rule', result: ruleAsk };
  const crossing = explicitRouteCrossing(hosts, input.rootRunId);
  const destination = hosts.length === 1 ? (hosts[0] ?? null) : [...hosts];
  if (crossingAsk) {
    return {
      kind: 'ask',
      crossing,
      result: { ...crossingAsk, hosts: [...hosts], destination, capabilityId: null },
    };
  }
  if (!firstAllow) {
    return {
      kind: 'rule',
      result: {
        decision: 'deny',
        reason: 'Unknown search provider route.',
        ruleId: null,
        destination: null,
        capabilityId: null,
      },
    };
  }
  return {
    kind: 'allow',
    crossing,
    usedCapability,
    result: { ...firstAllow, hosts: [...hosts], destination, capabilityId: null },
  };
}

export function decideSearchToolCall(policy: Policy, input: ExplicitSearchCallInput) {
  const account = input.account ?? WORKSPACE_OWNER;
  const route = resolveSearchRoute(policy.db, account);
  if (route.kind === 'corrupt') {
    return { decision: 'deny', reason: route.reason, capabilityId: null };
  }
  if (route.kind === 'default') {
    return decideSearchProviderRules(policy, route.provider, input.principals);
  }
  const {
    args,
    chatId,
    botId,
    principals,
    rootRunId,
    trust = {},
    requestKey,
    deadline,
    page = null,
    grants = null,
    cardless = false,
  } = input;
  const evaluated = evaluateExplicitSearchRoute(policy, {
    args,
    chatId,
    botId,
    account,
    principals,
    rootRunId,
    trust,
    grants,
    providers: route.providers,
  });
  if (evaluated.kind === 'rule' || evaluated.kind === 'crossing_deny') return evaluated.result;
  const exact = searchCallKey(args, route, page);
  const call = toolCallKey('web_search', args);
  if (evaluated.kind === 'allow') {
    policy.voidStalePageCards(chatId, rootRunId, call, exact);
    policy.spendToolCard(chatId, rootRunId, exact);
    return evaluated.result;
  }
  if (cardless) return { ...evaluated.result, decision: 'ask' };
  const spent = policy.spendToolCard(chatId, rootRunId, exact);
  if (spent) {
    return {
      ...evaluated.result,
      decision: 'allow',
      reason: 'You allowed this exact call once.',
      cardId: spent,
    };
  }
  policy.voidStalePageCards(chatId, rootRunId, call, exact);
  const waitingRow = policy.db
    .prepare(
      `SELECT id FROM policy_cards WHERE chatId=? AND status='pending' AND deadline>? AND json_extract(payload,'$.kind')='tool'
      AND json_extract(payload,'$.exact')=? AND json_extract(payload,'$.rootRunId')=? ORDER BY created LIMIT 1`,
    )
    .get(chatId, Date.now(), exact, rootRunId);
  const existing =
    waitingRow &&
    typeof waitingRow === 'object' &&
    'id' in waitingRow &&
    typeof waitingRow.id === 'string'
      ? policy.card(waitingRow.id)
      : null;
  if (existing)
    return { ...evaluated.result, decision: 'ask', cardId: existing.id, card: existing };
  const subject = toolSubject(
    { name: 'web_search', args, chatId, botId, account, grants, trust },
    evaluated.crossing,
  );
  let card: PolicyCard;
  try {
    card = policy.request({
      chatId,
      requestKey,
      payload: {
        kind: 'tool',
        tool: 'web_search',
        args,
        exact,
        call,
        rootRunId,
        account,
        botId,
        principals,
        crossing: evaluated.crossing,
        review: {
          reason: evaluated.result.reason,
          flagged: evaluated.result.flagged,
          destination: evaluated.result.destination,
        },
        ...policy.cardLabels(subject),
      },
      deadline:
        trust.unattended === true
          ? Math.max(deadline, Date.now() + UNATTENDED_CARD_WINDOW_MS)
          : deadline,
    });
  } catch (error: unknown) {
    return policy.cardRefused(error);
  }
  return { ...evaluated.result, decision: 'ask', cardId: card.id, card };
}
