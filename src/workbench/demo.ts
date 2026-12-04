import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { listenDesk } from './server.js';

const root = await mkdtemp(join(tmpdir(),'rail-preference-'));
const server = listenDesk(join(root,'desk.json'));
try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    let sequence = 0;
    const call = async (path: string,input?: unknown) => {
        const response = await fetch(base + path,{
            method:input === undefined ? 'GET' : 'POST',
            headers:{
                'x-desk-user':'demo',
                'x-desk-role':'agent',
                'content-type':'application/json',
                'idempotency-key':'demo-' + ++sequence,
            },
            body:input === undefined ? undefined : JSON.stringify(input),
        });
        const data = await response.json();
        assert.equal(response.status,200,JSON.stringify(data));
        return data.result;
    };
    const context = {
        travelers:[{id:'jia',aliases:['小贾']},{id:'wu',aliases:['吴老师']}],
        legs:[{id:'out',aliases:['去程']},{id:'back',aliases:['返程']}],
    };
    const text = '小贾去程希望靠窗。小贾去程希望靠过道。吴老师返程请不要静音车厢。';
    const inbox = await call('/intake/preview',{messages:[{id:'desk-demo',text,context}]});
    assert.equal(inbox.items[0].disposition.questions[0].code,'seat_side');
    assert.equal(inbox.items[0].disposition.questions.length,1);
    await call('/cases',{id:'desk-demo',text,context});
    const first = await call('/cases/desk-demo/triage');
    assert.equal(first.phase,'clarify');
    const clarified = '小贾去程希望靠窗。吴老师返程请不要静音车厢。';
    await call('/cases/desk-demo/revisions',{expected:1,text:clarified});
    const second = await call('/cases/desk-demo/triage');
    assert.equal(second.phase,'ready');
    const result = await call('/cases/desk-demo/handoffs',{id:'handoff-1',expected:2});
    assert.equal(result.nonBinding,true);
    assert.equal(result.lines.length,2);
    assert.deepEqual(result.lines.map((row: {polarity: string; topic: string}) => [row.topic,row.polarity]),
        [['quiet','avoid'],['window','favor']]);

    // 追加留言：旅客取消去程靠窗、明确返程维持原样，无需重发全文。
    // 新流程以消息线索办理，另开工单演示追加留言与意向追溯。
    await call('/cases',{id:'desk-thread',text:'小贾去程希望靠窗。吴老师返程请不要静音车厢。',context});
    await call('/cases/desk-thread/thread-handoffs',{id:'thread-1'});
    await call('/cases/desk-thread/messages',{id:'follow-up',text:'去程那条取消，返程还是原样。'});
    const thread = await call('/cases/desk-thread/thread');
    const cancelled = thread.intentions.find((row: { key: string }) => row.key === 'window/jia/out');
    const kept = thread.intentions.find((row: { key: string }) => row.key === 'quiet/wu/back');
    assert.equal(cancelled.status,'withdrawn');
    assert.ok(cancelled.events.some((event: { type: string }) => event.type === 'withdrawn'));
    assert.equal(kept.status,'active');
    assert.ok(kept.events.some((event: { type: string }) => event.type === 'maintained'));

    // 订座人员再次接办时按交接编号查阅哪些安排已撤销、哪些仍有效。
    const status = await call('/cases/desk-thread/thread-handoffs/thread-1/status');
    assert.deepEqual(status.lines.map((row: { key: string; state: string }) => [row.key,row.state]),
        [['quiet/wu/back','active'],['window/jia/out','withdrawn']]);
    const threadHandoff = await call('/cases/desk-thread/thread-handoffs',{id:'thread-2'});
    assert.equal(threadHandoff.lines.length,1);
    assert.equal(threadHandoff.lines[0].key,'quiet/wu/back');

    console.log(JSON.stringify({
        firstQuestion:first.questions[0].question,
        handoff:result,
        thread: {
            intentions: thread.intentions.map((row: { key: string; status: string; originMessageId: string }) =>
                ({ key:row.key, status:row.status, origin:row.originMessageId })),
            pending: thread.pending,
        },
        deliveryStatus: status.lines,
        nextHandoff: threadHandoff,
    },null,2));
} finally {
    server.closeAllConnections();
    if (server.listening) {
        await new Promise<void>((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await rm(root,{recursive:true,force:true});
}
