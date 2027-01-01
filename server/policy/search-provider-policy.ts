import { WORKSPACE_OWNER } from '../access/index.ts';
import { resolveSearchRoute, searchCallKey } from './search-route.ts';
import {
  DEFAULT_SEARCH_PROVIDER,
  EXA_API_BASE,
  EXA_SEARCH,
  isPublicLookupTool,
  searchProvider,
} from '../tools/index.ts';
import { applyHomeOrPublicExemption } from './home-read-exemption.ts';
import type { Policy } from './policy.ts';
import type { RequestTrust, RuleDecision } from './policy-records.ts';
import { toolSubject } from './tool-subject.ts';
import type { Crossing } from './tool-sinks.ts';

export type ExplicitSearchProvider = 'exa' | 'tavily';

export type SearchProviderRoute = {
  readonly provider: ExplicitSearchProvider;
  readonly hostname: string;
};

export type SearchProviderDecisionRequest = {
  readonly searchPlanKey?: string;
  readonly provider: unknown;
  readonly chatId: string;
  readonly botId: string;
  readonly account?: string;
  readonly principals: readonly string[];
  readonly trust?: RequestTrust;
  readonly rootRunId?: string | null;
  readonly grants?: readonly string[] | null;
  readonly cardId?: string | null;
  readonly recordUsage?: boolean;
  readonly recordedCrossing?: {
    readonly capabilityId?: string | null;
    readonly hosts?: readonly string[];
  } | null;
};

export type SearchProviderDecision = {
  readonly decision: RuleDecision;
  readonly reason: string;
  readonly ruleId: string | null;
  readonly capabilityId: string | null;
};

const TAVILY_SPEC = searchProvider(DEFAULT_SEARCH_PROVIDER);
const TAVILY_HOST = TAVILY_SPEC ? new URL(TAVILY_SPEC.base).hostname : null;
const EXA_HOST = new URL(EXA_API_BASE).hostname;

export function searchProviderRoute(provider: unknown): SearchProviderRoute | null {
  if (provider === DEFAULT_SEARCH_PROVIDER && TAVILY_HOST) {
    return { provider: 'tavily', hostname: TAVILY_HOST };
  }
  if (provider === EXA_SEARCH) {
    return { provider: 'exa', hostname: EXA_HOST };
  }
  return null;
}

function appliedCardCovers(
  policy: Policy,
  request: SearchProviderDecisionRequest,
  account: string,
  rootRunId: string | null,
  hostname: string,
  current: ReturnType<typeof resolveSearchRoute>,
): boolean {
  if (!request.cardId || !rootRunId) return false;
  const card = policy.card(request.cardId);
  if (
    !card ||
    card.status !== 'applied' ||
    card.deadline <= policy.now() ||
    card.revision !== policy.revision ||
    card.chatId !== request.chatId
  )
    return false;
  const { payload } = card;
  if (
    current.kind === 'corrupt' ||
    searchCallKey(payload.args, current, payload.page ?? null) !== payload.exact
  )
    return false;
  return (
    payload.kind === 'tool' &&
    payload.tool === 'web_search' &&
    payload.rootRunId === rootRunId &&
    payload.account === account &&
    payload.botId === request.botId &&
    Array.isArray(payload.crossing?.hosts) &&
    payload.crossing.hosts.includes(hostname)
  );
}

export function decideSearchProvider(
  policy: Policy,
  request: SearchProviderDecisionRequest,
): SearchProviderDecision {
  const route = searchProviderRoute(request.provider);
  if (!route) {
    return {
      decision: 'deny',
      reason: 'Unknown search provider route.',
      ruleId: null,
      capabilityId: null,
    };
  }
  const principals = [...request.principals];
  const account = request.account ?? WORKSPACE_OWNER;
  const current = resolveSearchRoute(policy, account);
  if (
    current.kind === 'corrupt' ||
    (request.searchPlanKey !== undefined && current.key !== request.searchPlanKey)
  ) {
    return {
      decision: 'deny',
      reason: 'Web search routing changed.',
      ruleId: null,
      capabilityId: null,
    };
  }
  for (const resource of [route.provider, route.hostname]) {
    const ruled = policy.decide({ action: 'web_read', resource }, principals);
    if (ruled.decision !== 'allow') {
      return {
        decision: ruled.decision,
        reason: ruled.reason,
        ruleId: ruled.ruleId ?? null,
        capabilityId: null,
      };
    }
  }
  const trust = request.trust ?? {};
  const rootRunId =
    typeof request.rootRunId === 'string' && request.rootRunId ? request.rootRunId : null;
  const legacy =
    route.provider === 'tavily' &&
    current.kind === 'default' &&
    request.searchPlanKey !== undefined &&
    request.recordedCrossing?.hosts?.includes(route.hostname) === true;
  const crossing: Crossing = {
    sink: 'net.read',
    hosts: [route.hostname],
    methods: [legacy ? 'GET' : 'POST'],
    ...(legacy ? {} : { path: '/search' }),
    hasQuery: true,
    ...(rootRunId ? { workItem: rootRunId } : {}),
  };
  const subject = toolSubject(
    {
      name: 'web_search',
      args: {},
      chatId: request.chatId,
      botId: request.botId,
      account,
      grants: request.grants ? [...request.grants] : null,
      trust,
    },
    crossing,
  );
  const result = applyHomeOrPublicExemption(
    policy.decideCrossing(subject, crossing, principals, null, null),
    'web_search',
    crossing,
    trust,
    isPublicLookupTool('web_search'),
  );
  if (result.decision === 'allow') {
    const alreadyRecorded =
      request.recordedCrossing?.capabilityId === result.capabilityId &&
      request.recordedCrossing?.hosts?.includes(route.hostname) === true;
    if (result.capabilityId && request.recordUsage === true && !alreadyRecorded) {
      const refused = policy.recordCrossing(subject, { ...crossing, host: route.hostname }, result);
      if (refused) {
        return { decision: 'deny', reason: refused, ruleId: null, capabilityId: null };
      }
    }
    return {
      decision: 'allow',
      reason: result.reason,
      ruleId: result.ruleId,
      capabilityId: result.capabilityId,
    };
  }
  if (
    result.decision === 'ask' &&
    appliedCardCovers(policy, request, account, rootRunId, route.hostname, current)
  ) {
    return {
      decision: 'allow',
      reason: 'You allowed this exact search provider once.',
      ruleId: null,
      capabilityId: null,
    };
  }
  return {
    decision: result.decision,
    reason: result.reason,
    ruleId: result.ruleId,
    capabilityId: null,
  };
}
