# 席位偏好语义工作台

客服收到自由书写的中文席位留言时，可以先核对旅客、行程和表达的态度，再把带有原文依据的偏好转给订座人员。工作台保存工单与处理记录，所有交接都只是偏好说明。实际席位由订座人员按剩余席位决定。

## 本地使用

使用 Node.js 20 或更新版本。依赖已预装后，可以直接构建、测试和体验完整流程。

```sh
npm run build
npm test
npm run demo
npm start
```

服务默认监听 `127.0.0.1:3000`。可通过 `PORT` 和 `DESK_FILE` 选择本地端口与持久化文件。每份文件由一个服务进程使用。服务面向可信的本地操作员，角色由调用方传入。普通业务请求需包含 `X-Desk-User` 员工编号和 `X-Desk-Role`（`agent`、`editor`、`auditor`）。对写入操作使用 `Idempotency-Key`，原样重试会得到当时的回执。换内容提交应使用新的编号。

例如在工单登记前先预览留言：

```sh
curl -sS http://127.0.0.1:3000/analyze \
  -H 'Content-Type: application/json' -H 'X-Desk-User: desk-01' -H 'X-Desk-Role: agent' \
  -d '{"text":"小林去程请不要静音车厢","context":{"travelers":[{"id":"lin","aliases":["小林"]}],"legs":[{"id":"out","aliases":["去程"]}]}}'
```

分析结果包括候选、按旅客和行程划分的判读、需要复核的原因与相关原文。用于定位的 `start` 和 `end` 是对原文字符串的 UTF-16 半开区间。一个没有单独登记旅客或行程的对象字段用 `*` 表示。登记了多个对象而未点名时，默认覆盖该维度的全部登记项。分号、句号、感叹号、问号或换行会结束前面建立的范围。引号内的转述保留候选出处供浏览，引述本身不形成可交接判读。

## 常用入口

| 操作 | 用法 |
| --- | --- |
| 留言预览 | `POST /analyze` 接收 `text`、可选 `context` 与词表 `version` |
| 整批预览 | `POST /intake/preview` 接收带 `id` 的 `messages` 与可选 `version`，汇总可处理、待澄清、原文待编辑和无明确意向 |
| 登记来件 | `POST /cases` 接收 `id`、`text` 与可选 `context`，保存首版及当时采用的词表 |
| 修改来件 | `POST /cases/:id/revisions` 接收当前版本号 `expected`、完整 `text` 和可选的更新范围 |
| 复核来件 | `GET /cases/:id/triage` 查看补问，`GET /cases/:id/reviews` 列出待办与已完成处理，`POST` 写入 `expected`、`key`、`action`、`reason`，确认时同时给出 `candidate`、`polarity`、`evidence` |
| 生成交接 | `POST /cases/:id/handoffs` 接收交接 `id` 和工单版本 `expected`。已有交接可通过 `GET /cases/:id/handoffs/:handoffId` 按原版本查阅 |
| 追加留言 | `POST /cases/:id/messages` 接收留言 `id`、`text` 与可选 `context`，在对话末尾登记一条新留言，不重写既有全文 |
| 补录旧留言 | `POST /cases/:id/messages/backfill` 接收留言 `id`、`text`，并用 `position` 序号或 `after`/`before` 留言编号写明它在对话中的位置 |
| 撤回留言 | `POST /cases/:id/messages/:messageId/withdraw` 写明撤回原因；撤回一条“更正”不会恢复被它撤销的旧要求，而是保留墓碑并发起澄清 |
| 留言复核 | `POST /cases/:id/message-reviews` 对单条留言内的歧义判读做 `confirm`/`dismiss`，字段与工单复核一致 |
| 核对指代 | `POST /cases/:id/references/:referenceId/resolutions` 对指向不明的维持、暂停或撤回给出 `bind`、`dismiss`、`reactivate` 或 `keep_withdrawn` 结论 |
| 意向线索 | `GET /cases/:id/thread` 查看按对话位置排序的留言、当前意向及其来源原话、历次维持/暂停/撤销事件、待确认指代与复核分歧 |
| 线索交接 | `POST /cases/:id/thread-handoffs` 基于当前意向生成交接；`GET /cases/:id/thread-handoffs/:handoffId/status` 查阅每条已交接安排当前是生效、暂停、已撤销、被替代还是已无对应意向 |
| 工单生命周期 | `POST /cases/:id/close` 与 `POST /cases/:id/reopen` 关闭或重开工单；关闭后除重开外的写入一律拒绝，重开后可继续补录、撤回与交接 |
| 词表管理 | `GET /policies` 查看版本，维护人员用 `POST /policies` 登记完整词表，再用 `POST /policies/:version/activate` 和 `expected` 指定旧版本后启用 |
| 回归检查 | `POST /compare` 对比同条留言使用两个词表的判读和出处；工单用 `GET /cases/:id/policy-impact?version=...` |
| 语料校验 | `POST /quality/annotations` 接收 `documents`，每条含 `id`、`text`、`context` 和按标注人分开的 `ballots`。结论和原文依据均一致的记录可以转成带人工标签的语料 |
| 词表验收 | `POST /quality/score` 接收 `samples`，从人工标注计算覆盖、误判和出处命中。 `POST /quality/qualification` 接收 `from`、`to` 和 `cohorts`，可按强偏好反转、漏判、原文依据丢失和新增人工复核设定退化上限 |
| 用语覆盖 | `POST /quality/coverage` 接收 `messages`，查看未命中短句及未匹配到席位意向的修饰词 |
| 操作记录 | `GET /audit` 可按 `after`、`limit` 和 `subject` 查版本及业务操作 |

复核中的 `key` 对应分析输出，例如 `quiet/lin/out`。确认时引用的原文必须覆盖所选候选的席位表述。没有可确认的项可标记为 `dismiss` 并说明原因。工单发生修订后按新版本重新判读，历史复核和交接仍可查。现有用例与演示采用合成留言。

## 追加留言与办理更正

旅客补充“去程那条取消，返程还是原样”时，客服不必重发整段全文，只需登记一条追加留言。工作台把每条留言放在对话序列里，并维护一份可追溯的意向线索：

- 每条当前意向都记录它来自哪条原话（`originMessageId` 与原文区间），以及之后哪条留言维持、暂停或撤销了它，事件按对话顺序排列。
- “照刚才说的”“照旧”“还是原样”按**维持**处理；“这条先撤掉”“那条取消”按**撤销**处理；“先不安排”“这条先暂停”按**暂停**处理。这类留言也可以直接写出新要求（如“改成不要靠窗”）。
- 一句话没有可指向的意向时生成 `no_target` 待确认项；可同时指向多项且结论不同（如一项生效、一项暂停）时生成 `ambiguous_targets`，并保留可供客服核对的原话与候选范围。待确认项在核对前不产生任何新安排，也不会被当作旅客明确保留原要求。
- 同一条留言把其中一项讲清楚时，那一项立即进展，只有剩余的模糊部分挂起。
- 撤回一次“更正”必须写明撤回哪条已登记留言。若之后的澄清依赖那条更正，系统不会把撤回解释成确认原输入，也不会清空从未受影响的人工意见，更不会恢复同一主题更早已撤销的要求；而是把旧意向保留为撤销墓碑并发起 `origin_withdrawn` 澄清，由客服选择 `reactivate`（人工确认恢复）或 `keep_withdrawn`（确认保持撤销）。
- 晚到的旧留言通过补录接口登记，必须用序号或前后留言编号写明它在对话中的位置；系统按位置重放语义。客服在旧理解上做出的复核若与当前所指对象不一致，会在线索视图的 `reviewDivergences` 中标记。
- 先前送出的交接始终可按当时的留言快照与原文查阅。订座人员再次接办时，通过线索交接状态接口看清哪些已交接安排已撤销、哪些有明确替代、哪些仍在等待旅客答复。
- 暂未明确的更正不能进入交接；待确认指代、未完成的留言复核或未定位的引述/更改/备选条件都会阻止生成新交接。工单关闭后拒绝写入，重开后仍可继续办理补录与撤回。

既有“全文修订 + 版本化交接”的工单与只收到一条留言的工单保持原接口可用；消息线索在首次访问或首次追加留言时，从首版来件自动建立。

## 结构

`src/language` 管理规范化坐标、词表、分句与引述。`src/semantics` 处理修饰范围、旅客与行程、选项冲突、补问、消息线索/意向追溯以及语料质量。`src/workbench` 提供本地接口、工单修订、追加留言与撤回、线索交接和操作记录，文件内的业务变更与请求回执一同原子写入。
