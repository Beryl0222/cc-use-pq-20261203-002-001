import { compareStrings, sortedUnique, type Analysis, type Candidate, type Context, type Evidence,
    type Polarity, type Strength, type Topic } from '../types.js';
import { normalize, source } from '../language/normalization.js';
import { compile, type Token } from '../language/lexicon.js';
import { effectiveTokens, quoted, split, type Clause } from '../language/clauses.js';
import { clauseScope, defaults, targetIds, topicScope, type ScopeState } from './scopes.js';
import { interpret } from './interpret.js';
import type { Policy } from '../language/policy.js';

export type ThreadAct = 'maintain' | 'cancel' | 'pause' | 'clarify';
export type IntentionStatus = 'active' | 'paused' | 'withdrawn';
export type PendingReason =
    | 'ambiguous_targets'
    | 'no_target'
    | 'origin_withdrawn'
    | 'dependency_withdrawn';

export interface CaseMessage {
    id: string;
    seq: number;
    text: string;
    context: Context;
    policyVersion: string;
    registeredAt: string;
    backfilled: boolean;
    addedBy: string;
    withdrawn?: { at: string; by: string; reason?: string };
}

export interface MessageReview {
    id: string;
    messageId: string;
    key: string;
    action: 'confirm' | 'dismiss';
    candidate?: string;
    polarity?: Exclude<Polarity, 'unknown'>;
    evidence?: Evidence;
    reason: string;
    actor: string;
    at: string;
}

export interface ReferenceResolution {
    id: string;
    action: 'bind' | 'dismiss' | 'reactivate' | 'keep_withdrawn';
    target?: string;
    actor: string;
    reason: string;
    at: string;
}

export interface IntentionEvent {
    type: 'established' | 'maintained' | 'paused' | 'withdrawn' | 'replaced' | 'reactivated' | 'clarified';
    messageId: string;
    clause?: Evidence;
    at: string;
    detail?: string;
}

export interface Intention {
    id: string;
    key: string;
    topic: Topic;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: Strength;
    status: IntentionStatus;
    originMessageId: string;
    originClause: Evidence;
    evidence: Evidence[];
    reviewIds: string[];
    provisional: boolean;
    events: IntentionEvent[];
}

export interface PendingReference {
    id: string;
    messageId: string;
    clause: Evidence;
    act: Exclude<ThreadAct, 'clarify'> | 'clarify';
    reason: PendingReason;
    candidates: string[];
    topic?: Topic;
    travelers: string[];
    legs: string[];
    resolution?: ReferenceResolution;
}

export interface MessageThread {
    messages: CaseMessage[];
    reviews: MessageReview[];
    resolutions: ReferenceResolution[];
}

export interface ThreadView {
    messages: CaseMessage[];
    intentions: Intention[];
    pending: PendingReference[];
    waitingReviews: { messageId: string; key: string; reason?: string }[];
    structural: { messageId: string; code: string; detail: string; evidence?: Evidence }[];
    reviewDivergences: { reviewId: string; messageId: string; key: string; reason: string }[];
}

const actKinds = new Set(['maintain', 'cancel', 'pause']);
const structuralCodes = new Set(['unclosed_quote', 'replacement_unbound', 'condition_unbound']);

export function now() {
    return new Date().toISOString();
}

function clauseOrdinal(candidate: Candidate): number {
    return Number(candidate.id.split('-')[1]);
}

interface ActClause {
    ordinal: number;
    act: Exclude<ThreadAct, 'clarify'>;
    connector: Token;
    topics: Topic[];
    travelers: string[];
    legs: string[];
    evidence: Evidence;
}

function actScope(clause: Clause, previous: ScopeState): ScopeState {
    const tokens = effectiveTokens(clause);
    const travelers = tokens.filter(token => token.kind === 'traveler');
    const legs = tokens.filter(token => token.kind === 'leg');
    return {
        travelers: travelers.length
            ? { ids: sortedUnique(travelers.map(token => 'id' in token ? token.id : '')), tokens: travelers }
            : previous.travelers,
        legs: legs.length
            ? { ids: sortedUnique(legs.map(token => 'id' in token ? token.id : '')), tokens: legs }
            : previous.legs,
    };
}

function extractActs(message: CaseMessage, policy: Policy): ActClause[] {
    const document = normalize(message.text);
    const tokens = compile(policy, message.context).scan(document.text);
    const clauses = split(document.text, tokens);
    const acts: ActClause[] = [];
    let scopes: ScopeState = defaults(message.context);
    let block = -1;
    for (const clause of clauses) {
        if (clause.block !== block) {
            scopes = defaults(message.context);
        }
        const connector = effectiveTokens(clause).find((token): token is Extract<Token, { kind: 'connector' }> =>
            token.kind === 'connector' && actKinds.has(token.term.kind));
        if (connector) {
            const topicTokens = clause.tokens.filter((token): token is Extract<Token, { kind: 'topic' }> =>
                token.kind === 'topic' && !quoted(clause, token));
            // Anaphora clauses rarely restate the traveler/leg, so inherit each
            // dimension independently across soft-separated clauses.
            const scope = topicTokens.length
                ? topicScope(document.text, clause, topicTokens[0], actScope(clause, scopes))
                : actScope(clause, scopes);
            acts.push({
                ordinal: clause.ordinal,
                act: connector.term.kind as Exclude<ThreadAct, 'clarify'>,
                connector,
                topics: sortedUnique(topicTokens.map(token => token.term.topic)) as Topic[],
                travelers: targetIds(message.context, scope.travelers.ids, 'travelers'),
                legs: targetIds(message.context, scope.legs.ids, 'legs'),
                evidence: source(document, clause),
            });
        }
        scopes = clauseScope(clause, scopes);
        block = clause.block;
    }
    return acts;
}

interface Replay {
    intentions: Map<string, Intention>;
    pending: PendingReference[];
    revokedBy: Map<string, string>;
}

function slotOf(candidate: Candidate, context: Context): { key: string; traveler: string; leg: string }[] {
    const result: { key: string; traveler: string; leg: string }[] = [];
    for (const traveler of targetIds(context, candidate.travelers, 'travelers')) {
        for (const leg of targetIds(context, candidate.legs, 'legs')) {
            result.push({ key: [candidate.topic, traveler, leg].join('/'), traveler, leg });
        }
    }
    return result;
}

function citations(candidate: Candidate): Evidence[] {
    const entries = new Map<string, Evidence>();
    for (const { evidence } of candidate.findings) {
        entries.set(evidence.start + ':' + evidence.end, evidence);
    }
    return [...entries.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function matches(intention: Intention, act: ActClause): boolean {
    if (act.topics.length && !act.topics.includes(intention.topic)) {
        return false;
    }
    if (act.travelers.length && !act.travelers.includes(intention.traveler)) {
        return false;
    }
    if (act.legs.length && !act.legs.includes(intention.leg)) {
        return false;
    }
    return true;
}

function strengthRank(strength: Strength): number {
    return strength === 'strong' ? 2 : strength === 'request' ? 1 : 0;
}

export function resolveThread(
    thread: MessageThread,
    policies: Record<string, Policy>,
): ThreadView {
    const ordered = [...thread.messages].sort((a, b) => a.seq - b.seq || compareStrings(a.id, b.id));
    const analyses = new Map<string, Analysis>();
    for (const message of ordered) {
        const policy = policies[message.policyVersion];
        analyses.set(message.id, interpret(message.text, policy, message.context));
    }
    const full = replay(ordered, analyses, policies, thread, false, undefined);
    const live = replay(ordered, analyses, policies, thread, true, full);

    // Withdrawing a correction must not silently revive an intention whose only
    // revocation came from a message that is itself withdrawn. Keep the tombstone
    // and raise a clarification instead of treating the withdrawal as confirmation
    // of the original input.
    const withdrawnMessageIds = new Set(ordered.filter(message => message.withdrawn).map(message => message.id));
    for (const [intentionId, revokingMessageId] of full.revokedBy) {
        if (!withdrawnMessageIds.has(revokingMessageId)) {
            continue;
        }
        const fullIntention = full.intentions.get(intentionId);
        const liveIntention = live.intentions.get(intentionId);
        if (!fullIntention || !liveIntention || fullIntention.status !== 'withdrawn') {
            continue;
        }
        if (liveIntention.status === 'withdrawn') {
            // Another surviving message still keeps it withdrawn: nothing to ask.
            continue;
        }
        liveIntention.status = 'withdrawn';
        liveIntention.events.push({
            type: 'clarified',
            messageId: revokingMessageId,
            at: now(),
            detail: 'revoked_by_withdrawn_message',
        });
        if (!live.pending.some(item => item.id === 'r-origin-' + intentionId.replaceAll('/', '_'))) {
            live.pending.push({
                id: 'r-origin-' + intentionId.replaceAll('/', '_'),
                messageId: revokingMessageId,
                clause: fullIntention.originClause,
                act: 'clarify',
                reason: 'origin_withdrawn',
                candidates: [intentionId],
                topic: fullIntention.topic,
                travelers: [fullIntention.traveler],
                legs: [fullIntention.leg],
            });
        }
    }

    // Apply stored clarifications for withdrawn corrections. These never silently
    // confirm the original input: an agent must explicitly reactivate or close it.
    for (const reference of live.pending) {
        const resolution = thread.resolutions.find(item => item.id === reference.id);
        if (!resolution) {
            continue;
        }
        reference.resolution = resolution;
        if (resolution.action === 'reactivate' && reference.candidates[0]) {
            const target = live.intentions.get(reference.candidates[0]);
            if (target && target.status === 'withdrawn') {
                target.status = 'active';
                target.events.push({
                    type: 'reactivated',
                    messageId: reference.messageId,
                    clause: reference.clause,
                    at: now(),
                    detail: 'manual_reactivation',
                });
            }
        }
        // keep_withdrawn and dismiss leave the tombstone in place and merely close the question.
    }

    const intentions = [...live.intentions.values()]
        .sort((a, b) => compareStrings(a.key, b.key) || compareStrings(a.id, b.id));
    const orderIndex = (id: string) => ordered.findIndex(message => message.id === id);
    const pending = live.pending.sort((a, b) => orderIndex(a.messageId) - orderIndex(b.messageId)
        || compareStrings(a.id, b.id));

    const waitingReviews: ThreadView['waitingReviews'] = [];
    const structural: ThreadView['structural'] = [];
    for (const message of ordered.filter(item => !item.withdrawn)) {
        const analysis = analyses.get(message.id)!;
        const policy = policies[message.policyVersion];
        const actOrdinals = new Set(extractActs(message, policy).map(item => item.ordinal));
        for (const notice of analysis.notices.filter(item => structuralCodes.has(item.code))) {
            structural.push({ messageId: message.id, ...notice });
        }
        const latest = new Map(thread.reviews.filter(review => review.messageId === message.id)
            .map(review => [review.key, review]));
        for (const decision of analysis.decisions) {
            if (decision.status !== 'review' || latest.has(decision.key)) {
                continue;
            }
            // Decisions produced solely by an anaphora clause are handled as references,
            // not as message-level ambiguity to confirm.
            const supporting = [decision.primary, ...decision.fallback, ...decision.alternatives]
                .filter((candidate): candidate is Candidate => Boolean(candidate));
            if (supporting.length && supporting.every(candidate => actOrdinals.has(clauseOrdinal(candidate)))) {
                continue;
            }
            waitingReviews.push({ messageId: message.id, key: decision.key, reason: decision.reason });
        }
    }

    const reviewDivergences: ThreadView['reviewDivergences'] = [];
    for (const review of thread.reviews) {
        const message = ordered.find(item => item.id === review.messageId);
        if (!message) {
            reviewDivergences.push({ reviewId: review.id, messageId: review.messageId, key: review.key, reason: 'message_missing' });
            continue;
        }
        const analysis = analyses.get(message.id)!;
        const decision = analysis.decisions.find(item => item.key === review.key);
        if (!decision) {
            reviewDivergences.push({ reviewId: review.id, messageId: message.id, key: review.key, reason: 'decision_gone' });
            continue;
        }
        if (review.action === 'confirm' && review.candidate
            && !analysis.candidates.some(item => item.id === review.candidate)) {
            reviewDivergences.push({ reviewId: review.id, messageId: message.id, key: review.key, reason: 'candidate_gone' });
        }
    }

    return { messages: ordered, intentions, pending, waitingReviews, structural, reviewDivergences };
}

function replay(
    ordered: CaseMessage[],
    analyses: Map<string, Analysis>,
    policies: Record<string, Policy>,
    thread: MessageThread,
    skipWithdrawn: boolean,
    fullState: Replay | undefined,
): Replay {
    const state: Replay = {
        intentions: new Map(),
        pending: [],
        revokedBy: new Map(),
    };

    for (const message of ordered) {
        if (skipWithdrawn && message.withdrawn) {
            continue;
        }
        const analysis = analyses.get(message.id)!;
        const policy = policies[message.policyVersion];
        const acts = extractActs(message, policy);
        const actOrdinals = new Set(acts.map(item => item.ordinal));
        const reviews = new Map(thread.reviews.filter(item => item.messageId === message.id)
            .map(item => [item.key, item]));

        // Explicit preferences stated in this message (anaphora clauses excluded).
        const direct = analysis.candidates.filter(item => item.source === 'direct' && item.tier === 'primary'
            && !actOrdinals.has(clauseOrdinal(item)));
        const bySlot = new Map<string, Candidate[]>();
        for (const candidate of direct) {
            for (const slot of slotOf(candidate, message.context)) {
                const list = bySlot.get(slot.key) ?? [];
                list.push(candidate);
                bySlot.set(slot.key, list);
            }
        }
        for (const [key, candidates] of bySlot) {
            const decision = analysis.decisions.find(item => item.key === key);
            const review = reviews.get(key);
            const known = candidates.filter(item => item.polarity !== 'unknown');
            const isCountermand = (candidate: Candidate) =>
                candidate.findings.some(finding => finding.kind === 'countermand');
            const countermand = known.find(item => isCountermand(item));
            if (decision?.status === 'review' && !review) {
                if (known.length) {
                    establish(state, message, key, known[0], true);
                }
                continue;
            }
            if (review?.action === 'dismiss') {
                continue;
            }
            if (review?.action === 'confirm') {
                const candidate = analysis.candidates.find(item => item.id === review!.candidate);
                if (candidate) {
                    const intention = establish(state, message, key, candidate, false, review);
                    intention.polarity = review.polarity ?? candidate.polarity;
                    if (review.evidence) {
                        intention.evidence = [review.evidence];
                    }
                }
                continue;
            }
            const chosen = known.sort((a, b) => strengthRank(b.strength) - strengthRank(a.strength)
                || a.clause.start - b.clause.start)[0];
            if (!chosen) {
                continue;
            }
            const sameSlot = [...state.intentions.values()].filter(item => item.key === key
                && item.status !== 'withdrawn');
            if (sameSlot.length) {
                for (const previous of sameSlot) {
                    previous.status = 'withdrawn';
                    previous.events.push({ type: 'replaced', messageId: message.id, clause: citations(chosen)[0], at: now() });
                    state.revokedBy.set(previous.id, message.id);
                }
            } else if (countermand) {
                const targets = [...state.intentions.values()].filter(item => item.status !== 'withdrawn'
                    && targetIds(message.context, chosen.travelers, 'travelers').includes(item.traveler)
                    && targetIds(message.context, chosen.legs, 'legs').includes(item.leg)
                    && item.topic !== chosen.topic);
                if (targets.length === 1) {
                    const target = targets[0];
                    target.status = 'withdrawn';
                    target.events.push({ type: 'replaced', messageId: message.id, clause: citations(chosen)[0], at: now() });
                    state.revokedBy.set(target.id, message.id);
                } else {
                    // An unbound correction creates no arrangement; keep the words for clarification.
                    state.pending.push({
                        id: 'r-x-' + message.id + '-' + countermand.id,
                        messageId: message.id,
                        clause: countermand.clause,
                        act: 'cancel',
                        reason: targets.length ? 'ambiguous_targets' : 'no_target',
                        candidates: targets.map(item => item.id),
                        topic: countermand.topic,
                        travelers: targetIds(message.context, countermand.travelers, 'travelers'),
                        legs: targetIds(message.context, countermand.legs, 'legs'),
                    });
                    continue;
                }
            }
            establish(state, message, key, chosen, false);
        }

        // Anaphora-style acts: maintain / cancel / pause without a fresh preference.
        for (const act of acts) {
            const refId = 'r-' + message.id + '-' + act.ordinal + '-' + act.act;
            const stored = thread.resolutions.find(item => item.id === refId);
            // "照旧"维持生效意向，也可把暂停的意向恢复生效；撤回/暂停可作用于已暂停项。
            // 尚未经人工确认的临时意向不能作为指代对象。
            const eligible = (item: Intention) =>
                !item.provisional && (item.status === 'active' || item.status === 'paused');
            const candidates = [...state.intentions.values()]
                .filter(item => eligible(item) && matches(item, act));
            const pushPending = (reason: PendingReason, list: Intention[], resolution?: ReferenceResolution) => {
                state.pending.push({
                    id: refId,
                    messageId: message.id,
                    clause: act.evidence,
                    act: act.act,
                    reason,
                    candidates: list.map(item => item.id),
                    topic: act.topics.length === 1 ? act.topics[0] : undefined,
                    travelers: act.travelers,
                    legs: act.legs,
                    resolution,
                });
            };
            if (stored) {
                const target = stored.target ? state.intentions.get(stored.target) : undefined;
                if (stored.action === 'dismiss' || stored.action === 'keep_withdrawn') {
                    pushPending(candidates.length ? 'ambiguous_targets' : 'no_target', candidates, stored);
                    continue;
                }
                if (!target || target.status === 'withdrawn') {
                    pushPending('dependency_withdrawn', target ? [target] : candidates, stored);
                    continue;
                }
                applyAct(state, act, target, message);
                if (stored.action === 'reactivate') {
                    target.status = 'active';
                    target.events.push({ type: 'reactivated', messageId: message.id, clause: act.evidence, at: now() });
                }
                continue;
            }
            if (candidates.length === 1) {
                applyAct(state, act, candidates[0], message);
            } else {
                pushPending(candidates.length ? 'ambiguous_targets' : 'no_target', candidates);
            }
        }
    }

    if (skipWithdrawn) {
        // References originating from a message that is now withdrawn need fresh clarification.
        for (const item of state.pending) {
            const message = ordered.find(entry => entry.id === item.messageId);
            if (message?.withdrawn) {
                item.reason = 'dependency_withdrawn';
            }
        }
        // Manual resolutions bound to intentions introduced by a now-withdrawn message.
        for (const resolution of thread.resolutions) {
            if (!resolution.target || state.pending.some(item => item.resolution?.id === resolution.id)) {
                continue;
            }
            const origin = fullState?.intentions.get(resolution.target);
            const originMessage = origin && ordered.find(message => message.id === origin.originMessageId);
            const target = state.intentions.get(resolution.target);
            if (origin && originMessage?.withdrawn && (!target || target.status === 'withdrawn')) {
                state.pending.push({
                    id: 'r-dep-' + resolution.id,
                    messageId: originMessage.id,
                    clause: origin.originClause,
                    act: 'clarify',
                    reason: 'dependency_withdrawn',
                    candidates: [resolution.target],
                    topic: origin.topic,
                    travelers: [origin.traveler],
                    legs: [origin.leg],
                    resolution,
                });
            }
        }
    }
    return state;
}

function establish(
    state: Replay,
    message: CaseMessage,
    key: string,
    candidate: Candidate,
    provisional: boolean,
    review?: MessageReview,
): Intention {
    const [topic, traveler, leg] = key.split('/') as [Topic, string, string];
    // Deterministic across replays so full/live passes can match the same intention.
    const id = 'i-' + message.id + '-' + key;
    const existing = state.intentions.get(id);
    if (existing) {
        return existing;
    }
    const intention: Intention = {
        id,
        key,
        topic,
        traveler,
        leg,
        polarity: candidate.polarity,
        strength: candidate.strength,
        status: 'active',
        originMessageId: message.id,
        originClause: candidate.clause,
        evidence: citations(candidate),
        reviewIds: review ? [review.id] : [],
        provisional,
        events: [{ type: 'established', messageId: message.id, clause: candidate.clause, at: now() }],
    };
    state.intentions.set(intention.id, intention);
    return intention;
}

function applyAct(state: Replay, act: ActClause, target: Intention, message: CaseMessage) {
    if (act.act === 'maintain') {
        target.events.push({ type: 'maintained', messageId: message.id, clause: act.evidence, at: now() });
        if (target.status === 'paused') {
            target.status = 'active';
            target.events.push({ type: 'reactivated', messageId: message.id, clause: act.evidence, at: now() });
        }
    } else if (act.act === 'cancel') {
        target.status = 'withdrawn';
        target.events.push({ type: 'withdrawn', messageId: message.id, clause: act.evidence, at: now() });
        state.revokedBy.set(target.id, message.id);
    } else if (act.act === 'pause') {
        target.status = 'paused';
        target.events.push({ type: 'paused', messageId: message.id, clause: act.evidence, at: now() });
    }
}

export function threadBlockers(view: ThreadView): string[] {
    const blockers: string[] = [];
    if (view.pending.some(item => !item.resolution)) {
        blockers.push('pending_reference');
    }
    if (view.waitingReviews.length) {
        blockers.push('review_pending');
    }
    if (view.structural.length) {
        blockers.push('unresolved_text');
    }
    return blockers;
}
