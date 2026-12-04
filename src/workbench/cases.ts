import { absent, conflict, invalid, own, type Analysis, type Candidate, type Context,
    type Evidence, type Polarity } from '../types.js';
import { interpret } from '../semantics/interpret.js';
import { validateEvidence } from '../language/normalization.js';
import type { Policy } from '../language/policy.js';
import { now, resolveThread, threadBlockers,
    type CaseMessage, type Intention, type MessageReview, type MessageThread,
    type PendingReference, type ReferenceResolution, type ThreadView } from '../semantics/thread.js';

export interface Revision {
    number: number;
    text: string;
    context: Context;
    analysis: Analysis;
    addedBy: string;
    reviews: Review[];
}

export interface Review {
    key: string;
    action: 'confirm' | 'dismiss';
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
    actor: string;
    revision: number;
}

export interface DeskCase {
    id: string;
    status: 'open' | 'closed';
    revisions: Revision[];
    thread?: MessageThread;
    deliveries: Handoff[];
    threadDeliveries: ThreadHandoff[];
}

export interface ThreadHandoffLine {
    intentionId: string;
    key: string;
    topic: string;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: string;
    evidence: Evidence[];
    originMessageId: string;
    reviewed: boolean;
}

export interface ThreadHandoff {
    id: string;
    basis: 'thread';
    reviewer: string;
    at: string;
    lines: ThreadHandoffLine[];
    dismissed: string[];
    nonBinding: boolean;
    messageSnapshot: CaseMessage[];
}

export interface HandoffLine {
    topic: string;
    traveler: string;
    leg: string;
    polarity: Polarity;
    strength: string;
    evidence: Evidence[];
    conditional: { polarity: Polarity; evidence: Evidence[] }[];
    reviewed: boolean;
}

export interface Handoff {
    id: string;
    revision: number;
    policyVersion: string;
    reviewer: string;
    lines: HandoffLine[];
    dismissed: string[];
    nonBinding: boolean;
}

export function caseById(cases: Record<string,DeskCase>, id: string) {
    return own(cases,id) ?? absent('case_missing','找不到该工单');
}

export function current(record: DeskCase, expected?: number): Revision {
    const result = record.revisions.at(-1)!;
    if (expected !== undefined && result.number !== expected) {
        conflict('revision_changed','来件已被更新，请重新读取分析和原文');
    }
    return result;
}

export function addRevision(record: DeskCase, text: string, context: Context, policy: Policy, by: string) {
    const next = {
        number: (record.revisions.at(-1)?.number ?? 0) + 1,
        text,
        context,
        analysis: interpret(text,policy,context),
        addedBy: by,
        reviews: [],
    };
    record.revisions.push(next);
    return next;
}

interface ReviewInput {
    key: string;
    action: Review['action'];
    candidate?: string;
    polarity?: Exclude<Polarity,'unknown'>;
    evidence?: Evidence;
    reason: string;
}

export function review(revision: Revision, input: ReviewInput, actor: string) {
    const decision = revision.analysis.decisions.find(item => item.key === input.key);
    if (!decision) {
        absent('decision_missing','当前版本没有这项判读');
    }
    const candidateIds = new Set([decision.primary,...decision.fallback,...decision.alternatives]
        .flatMap(item => item ? [item.id] : []));
    if (input.action === 'confirm') {
        if (!input.candidate || !candidateIds.has(input.candidate) || !input.polarity || !input.evidence
            || !validateEvidence(revision.text,input.evidence)) {
            invalid('review_basis','确认须选择当前判读的具体候选，并定位准确原文');
        }
        const selected = revision.analysis.candidates.find(item => item.id === input.candidate)!;
        const anchored = selected.findings.some(f => f.kind === 'topic'
            && f.evidence.start >= input.evidence!.start && f.evidence.end <= input.evidence!.end);
        if (!anchored || selected.tier !== 'primary' || selected.source !== 'direct') {
            invalid('unrelated_evidence','确认依据须覆盖所选原始要求，且不能选引述或备选条件');
        }
    } else if (input.candidate || input.polarity || input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved = { ...input, actor, revision: revision.number };
    revision.reviews.push(saved);
    return saved;
}

function citations(candidate: Candidate): Evidence[] {
    const entries = new Map<string,Evidence>();
    for (const { evidence } of candidate.findings) {
        entries.set(evidence.start + ':' + evidence.end,evidence);
    }
    return [...entries.values()].sort((a,b) => a.start - b.start || a.end - b.end);
}

function pending(revision: Revision) {
    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    return revision.analysis.decisions.filter(item => item.status === 'review' && !latest.has(item.key)).map(item => item.key);
}

export function openReview(revision: Revision) {
    const done = new Map(revision.reviews.map(item => [item.key,item]));
    return {
        revision: revision.number,
        waiting: pending(revision),
        completed: [...done.values()],
        notices: revision.analysis.notices,
    };
}

export function handoff(record: DeskCase, expected: number, id: string, actor: string) {
    const revision = current(record,expected);
    if (record.deliveries.some(p => p.id === id)) {
        conflict('handoff_exists','此交接编号已经使用');
    }
    if (revision.analysis.notices.some(item => ['unclosed_quote','replacement_unbound','condition_unbound'].includes(item.code))) {
        conflict('unresolved_text','留言中存在未定位的引述、更改或备选条件，需要先更新工单文字');
    }
    const waiting = pending(revision);
    if (waiting.length) {
        conflict('review_pending','存在尚未确认的席位表达：' + waiting.join(', '));
    }

    const lines: HandoffLine[] = [];
    const dismissed: string[] = [];
    const latest = new Map(revision.reviews.map(item => [item.key,item]));
    for (const decision of revision.analysis.decisions) {
        const previous = latest.get(decision.key);
        if (previous?.action === 'dismiss') {
            dismissed.push(decision.key);
            continue;
        }
        const candidate = previous?.candidate
            ? revision.analysis.candidates.find(item => item.id === previous.candidate) : decision.primary;
        if (!candidate || (!previous && candidate.polarity === 'unknown')) {
            conflict('unexpected_review','该偏好还没有可用的办理依据');
        }
        lines.push({
            topic: decision.topic,
            traveler: decision.traveler,
            leg: decision.leg,
            polarity: previous?.polarity ?? candidate.polarity,
            strength: candidate.strength,
            evidence: previous?.evidence ? [previous.evidence] : citations(candidate),
            conditional: decision.fallback.filter(item => item.polarity !== 'unknown')
                .map(item => ({ polarity: item.polarity, evidence: citations(item) })),
            reviewed: Boolean(previous),
        });
    }
    const sides = new Map<string,Set<string>>();
    for (const line of lines.filter(item => item.polarity === 'favor' && ['window','aisle'].includes(item.topic))) {
        const slot = line.traveler + '/' + line.leg;
        const topics = sides.get(slot) ?? new Set();
        topics.add(line.topic);
        if (topics.size > 1) {
            conflict('exclusive_seat','同一旅客同段不能同时确认靠窗与靠过道');
        }
        sides.set(slot,topics);
    }
    const result: Handoff = {
        id,revision:revision.number,policyVersion:revision.analysis.policyVersion,
        reviewer:actor,lines,dismissed,nonBinding:true,
    };
    record.deliveries.push(result);
    return result;
}

// ---------------------------------------------------------------------------
// 追加留言与办理更正（消息线索）
// ---------------------------------------------------------------------------

export function requireOpen(record: DeskCase) {
    if (record.status === 'closed') {
        conflict('case_closed','工单已关闭，需先重开才能继续办理');
    }
}

export function ensureThread(record: DeskCase): MessageThread {
    if (!record.thread) {
        const first = record.revisions[0];
        if (!first) {
            absent('case_empty','工单还没有留言');
        }
        record.thread = {
            messages: [{
                id: 'm-1',
                seq: 1,
                text: first.text,
                context: first.context,
                policyVersion: first.analysis.policyVersion,
                registeredAt: now(),
                backfilled: false,
                addedBy: first.addedBy,
            }],
            reviews: [],
            resolutions: [],
        };
    }
    return record.thread;
}

export function viewThread(record: DeskCase, policies: Record<string, Policy>): ThreadView {
    return resolveThread(ensureThread(record), policies);
}

function messageById(thread: MessageThread, id: string): CaseMessage {
    return thread.messages.find(item => item.id === id)
        ?? absent('message_missing','找不到该条已登记留言');
}

export function appendMessage(record: DeskCase, id: string, text: string, context: Context | undefined,
    policy: Policy, actor: string): CaseMessage {
    requireOpen(record);
    const thread = ensureThread(record);
    if (thread.messages.some(item => item.id === id)) {
        conflict('message_exists','该留言编号已经使用');
    }
    const seq = thread.messages.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
    const message: CaseMessage = {
        id, seq, text,
        context: context ?? thread.messages.at(-1)!.context,
        policyVersion: policy.version,
        registeredAt: now(),
        backfilled: false,
        addedBy: actor,
    };
    thread.messages.push(message);
    return message;
}

export function backfillMessage(record: DeskCase, id: string, text: string, context: Context | undefined,
    policy: Policy, actor: string, afterMessage: string | undefined, beforeMessage: string | undefined,
    position: number | undefined): CaseMessage {
    requireOpen(record);
    const thread = ensureThread(record);
    if (thread.messages.some(item => item.id === id)) {
        conflict('message_exists','该留言编号已经使用');
    }
    const ordered = [...thread.messages].sort((a, b) => a.seq - b.seq);
    let seq: number;
    if (position !== undefined) {
        if (afterMessage || beforeMessage) {
            invalid('position_shape','补录位置只能选择前接、后接或序号中的一种方式');
        }
        if (!Number.isInteger(position) || position < 1 || position > ordered.length + 1) {
            invalid('position_range','补录序号须位于当前留言序号范围内');
        }
        seq = position;
    } else if (afterMessage) {
        if (beforeMessage) {
            invalid('position_shape','前接与后接不能同时指定');
        }
        const anchor = messageById(thread, afterMessage);
        seq = anchor.seq + 1;
    } else if (beforeMessage) {
        seq = messageById(thread, beforeMessage).seq;
    } else {
        invalid('position_required','补录旧留言须写明它在对话中的位置');
    }
    for (const message of thread.messages) {
        if (message.seq >= seq) {
            message.seq += 1;
        }
    }
    const created: CaseMessage = {
        id, seq, text,
        context: context ?? thread.messages.find(item => item.seq === seq + 1)?.context
            ?? thread.messages.at(-1)!.context,
        policyVersion: policy.version,
        registeredAt: now(),
        backfilled: true,
        addedBy: actor,
    };
    thread.messages.push(created);
    return created;
}

export function withdrawMessage(record: DeskCase, messageId: string, actor: string, reason: string): CaseMessage {
    requireOpen(record);
    const thread = ensureThread(record);
    const message = messageById(thread, messageId);
    if (message.withdrawn) {
        conflict('message_withdrawn','该留言已经撤回');
    }
    message.withdrawn = { at: now(), by: actor, reason };
    return message;
}

export function reviewMessage(record: DeskCase, policies: Record<string, Policy>, input: {
    messageId: string; key: string; action: Review['action']; candidate?: string;
    polarity?: Exclude<Polarity, 'unknown'>; evidence?: Evidence; reason: string;
}, actor: string): MessageReview {
    requireOpen(record);
    const thread = ensureThread(record);
    const message = messageById(thread, input.messageId);
    if (message.withdrawn) {
        conflict('message_withdrawn','不能在已撤回的留言上登记复核');
    }
    const analysis = interpret(message.text, policies[message.policyVersion], message.context);
    const decision = analysis.decisions.find(item => item.key === input.key)
        ?? absent('decision_missing','该留言中没有这项判读');
    const candidateIds = new Set([decision.primary, ...decision.fallback, ...decision.alternatives]
        .flatMap(item => item ? [item.id] : []));
    if (input.action === 'confirm') {
        if (!input.candidate || !candidateIds.has(input.candidate) || !input.polarity || !input.evidence
            || !validateEvidence(message.text, input.evidence)) {
            invalid('review_basis','确认须选择当前判读的具体候选，并定位准确原文');
        }
        const selected = analysis.candidates.find(item => item.id === input.candidate)!;
        const anchored = selected.findings.some(f => f.kind === 'topic'
            && f.evidence.start >= input.evidence!.start && f.evidence.end <= input.evidence!.end);
        if (!anchored || selected.tier !== 'primary' || selected.source !== 'direct') {
            invalid('unrelated_evidence','确认依据须覆盖所选原始要求，且不能选引述或备选条件');
        }
    } else if (input.candidate || input.polarity || input.evidence) {
        invalid('dismiss_basis','忽略该项时只保存处理理由');
    }
    const saved: MessageReview = {
        id: 'rv-' + (thread.reviews.length + 1) + '-' + message.id,
        messageId: message.id,
        key: input.key,
        action: input.action,
        candidate: input.candidate,
        polarity: input.polarity,
        evidence: input.evidence,
        reason: input.reason,
        actor,
        at: now(),
    };
    thread.reviews.push(saved);
    return saved;
}

export function resolveReference(record: DeskCase, policies: Record<string, Policy>, input: {
    referenceId: string; action: ReferenceResolution['action']; target?: string; reason: string;
}, actor: string): ReferenceResolution {
    requireOpen(record);
    const thread = ensureThread(record);
    if (thread.resolutions.some(item => item.id === input.referenceId)) {
        conflict('resolution_exists','该待确认项已有办理结论');
    }
    const view = resolveThread(thread, policies);
    const reference = view.pending.find(item => item.id === input.referenceId)
        ?? absent('reference_missing','找不到该待确认留言项');
    if (['bind'].includes(input.action)) {
        if (!input.target || !reference.candidates.includes(input.target)) {
            invalid('reference_target','须在系统列出的可核对意向范围内选择对象');
        }
    } else if (['reactivate', 'keep_withdrawn'].includes(input.action)) {
        if (reference.reason !== 'origin_withdrawn') {
            invalid('reference_action','该结论只适用于撤回更正后的恢复确认');
        }
    } else if (input.action === 'dismiss') {
        if (input.target) {
            invalid('dismiss_basis','标记无需办理时不需要选择对象');
        }
    }
    const saved: ReferenceResolution = {
        id: input.referenceId,
        action: input.action,
        target: input.target,
        actor,
        reason: input.reason,
        at: now(),
    };
    thread.resolutions.push(saved);
    return saved;
}

export function buildThreadHandoff(record: DeskCase, policies: Record<string, Policy>,
    id: string, actor: string): ThreadHandoff {
    requireOpen(record);
    const thread = ensureThread(record);
    if (record.threadDeliveries.some(item => item.id === id) || record.deliveries.some(item => item.id === id)) {
        conflict('handoff_exists','此交接编号已经使用');
    }
    const view = resolveThread(thread, policies);
    const blockers = threadBlockers(view);
    if (blockers.includes('unresolved_text')) {
        conflict('unresolved_text','留言中存在未定位的引述、更改或备选条件，需要先补录或更正原文');
    }
    if (blockers.includes('review_pending')) {
        conflict('review_pending','存在尚未确认的席位表达：'
            + view.waitingReviews.map(item => item.messageId + ':' + item.key).join(', '));
    }
    if (blockers.includes('pending_reference')) {
        conflict('reference_pending','存在指向不明的更正或撤回，需先与旅客核对原话：'
            + view.pending.filter(item => !item.resolution)
                .map(item => item.id).join(', '));
    }
    const dismissed = new Set<string>();
    const lines: ThreadHandoffLine[] = [];
    const sides = new Map<string, Set<string>>();
    for (const intention of view.intentions) {
        if (intention.status !== 'active') {
            continue;
        }
        const latestReview = thread.reviews.filter(review => intention.reviewIds.includes(review.id)).at(-1);
        if (latestReview?.action === 'dismiss') {
            dismissed.add(intention.key);
            continue;
        }
        if (intention.provisional) {
            conflict('unexpected_review','该偏好还没有可用的办理依据：' + intention.key);
        }
        if (intention.polarity === 'unknown') {
            conflict('unexpected_review','该偏好的态度仍不明确：' + intention.key);
        }
        if (['window', 'aisle'].includes(intention.topic)) {
            const slot = intention.traveler + '/' + intention.leg;
            const topics = sides.get(slot) ?? new Set<string>();
            topics.add(intention.topic);
            if (topics.size > 1) {
                conflict('exclusive_seat','同一旅客同段不能同时确认靠窗与靠过道');
            }
            sides.set(slot, topics);
        }
        lines.push({
            intentionId: intention.id,
            key: intention.key,
            topic: intention.topic,
            traveler: intention.traveler,
            leg: intention.leg,
            polarity: intention.polarity,
            strength: intention.strength,
            evidence: intention.evidence,
            originMessageId: intention.originMessageId,
            reviewed: intention.reviewIds.length > 0,
        });
    }
    const result: ThreadHandoff = {
        id,
        basis: 'thread',
        reviewer: actor,
        at: now(),
        lines,
        dismissed: [...dismissed].sort(),
        nonBinding: true,
        messageSnapshot: structuredClone(thread.messages),
    };
    record.threadDeliveries.push(result);
    return result;
}

export interface DeliveryLineStatus {
    handoffId: string;
    key: string;
    topic: string;
    traveler: string;
    leg: string;
    polarity: Polarity;
    state: 'active' | 'paused' | 'withdrawn' | 'replaced' | 'no_current_intention';
    currentIntentionId?: string;
    originMessageId: string;
    detail: string;
}

export interface DeliveryStatus {
    handoffId: string;
    at: string;
    lines: DeliveryLineStatus[];
    waitingTraveler: PendingReference[];
}

export function deliveryStatus(record: DeskCase, policies: Record<string, Policy>,
    handoffId: string): DeliveryStatus {
    const thread = ensureThread(record);
    const handoff = record.threadDeliveries.find(item => item.id === handoffId)
        ?? absent('handoff_missing','找不到该交接');
    const view = resolveThread(thread, policies);
    const byKey = new Map<string, Intention[]>();
    for (const intention of view.intentions) {
        const list = byKey.get(intention.key) ?? [];
        list.push(intention);
        byKey.set(intention.key, list);
    }
    const lines: DeliveryLineStatus[] = handoff.lines.map(line => {
        const base = {
            handoffId,
            key: line.key,
            topic: line.topic,
            traveler: line.traveler,
            leg: line.leg,
            polarity: line.polarity,
            originMessageId: line.originMessageId,
        };
        const current = byKey.get(line.key) ?? [];
        const live = current.find(item => item.status === 'active');
        const paused = current.find(item => item.status === 'paused');
        if (live && live.id === line.intentionId) {
            return { ...base, state: 'active', currentIntentionId: live.id, detail: '交接安排仍为当前意向' };
        }
        if (paused && paused.id === line.intentionId) {
            return { ...base, state: 'paused', currentIntentionId: paused.id, detail: '旅客要求暂停这项安排' };
        }
        const same = current.find(item => item.id === line.intentionId);
        if (same?.status === 'withdrawn') {
            const replacement = current.find(item => item.status === 'active');
            if (replacement) {
                return {
                    ...base, state: 'replaced', currentIntentionId: replacement.id,
                    detail: '原安排已撤销，并有明确替代意向',
                };
            }
            return { ...base, state: 'withdrawn', detail: '交接安排已被旅客撤销，尚无替代' };
        }
        const replacement = current.find(item => item.status === 'active');
        if (replacement) {
            return {
                ...base, state: 'replaced', currentIntentionId: replacement.id,
                detail: '同主题已有新的明确意向',
            };
        }
        return { ...base, state: 'no_current_intention', detail: '当前没有可交接的同主题意向' };
    });
    return {
        handoffId,
        at: handoff.at,
        lines,
        waitingTraveler: view.pending.filter(item => !item.resolution),
    };
}

export function closeCase(record: DeskCase, actor: string, reason: string) {
    requireOpen(record);
    record.status = 'closed';
    return { id: record.id, status: 'closed', closedAt: now(), closedBy: actor, reason };
}

export function reopenCase(record: DeskCase, actor: string, reason: string) {
    if (record.status !== 'closed') {
        conflict('case_open','工单尚未关闭');
    }
    record.status = 'open';
    return { id: record.id, status: 'open', reopenedAt: now(), reopenedBy: actor, reason };
}
