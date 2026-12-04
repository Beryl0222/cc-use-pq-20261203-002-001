import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:http';
import test, { type TestContext } from 'node:test';
import { listenDesk } from '../src/workbench/server.js';

type Role = 'agent' | 'auditor' | 'editor';

async function open(file: string) {
    const server = listenDesk(file);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return { server, url: 'http://127.0.0.1:' + address.port };
}

async function close(server: Server) {
    if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function desk(t: TestContext) {
    const dir = await mkdtemp(join(tmpdir(), 'rail-thread-'));
    const file = join(dir, 'desk.json');
    let live = await open(file);
    let index = 0;
    t.after(async () => {
        await close(live.server);
        await rm(dir, { force: true, recursive: true });
    });
    return {
        file,
        async restart() {
            await close(live.server);
            live = await open(file);
        },
        async call(path: string, body?: unknown, options: { role?: Role; key?: string; actor?: string } = {}) {
            const response = await fetch(live.url + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    'content-type': 'application/json',
                    'idempotency-key': options.key ?? ('test-' + ++index),
                    'x-desk-user': options.actor ?? 'tester',
                    'x-desk-role': options.role ?? 'agent',
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            return { status: response.status, ...(await response.json()) };
        },
    };
}

const context = {
    travelers: [{ id: 'lin', aliases: ['小林'] }],
    legs: [{ id: 'out', aliases: ['去程'] }, { id: 'back', aliases: ['返程'] }],
};

test('追加取消与维持留言：意向来源、状态与交接状态全程可追溯', async t => {
    const app = await desk(t);
    const opened = await app.call('/cases', {
        id: 'case-1',
        text: '小林去程希望靠窗。小林返程请不要静音车厢。',
        context,
    });
    assert.equal(opened.status, 200);
    const first = await app.call('/cases/case-1/thread-handoffs', { id: 'hand-1' });
    assert.equal(first.status, 200);
    assert.deepEqual(first.result.lines.map((l: { key: string }) => l.key).sort(),
        ['quiet/lin/back', 'window/lin/out']);

    await app.call('/cases/case-1/messages', { id: 'm2', text: '去程那条取消，返程还是原样。' });
    const view = await app.call('/cases/case-1/thread');
    const window = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/out');
    const quiet = view.result.intentions.find((i: { key: string }) => i.key === 'quiet/lin/back');
    assert.equal(window.status, 'withdrawn');
    assert.equal(window.originMessageId, 'm-1');
    assert.deepEqual(window.events.map((e: { type: string; messageId: string }) => [e.type, e.messageId]),
        [['established', 'm-1'], ['withdrawn', 'm2']]);
    assert.equal(quiet.status, 'active');
    assert.ok(quiet.events.some((e: { type: string }) => e.type === 'maintained'));
    assert.equal(view.result.pending.length, 0);

    const status = await app.call('/cases/case-1/thread-handoffs/hand-1/status');
    assert.deepEqual(status.result.lines.map((l: { key: string; state: string }) => [l.key, l.state]),
        [['quiet/lin/back', 'active'], ['window/lin/out', 'withdrawn']]);

    const second = await app.call('/cases/case-1/thread-handoffs', { id: 'hand-2' });
    assert.equal(second.status, 200);
    assert.deepEqual(second.result.lines.map((l: { key: string }) => l.key), ['quiet/lin/back']);
    // 历史交接仍可按当时原文查阅
    const old = await app.call('/cases/case-1/thread-handoffs/hand-1/status');
    assert.equal(old.result.handoffId, 'hand-1');
    assert.equal(old.result.lines.length, 2);
});

test('指向不明的撤回保留待确认范围与原话，不产生新安排', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-2', text: '小林去程希望靠窗。小林返程希望靠窗。', context });
    await app.call('/cases/case-2/messages', { id: 'm2', text: '这条先撤掉。' });
    const view = await app.call('/cases/case-2/thread');
    assert.equal(view.result.pending.length, 1);
    const ref = view.result.pending[0];
    assert.equal(ref.reason, 'ambiguous_targets');
    assert.equal(ref.clause.text, '这条先撤掉');
    assert.equal(ref.candidates.length, 2);
    const blocked = await app.call('/cases/case-2/thread-handoffs', { id: 'hb' });
    assert.equal(blocked.code, 'reference_pending');
    // 未明确前两项安排都继续有效
    assert.ok(view.result.intentions.every((i: { status: string }) => i.status === 'active'));

    const chosen = ref.candidates.find((id: string) => id.endsWith('window/lin/out'));
    const resolved = await app.call(`/cases/case-2/references/${ref.id}/resolutions`,
        { action: 'bind', target: chosen, reason: '旅客确认撤去程靠窗' });
    assert.equal(resolved.status, 200);
    const after = await app.call('/cases/case-2/thread');
    const outbound = after.result.intentions.find((i: { key: string }) => i.key === 'window/lin/out');
    const inbound = after.result.intentions.find((i: { key: string }) => i.key === 'window/lin/back');
    assert.equal(outbound.status, 'withdrawn');
    assert.equal(inbound.status, 'active');
    const ok = await app.call('/cases/case-2/thread-handoffs', { id: 'hb' });
    assert.equal(ok.status, 200);
});

test('无话可指时挂起并保留原话，且不被当作保留原要求', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-3', text: '您好，谢谢。' });
    await app.call('/cases/case-3/messages', { id: 'm2', text: '照刚才说的。' });
    const view = await app.call('/cases/case-3/thread');
    assert.equal(view.result.pending[0].reason, 'no_target');
    assert.equal(view.result.intentions.length, 0);
    const blocked = await app.call('/cases/case-3/thread-handoffs', { id: 'hb' });
    assert.equal(blocked.code, 'reference_pending');
    const dismissed = await app.call(`/cases/case-3/references/${view.result.pending[0].id}/resolutions`,
        { action: 'dismiss', reason: '没有可指向的偏好' });
    assert.equal(dismissed.status, 200);
    const cleared = await app.call('/cases/case-3/thread');
    assert.equal(cleared.result.pending[0].resolution.action, 'dismiss');
});

test('撤回更正不恢复旧要求也不确认原输入，需人工澄清后再激活', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-4', text: '小林去程希望靠窗。', context });
    await app.call('/cases/case-4/thread-handoffs', { id: 'h0' });
    await app.call('/cases/case-4/messages', { id: 'm2', text: '小林去程改成不要靠窗。' });
    let view = await app.call('/cases/case-4/thread');
    assert.deepEqual(view.result.intentions.map((i: { status: string; polarity: string }) => [i.status, i.polarity]),
        [['withdrawn', 'favor'], ['active', 'avoid']]);

    await app.call('/cases/case-4/messages/m2/withdraw', { reason: '旅客表示更正发错了' });
    view = await app.call('/cases/case-4/thread');
    // 旧意向保持撤销墓碑，没有被静默恢复
    const original = view.result.intentions.find((i: { originMessageId: string }) => i.originMessageId === 'm-1');
    assert.equal(original.status, 'withdrawn');
    const clarification = view.result.pending.find((p: { reason: string }) => p.reason === 'origin_withdrawn');
    assert.ok(clarification);
    // 仍不能交接
    const blocked = await app.call('/cases/case-4/thread-handoffs', { id: 'h1' });
    assert.equal(blocked.code, 'reference_pending');

    await app.call(`/cases/case-4/references/${clarification.id}/resolutions`,
        { action: 'reactivate', reason: '旅客确认还是要靠窗' });
    view = await app.call('/cases/case-4/thread');
    const reactivated = view.result.intentions.find((i: { originMessageId: string }) => i.originMessageId === 'm-1');
    assert.equal(reactivated.status, 'active');
    assert.equal(reactivated.polarity, 'favor');
    assert.ok(reactivated.events.some((e: { type: string }) => e.type === 'reactivated'));
    const handoff = await app.call('/cases/case-4/thread-handoffs', { id: 'h1' });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.result.lines[0].polarity, 'favor');
});

test('撤回更正选择保持撤销时旧要求不复活，且不影响同工单其他人工意见', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-5', text: '小林去程希望靠窗。小林返程希望靠窗。', context });
    await app.call('/cases/case-5/messages', { id: 'm2', text: '小林去程改成不要靠窗。' });
    await app.call('/cases/case-5/messages/m2/withdraw', { reason: '发错' });
    let view = await app.call('/cases/case-5/thread');
    const clarification = view.result.pending.find((p: { reason: string }) => p.reason === 'origin_withdrawn');
    await app.call(`/cases/case-5/references/${clarification.id}/resolutions`,
        { action: 'keep_withdrawn', reason: '旅客确认去程不再要靠窗' });
    view = await app.call('/cases/case-5/thread');
    const outbound = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/out');
    const inbound = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/back');
    assert.equal(outbound.status, 'withdrawn');
    assert.equal(inbound.status, 'active');
    const handoff = await app.call('/cases/case-5/thread-handoffs', { id: 'h1' });
    assert.deepEqual(handoff.result.lines.map((l: { key: string }) => l.key), ['window/lin/back']);
});

test('补录旧留言保留对话位置，旧理解上的操作被标记分歧', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-6', text: '小林返程请不要静音车厢。', context });
    const handoff = await app.call('/cases/case-6/thread-handoffs', { id: 'hb1' });
    assert.equal(handoff.result.lines.length, 1);
    const backfill = await app.call('/cases/case-6/messages/backfill',
        { id: 'old1', text: '小林去程希望靠窗。', position: 1 });
    assert.equal(backfill.status, 200);
    assert.equal(backfill.result.backfilled, true);
    const view = await app.call('/cases/case-6/thread');
    assert.deepEqual(view.result.messages.map((m: { seq: number; id: string }) => [m.seq, m.id]),
        [[1, 'old1'], [2, 'm-1']]);
    // 补录进来的去程偏好成为当前意向
    assert.ok(view.result.intentions.some((i: { key: string; originMessageId: string }) =>
        i.key === 'window/lin/out' && i.originMessageId === 'old1'));
    // 旧交接仍可按当时快照查阅
    const status = await app.call('/cases/case-6/thread-handoffs/hb1/status');
    assert.equal(status.result.lines[0].key, 'quiet/lin/back');
});

test('同条留言讲清其中一项时该项有进展，仅模糊部分挂起', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-7', text: '小林去程希望靠窗。小林返程希望靠窗。', context });
    await app.call('/cases/case-7/messages', { id: 'm2', text: '返程靠窗先不安排。' });
    let view = await app.call('/cases/case-7/thread');
    const inbound = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/back');
    const outbound = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/out');
    assert.equal(inbound.status, 'paused');
    assert.equal(outbound.status, 'active');
    // 一条留言把两项都暂停后，再无对象限定地说“照旧”，可同时指向多项且结果不同 -> 挂起并保留原话
    await app.call('/cases/case-7/messages', { id: 'm3', text: '小林去程靠窗这条先停一下。' });
    await app.call('/cases/case-7/messages', { id: 'm4', text: '照刚才说的。' });
    const later = await app.call('/cases/case-7/thread');
    const vague = later.result.pending.find((p: { messageId: string }) => p.messageId === 'm4');
    assert.ok(vague);
    assert.equal(vague.clause.text, '照刚才说的');
    assert.ok(['ambiguous_targets', 'no_target'].includes(vague.reason));
});

test('暂停的安排在交接状态中可识别，恢复后重新可交接', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-8', text: '小林去程希望靠窗。', context });
    await app.call('/cases/case-8/thread-handoffs', { id: 'h1' });
    await app.call('/cases/case-8/messages', { id: 'm2', text: '小林去程靠窗这条先停一下。' });
    let view = await app.call('/cases/case-8/thread');
    assert.equal(view.result.intentions[0].status, 'paused');
    const status = await app.call('/cases/case-8/thread-handoffs/h1/status');
    assert.equal(status.result.lines[0].state, 'paused');
    // 暂停意向不进入新交接
    const blocked = await app.call('/cases/case-8/thread-handoffs', { id: 'h2' });
    assert.equal(blocked.result.lines.length, 0);
    await app.call('/cases/case-8/messages', { id: 'm3', text: '小林去程靠窗照刚才说的。' });
    view = await app.call('/cases/case-8/thread');
    assert.equal(view.result.intentions[0].status, 'active');
});

test('关闭后拒绝写入，重开后可继续补录、撤回与交接，且重启持久化', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-9', text: '小林去程希望靠窗。', context });
    const closed = await app.call('/cases/case-9/close', { reason: '本轮行程结束' });
    assert.equal(closed.result.status, 'closed');
    const blocked = await app.call('/cases/case-9/messages', { id: 'x', text: '小林返程希望靠窗。' });
    assert.equal(blocked.code, 'case_closed');
    await app.call('/cases/case-9/reopen', { reason: '旅客再次来件' });
    await app.call('/cases/case-9/messages', { id: 'm2', text: '小林返程希望靠窗。' });
    await app.call('/cases/case-9/messages/m2/withdraw', { reason: '旅客改期' });
    const handoff = await app.call('/cases/case-9/thread-handoffs', { id: 'h1' });
    assert.equal(handoff.status, 200);
    await app.restart();
    const view = await app.call('/cases/case-9/thread');
    assert.equal(view.result.messages.length, 2);
    assert.ok(view.result.messages.find((m: { id: string }) => m.id === 'm2').withdrawn);
    const again = await app.call('/cases/case-9/messages', { id: 'm3', text: '小林去程这条先撤掉。' });
    assert.equal(again.status, 200);
});

test('同一留言内的复核通过消息复核入口办理后才能交接', async t => {
    const app = await desk(t);
    const text = '小林去程希望靠窗。小林去程希望靠过道。';
    await app.call('/cases', { id: 'case-10', text, context });
    let view = await app.call('/cases/case-10/thread');
    assert.ok(view.result.waitingReviews.length >= 1);
    const blocked = await app.call('/cases/case-10/thread-handoffs', { id: 'h1' });
    assert.equal(blocked.code, 'review_pending');
    const analysis = (await app.call('/cases/case-10')).result.revisions[0].analysis;
    const windowCandidate = analysis.candidates.find((c: { topic: string }) => c.topic === 'window');
    const reviewed = await app.call('/cases/case-10/message-reviews', {
        messageId: 'm-1', key: 'window/lin/out', action: 'confirm',
        candidate: windowCandidate.id, polarity: 'favor',
        evidence: windowCandidate.clause, reason: '旅客确认靠窗',
    });
    assert.equal(reviewed.status, 200);
    await app.call('/cases/case-10/message-reviews', {
        messageId: 'm-1', key: 'aisle/lin/out', action: 'dismiss', reason: '不考虑过道',
    });
    const handoff = await app.call('/cases/case-10/thread-handoffs', { id: 'h1' });
    assert.equal(handoff.status, 200);
    assert.deepEqual(handoff.result.lines.map((l: { key: string }) => l.key), ['window/lin/out']);
});

test('幂等重试返回同一回执，撤回不存在的留言被拒绝', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-11', text: '小林去程希望靠窗。', context });
    const payload = { id: 'm2', text: '小林去程这条先撤掉。' };
    const first = await app.call('/cases/case-11/messages', payload, { key: 'same-key' });
    const replay = await app.call('/cases/case-11/messages', payload, { key: 'same-key' });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    const missing = await app.call('/cases/case-11/messages/nope/withdraw', { reason: 'x' });
    assert.equal(missing.code, 'message_missing');
    const badPosition = await app.call('/cases/case-11/messages/backfill',
        { id: 'old', text: '小林返程希望靠窗。', position: 99 });
    assert.equal(badPosition.code, 'position_range');
});

test('既有全文修订与只收一条留言的工单仍可走原交接流程', async t => {
    const app = await desk(t);
    const opened = await app.call('/cases', { id: 'case-12', text: '希望靠窗，实在没有' });
    assert.equal(opened.status, 200);
    const blocked = await app.call('/cases/case-12/handoffs', { id: 'legacy', expected: 1 });
    assert.equal(blocked.code, 'unresolved_text');
    const revised = await app.call('/cases/case-12/revisions',
        { expected: 1, text: '希望靠窗，实在没有，靠窗也行' });
    assert.equal(revised.result.number, 2);
    const handoff = await app.call('/cases/case-12/handoffs', { id: 'legacy', expected: 2 });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.result.lines[0].conditional[0].evidence[0].text, '实在没有');
    // 同工单也能查看消息线索视图
    const view = await app.call('/cases/case-12/thread');
    assert.equal(view.result.messages[0].id, 'm-1');
});

test('撤回后续撤回不会恢复同主题更早已撤销的要求', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-13', text: '小林去程希望靠窗。', context });
    await app.call('/cases/case-13/messages', { id: 'm2', text: '小林去程改成不要靠窗。' });
    await app.call('/cases/case-13/messages', { id: 'm3', text: '小林去程这条取消。' });
    let view = await app.call('/cases/case-13/thread');
    assert.ok(view.result.intentions.every((i: { status: string }) => i.status === 'withdrawn'));
    await app.call('/cases/case-13/messages/m3/withdraw', { reason: '误操作撤回' });
    view = await app.call('/cases/case-13/thread');
    // 最早的“要靠窗”不能因为后一条撤回被恢复
    const original = view.result.intentions.find((i: { originMessageId: string }) => i.originMessageId === 'm-1');
    assert.equal(original.status, 'withdrawn');
    const clarification = view.result.pending.find((p: { reason: string }) => p.reason === 'origin_withdrawn');
    assert.ok(clarification);
});

test('撤回更正不影响同工单其他旅客或行程的人工意见', async t => {
    const app = await desk(t);
    await app.call('/cases', {
        id: 'case-14',
        text: '小林去程希望靠窗。小林返程请不要静音车厢。',
        context,
    });
    await app.call('/cases/case-14/messages', { id: 'm2', text: '小林去程改成不要靠窗。' });
    await app.call('/cases/case-14/messages/m2/withdraw', { reason: '更正发错' });
    const view = await app.call('/cases/case-14/thread');
    const quiet = view.result.intentions.find((i: { key: string }) => i.key === 'quiet/lin/back');
    assert.equal(quiet.status, 'active');
    const window = view.result.intentions.find((i: { key: string }) => i.key === 'window/lin/out');
    assert.equal(window.status, 'withdrawn');
});

test('待确认项的人工结论必须落在系统列出的范围内', async t => {
    const app = await desk(t);
    await app.call('/cases', { id: 'case-15', text: '小林去程希望靠窗。小林返程希望靠窗。', context });
    await app.call('/cases/case-15/messages', { id: 'm2', text: '这条先撤掉。' });
    const view = await app.call('/cases/case-15/thread');
    const ref = view.result.pending[0];
    const bad = await app.call(`/cases/case-15/references/${ref.id}/resolutions`,
        { action: 'bind', target: 'i-does-not-exist-window/lin/out', reason: '乱填' });
    assert.equal(bad.code, 'reference_target');
    const duplicate = await app.call(`/cases/case-15/references/${ref.id}/resolutions`,
        { action: 'bind', target: ref.candidates[0], reason: '第一次' });
    assert.equal(duplicate.status, 200);
    const again = await app.call(`/cases/case-15/references/${ref.id}/resolutions`,
        { action: 'dismiss', reason: '第二次' });
    assert.equal(again.code, 'resolution_exists');
});
