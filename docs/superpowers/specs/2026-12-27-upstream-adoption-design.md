# 上游 v0.30.0 增量吸收设计（逐项移植，不整仓合并）

- 日期：2026-12-27（v2，2026-12-27 经独立评审修订）
- 状态：已批准（2026-12-27 用户批准；九任务已实施，对抗审查问题修复中）
- 范围：批次 A（side 会话回填、非法 seq 守卫、discard fail-closed、outcome 排序）、
  批次 B（candidates 错误面统一、依赖声明诚实对齐）、可选批（死代码清理、文档同步）
- 关联：Timeline `tree-9e267df2aeb6dd91`；上游 `SiriLee/dsh-rewind`（remote `upstream`）；
  既有契约 `docs/contracts/store.md`、`docs/contracts/engine-v1.md`、
  安全模型 `docs/security-model.md`、发布对齐规则 `docs/release/release.md`

## 1. 背景与动机

Fork（`unclelu/dsh-rewind`，`main=ffa1544`）与上游 `SiriLee/dsh-rewind` 的共同
基点是 `cb35ae2`（chore: release v0.30.0-alpha.3）。此后 fork 独有 9 个提交、
上游独有 18 个提交（`upstream/main=1ddf0b7`，v0.30.0）。用户要求：先从结构
层面规划这批吸收，避免打地鼠式逐补丁跟随；设计稿审核通过前不写产品代码。

Fork 的 9 个提交构成大分叉（与上游 Rust 存储核不可调和）：

- 纯 TS v4 检查点存储替代 Rust 核（`ab07aa5`，见
  `2026-12-24-pure-ts-checkpoint-store-design.md`）；
- 存储硬化：拒绝 linked session dir、临时文件唯一化、自愈缺失 blob（`22dc63b`）；
- CI 改为仅手动发布（`0163be5`）；两次「采用 DSH」提交只抬了 devDeps
  （`f4c3760` → 0.4.0-alpha.2、`ffa1544` → 0.4.0-rc.1）与 marker 类型声明
  （`74201c7`），**未同步 `engines.dsh`/peers**——这是本设计 §4.6 的直接动因。

上游 18 个提交的实质内容（版本号与纯 Rust 补丁除外）：side 会话回退后正确回填
输入框（#130/#131/#135，`81bae2f`）；非法 seq 报 `target-missing`（`786be35`）；
丢弃不兼容存储删除失败时 fail-closed（`353ca52`）；还原结果 skipped/failed 按
路径排序（`322a470`）；candidates 路由复用 contract helpers（`33896dd`）；
DSH 0.4.0-rc.1 依赖对齐与未用 devDeps/x peer 清理（`9512573`+`151efec`）；
删除不可达的 GC 失败路径（`5ac1226`）；删除未用客户端代码与未接线 commit
signal（`f530ba3`）；三批文档修正（`d694993`/`d074d15`/`a234dff`）等。

前置评估（已向用户交付）按「值得吸收 / 可选 / 不吸收」分档；本设计把值得吸收与
可选部分重组为六个**结构主题**，每主题先立原则再落到 fork 的具体代码面，
上游补丁只作为意图参考，不作为移植单位。v2 修订吸收了独立评审（design-reviewer）
的全部阻塞与应修正项，逐项落实在 §4/§5/§9。

## 2. 方案比较

- **方案 A：整仓 merge 上游。** fork 的 TS 存储与上游 Rust 存储在
  `src/store/`、`src/engine.ts`、`src/index.ts`、`package.json` 全面分叉，
  merge 冲突面覆盖全部热点文件，且会把已删除的 Rust 核带回。**不选。**
- **方案 B：逐提交 cherry-pick。** 上游补丁多为 Rust 形态（`store.rs` 改动、
  删 `gc-failed` 的理由「Rust `gc()` 不返回 Result」），对 TS 存储多数贴不上，
  逐个 cherry-pick 退化为逐个重写，且顺序耦合（依赖对齐与版本号提交纠缠）。
  **不选。**
- **方案 C：按结构主题移植。** 以 fork 既有契约与模块边界为准绳（存储契约在
  `docs/contracts/store.md`、线协议在 `docs/contracts/engine-v1.md`、适配规则在
  `docs/release/release.md`），逐主题审计 fork 现状、定原则、再实施。**采纳。**

## 3. 目标 / 非目标 / 反目标

目标：

1. 吸收批次 A+B 的全部要点与可选批（死代码、文档同步），每项以 fork 契约
   或结构一致性立论，不以「上游这么改」立论。
2. 每主题一个独立提交（§5 切分），逐提交 `npm run check` 全绿。
3. 新增行为均有测试钉住，含此前无覆盖面的补强：discard 删除失败、
   candidates 错误面、engine-origin internal 的日志留存。
4. 依赖声明与本仓自称的适配线一致（`engines.dsh` / peers / devDeps / audit
   Targeted version 四者同线），且由 `package-layout` 守卫防再漂移。

非目标：版本号跟随上游（fork 版本独立，见 `docs/release/release.md`）；
Rust 脚本与原生构建链恢复；上游测试 helper 重构（`5596a0a`）。

反目标：不为吸收而引入 Rust 侧概念平替（如给 TS 存储保留 `StoreResult`
类型——fork 契约是 plain `Error`，见 store.md:82-86）；不新增第二个错误信封。

## 4. 设计

全仓 catch 面经审计分类（store 46 处、fs 17 处）后的总原则先行：**错误只在
「丢弃不兼容存储」一处从降级改为传播；其余 catch 全部保持原行为**——次生
清理吞错保原错、GC 转 warning、单文件探测降级到 `failed[]`/warning、ENOENT
是正常值。下述六主题即这一原则在线协议、存储、客户端、依赖四面的展开。

### 4.1 失败语义：discard fail-closed（store 侧唯一传播点）+ commit 时序前移

- 现状：`discardStorage`（`src/store/store.ts:680-690`）循环 `removePathForce`
  并空吞失败（注释自承 mirroring Rust `let _`）。危害已实证：坏 meta 删不掉时
  `ensureMeta` 永不重写、会话被旧 meta 永久钉死（测试 `checkpoint-store.test.ts:431-432`
  的 deadlock 注释正是此坑）；manifest 分支删一半则 blobs/staging 残留且当次
  load 早退不跑 GC。
- 改法：删除该 catch（连注释改写），首个失败即上抛。六个调用点（store.ts:596/
  606/612/623/628 的 `DISCARD_NAMES`、644 的 `MANIFEST_DISCARD_NAMES`）统一受益，
  无需逐点改动。错误形态保持 plain `Error`（fork 存储契约 store.md:82-86），
  不引入上游的 `StoreResult` 类型；如需更明确可在 `discardStorage` 外层以名称
  包装（不新增错误码），留 builder 裁量（§7）。
- 收敛语义限定为**瞬时失败**：`DISCARD_NAMES` 中 meta 在首，删一半后重入续删，
  manifest 分支保留 meta 原地重走，瞬时失败收敛成立。若首项持续不可删
  （权限/只读），则每次 load 重复失败、检查点持续不可用而对话继续
  （三入口均 warn 后继续，见下）——这是明示例外，与「删不掉即死锁」的既有
  现实（checkpoint-store.test.ts:431-432）一致，不承诺必收敛。
- 传播链（审计已追清，改后行为）：`loadLocked` 中断 → `loadSession`（store.ts:224-229）
  仅特判 `LinkedSessionDirError`、其余上抛，`loaded` 保持 false → 三组宿主捕获：
  engine 的 preview/commit 走 `internal` 回包；`agent/created`、
  `agent/pre-step`、`tools/execute` 三入口维持 warn 后继续（工具仍执行、
  下一步重试），语义不变。已 push 的 warning 随异常丢失是接受的代价（原始
  fs 错误进宿主日志，§4.2 保证日志管道）。
- **时序修正（评审 B1，本轮纳入）**：现状 `both` 分支先 append 对话 marker
  （engine.ts:372-379）后才在 `commitFiles` 内 ensure（engine.ts:428）；改传播后
  discard 的 fs 失败成为 marker 落盘后的新抛错源，形成「对话已回绕、文件未恢复、
  回包 internal、不回填」的半成功，与 security-model.md:61-63 的 fail-closed
  门、engine-v1 §3.3 的「先校验/解析、后写入」顺序相悖。故本轮同步把
  ensure 前移：`commit()` 在 mode 含 files 时，于 `planOf` 之后、
  `dropPendingSteering`/append marker 之前调用 `ensureStoreSession`，失败在
  任何写入前以 `internal` 终止；`commitFiles` 内的 ensure 保留（幂等防御）。
  files-only 分支无不可逆边界，但为统一形态同样前移（调用点在分支返回前）。
- 明确不动：太新存储分支（615-620）本就 fail-closed 且不丢弃。
  GC 的 `gc-failed` 三处 catch（275/676/1011 推 `gc-failed` warning）保留——
  理由是**契约稳定**而非可达性事实：`gc()` 本体（1204-1282）的 fs 操作已逐个
  转 `remove-failed` warning/`[]` 降级，三处 catch 现基本不可达，但
  `gc-failed` 是 store.md:76-80 与 contract.ts:107-120 十三码稳定清单的一员，
  删除须另立决定并同步契约文档（§8）；上游「Rust gc 不返回 Result」的删除
  理由在 fork 只是恰好同构，不构成跟随依据。
- 测试：新增删除失败模拟（`vi.mock` `node:fs/promises` 的 `rm` 按路径定向
  拒绝；store 无 fs 注入缝，只读目录方案在 Windows 不可靠，不用）。断言：
  loadSession reject、`loaded=false`、二次 load 从残留状态收敛成功。补调用点
  #1（meta-missing）与 #3（parseMeta=null）两个此前无用例的分支。并加时序用例：
  discard 失败时 both 模式断言**无 marker、无回填**、回包 `internal`（钉「失败
  在任何写入前终止」的新语义，而非旧半成功现状）。

### 4.2 契约错误面：线协议只有一个信封、internal 不外泄原文且原错进日志

- 现状（审计实证）：v1 预览/提交体系自洽（`CONTRACT_STATUS` 七码状态表
  index.ts:358-366、`readContractPayload` 三个 bad-request 分支、`guard` 对
  意外异常脱敏为固定文案 `'internal error'` 并记日志，index.ts:527-536），
  但有两处不一致：
  1. candidates 路由（index.ts:321-355）自成独立体系：本地 `failure()` 全部
     回 HTTP 200 包 `{ok:false,error:{code:'rewind/*',…,details:{}}}`，
     content-type 不符回 **415 纯文本**，catch 把异常消息原文直传（352 行）。
  2. engine `failure()`（engine.ts:454-459）把原始异常 message 原样回客户端，
     且**自身不写任何日志**（454-459 无 log 调用）——当前唯一记原错的是路由层
     对 `result.message` 的 logError（index.ts:476/506）；若只改固定文案，
     原始错误将彻底丢失，违反 engine-v1 §4「internal 的 details 在宿主日志」。
- 改法（结构原则：宿主线协议只有一套错误信封、一个状态表、一种脱敏，且脱敏
  与留痕成对）：
  1. candidates 复用 `readContractPayload` + `contractFailure`，错误码与 HTTP
     状态对齐 v1 子集：`rewind/bad-request`→`bad-request`(400)、
     `rewind/agents-unavailable`→`internal`(500)、
     `rewind/session-not-found`→`session-not-found`(404)、catch→`internal`。
     定位明示：candidates 是**内部路由**（host-api.ts:214-218 明示 NOT part of
     v1 contract），成功载荷仍 candidates 专用，不宣称与 v1 完全同构。
     内部 picker 只看 `ok`（host-api.ts:228 先判 `!response.ok`），码面与状态码
     变化无行为影响；唯一可观察变化是 230-233 的 rejected 日志不再出现，
     在提交信息中明示。
  2. engine `failure()` 记录原始错误后再回固定文案：`internal` 分支以
     `this.log` 写原错、回 `'internal error'`（与 `guard` 文案一致，原始消息
     只进宿主日志）；candidates handler 注册时传入 logger，catch 与
     agents-unavailable 两处脱敏前先记原错。
- 测试：candidates 补 selector 面用例（415→400 JSON、坏 JSON、空 sessionId、
  registry 缺失、未 attach、catch 脱敏，并断言 400/404/500 状态码），现状仅
  一条成功路径（engine-contract.test.ts:1020-1033）；新增 **engine-origin**
  internal 用例（store.preview/readLog 抛错注入）同时断言响应固定文案与日志
  含原错——现 internal 用例（1058-1066）走的是 registry fault → `guard` 已脱敏
  路径，钉不住本改动，仅补其 message 断言作守卫补强。

### 4.3 输入守卫：越界 seq 在引擎边界报 target-missing（谓词定版）

- 现状：路由层 `targetSeqOf`（index.ts:453-454）以 `Number.isSafeInteger` 拒非整数
  seq/headSeq（报 `bad-request`），负整数与超大安全整数放行到引擎；
  `targetEventOf`（engine.ts:394-400）直接以请求 seq 调
  `readEvents(SessionLogOffset(seq), …)`，无范围守卫。
- 定版谓词：**`!Number.isSafeInteger(seq) || seq < 0` → `target-missing`**
  （引擎侧；非整数分支在路由层已被 `bad-request` 拦截，引擎条件实际可达的是
  负整数与读空。`>MAX_SAFE_INTEGER` 已被路由 isSafeInteger 拒收；
  `seq = MAX_SAFE_INTEGER` 时 `seq+1` 的落点留给 SessionLogOffset/空读，
  须测得 `target-missing` 而非 `internal`。）分层与契约相容：engine-v1 §4
  非整数 seq/headSeq 为 bad-request、`§7.1` 不可回退目标为 target-missing；
  守卫位于 resolve-target 阶段、在 reserve/head 比较之前，无副作用。
  headSeq 不加同类守卫：越界整数与当前头必然不等，`head-changed` 自然处理。
- 测试：seq=-1 断言 `target-missing`（路由整数放行→引擎）；seq=MAX_SAFE_INTEGER
  断言 `target-missing`；seq=1.5 仍 400（已有用例 engine-contract.test.ts:977）。

### 4.4 确定性输出：restoreAfter 结果按既有契约排序

- 契约先行：`docs/contracts/store.md:74-75` 已规定 path lists 按 UTF-8 字节序
  排序。本项不是新增语义，是实现向契约看齐：plan 层三列已 `compareUtf8` 排序
  （planLocked store.ts:1151-1153，用 fs.ts:36 `compareUtf8`），但
  `restoreAfter`（370-406）的 `skipped`/`failed` 在 381-382 复制有序 plan 后
  于执行期追加（386/390/402）且未重排；`restored`/`deleted` 随已序 actions
  push 已有序。
- 改法：`restoreAfter` 返回前对 `skipped`/`failed` 按路径以 `compareUtf8`
  排序，两行。`restored`/`deleted` 已有序，不动。
- 测试：构造执行期追加乱序路径集，断言三列输出有序（与既有 plan 排序测试不重复）。

### 4.5 会话作用域：回填跟随当前 composer，不跟主视图

- 现状：回填被 `isMainViewSession` 门控（定义 client/index.ts:231-232，门控在
  rewind-flow.ts:179，代价是 side 会话回退后输入框不回填——上游 #130/#131 的
  用户可见缺陷，fork 同样存在，测试 client-refill.test.ts:159-165 仍断言旧行为）。
- 结构原则：回填是对**当前视图 composer** 的操作（`composerSurface` 按
  `data-conversation-session` 作用域解析、写回按 sessionId 双通道，
  rewind-flow.ts:211-216），与「是否主视图会话」无关；门控没有保护任何
  不变量。删除后用户在 commit 期间切走会话，仍只向原（目标）会话草稿回填，
  作用域隔离使其安全——实施时不要额外加「切走」守卫。
- 清理清单（须列全，否则 `noUnusedParameters` 使构建变红，tsconfig.base.json:10-11）：
  删 rewind-flow.ts:179 门控；删 `runRewindAndFill` 的 `isMainViewSession` 参数
  （145）、其 JSDoc `@param`（136）；删两调用点参数（client/index.ts:489/542）；
  删 `isMainViewSession` 定义（231-232）及其注释块（220 起）；改 tests 的
  helper（client-refill.test.ts:94）与 159-165 用例断言。
  **不碰** client/index.ts:437 的另一处 mainView 读取（与回填无关，审计已确认）。
- 测试：改断言——side 会话回退后 composer 仍回填。

### 4.6 依赖声明：四处同线，由守卫防再漂移

- 现状证据链：两次「采用 rc.1」提交只抬 devDeps，`engines.dsh` 仍
  `>=0.4.0-alpha.1 <0.5.0-0`（package.json:25）、15 个 `dsh-*` peer（含 sandbox:89）
  同为 alpha 地板、cordis peer `^4.2.2-alpha.3`（78）、schemastery peer
  `^3.20.2-alpha.3`（94）、`@deepseek-ai/dsh-client-store` devDep 仍 `0.4.0-alpha.3`
  （158，且不在 peers）。而 `docs/compat/audit.md:17` 的 Targeted version 已是
  `@deepseek-ai/*@0.4.0-rc.1`——按 `docs/release/release.md:72-86`，
  `engines.dsh` 是唯一准入判据、peers 镜像同范围、声明非验证记录靠 devDeps+
  `npm run check` 移动。现状即「验证记录已移动、准入声明未跟」的声明漂移，
  旧 DSH 宿主（< rc.1）会按旧 peer 放行一个未经其版本验证的插件。
- 改法（听从 release.md 规则而非上游版本号）：
  1. `engines.dsh` 与 `dsh-*` peer 抬至 `>=0.4.0-rc.1 <0.5.0-0`；最终声明集为
     **14 个 `dsh-*` peer + cordis + schemastery 共 16 条**（删 sandbox 后计数）。
     cordis peer `^4.3.0`、schemastery peer `^3.21.0`——依据是 release.md「peers
     镜像同一适配线」：其 floor 与已验证的 dev 精确版（4.3.0/3.21.0）同线，
     属声明卫生；本设计不宣称消费了二者的具体新 API（评审 M7：无具体 API
     证据时不作此宣称，抬升 optional peer 的兼容摩擦与其它 peer 同类，
     由 §7 代价明示承接）。
  2. `@deepseek-ai/dsh-sandbox` 的 peer 与 peerMeta、devDep **一并删除**
     （零引用经全仓 grep 确认：仅 package.json/lock 命中，src/scripts/tests 与
     cordis.patch.yml、verify-host.mjs 组合均不导入；评审 M8：v1 稿「留 devDep
     保构建可达性」无消费面证据，撤回）。今后有真实消费方时连证据一并加回。
  3. 删其余零引用 devDeps：`dsh-client-store`、`dsh-client-ui-input-trigger`、
     `dsh-command-compact`、`dsh-compaction-basic`、`dsh-plan-mode`、
     `dsh-user-questions`；连同 sandbox 共 7 包删后同步 lockfile。
  4. `package-layout` 守卫扩展（本主题的防复发核心，逐条闭环评审 M6）：
     - tuple 比较纳入 prerelease 语义（现正则 `/\d+\.\d+\.\d+/` 在 152 行忽略
       prerelease，正是漂移未被拦的原因）：engines、`dsh-*` peer、`dsh-*` devDep
       三处必须同线；
     - **peer 下限显式断言**：cordis `^4.3.0`、schemastery `^3.21.0` 的 floor
       字符串与 `dsh-*` tuple floor 逐条钉住（现 171-182 逻辑只约束 devDep，
       peer floor 回落无人拦）；
     - `dsh-*` 与 cordis/schemastery 的 devDep 必须为精确版（现仅对后两者
       在 175 行有此断言）；
     - peer 声明集以显式清单断言（16 条，增删须改测试）。清单仅冻结**声明集**，
       不作 import 全集（反例：`dsh-agent` 在 engine.ts:15 被 import 却不在
       peers，此为有意，不由守卫覆盖）。
- 代价明示：抬升后 < rc.1 的宿主拒绝加载本插件——这是 release.md「main 只
  适配当前 DSH 线」的预期行为，非回归；发版说明须提及。

### 4.7 死代码清理（单独提交，六项均有零引用证据）

上游 `f530ba3` 的 fork 对应物审计结论：六项全部成立（定义在、生产路径不可达
或零读取）。放修复批之后单独一提交，逐项可独立回退：

1. `src/client/host-api.ts` 的 `ContractErrorCode` 类型导出（18-25）：客户端
   零消费者，失败码运行期是 `string` 透传；host 同名本地类型独立存活不动。
2. `src/client/index.ts` 的 `ClientContext.commandUi` 字段（119）：从未被读，
   真实路径是 `ctx.get('commandUi')`（395）；删字段保留 inject（77）。
3. `src/engine.ts` 的 `CommitInput.signal`（323）与连带 aborted 分支（358/363）
   及 `waitForAgentIdle` 的 signal 参数：删除。理由按评审 M9 重写——接线其实
   只需在 index.ts:504 多传一个参数（489 的 request 现成可用），不接是明确
   取舍而非成本问题：等待本就有 5s 上限、cancel 已发起不可逆、连接断开后
   回包无接收方、且 `Request.signal` 在 agent registry 一侧的语义未经核实。
   测试同步：waitForAgentIdle 的 abort 直测（engine-contract.test.ts:955-960）
   随参数删除**改写/删除**（v1 稿「保留」系误判，评审已指正）；超时用例
   （945 起）保留。
4. `src/rewind.ts` 的 `'no-user-messages'` 错误码（24）：无抛出、无匹配，纯死成员。
5. popover 的 `retract` 对象（53）与 `DurablePopoverOptions.anchor`（184）：
   前者的**子字段**在 popover 内零读，它仅作 pending 变体判别位存在
   （存在性判定在 popover.ts:425 与 openRetractPopover 375-376）；消费在
   pending-mount.tsx:180-181 的闭包（直接调 `retractPending`）。删字段须列全
   构造点（durableOpts 组装 438-441）与闭包改法，判别改布尔或保留空对象由
   测试钉住。后者赋值后零读（renderImpactStep 196-197 只解构
   session/target/t）；注意 `PopoverOptions.anchor`（36）是另一个仍存活的字段，
   勿误删。
6. `scripts/session-decode.mjs` 的 `decodeBuffer`/`decodeFile` 导出（77/85）：
   库 API 零消费者，真实使用面是 CLI 入口；`decodeBuffer` 改私有、
   `decodeFile` 保留内部使用。

### 4.8 文档同步（与 §4.7 同批或单独 docs 提交）

- `scripts/build.mjs:16,84-85` 注释仍写 React 18，须改。**落笔前先核实**
  所适配 DSH 的 web profile `PLATFORM_MODULES` 中 React 的实际版本并注明
  来源（仓内 devDeps React 19 与 CHANGELOG 记载的是本仓构建工具链版本，
  外部解析版本须向 DSH 侧核实——评审 M10；若核不到确切版本，注释只写
  「external React 由 harness web profile 解析」不钉数字，不得直抄上游注释）。
- `tracking-boundary.zh.md` 按上游 `a234dff` 同步英文版新增限制（以英文版为
  准逐项对，不整文件覆盖——fork 中文版可能有本地措辞）。
- 其余上游文档提交（`d694993`/`d074d15`/`5596a0a`）跳过：多为 Rust 时代注释
  与测试 helper 重构，与 fork 结构无关。

## 5. 提交切分

一逻辑变更一提交，逐提交 `npm run check`（AGENTS.md 规则）。顺序：

1. `fix(store): discard 存储失败时 fail-closed`（§4.1 前半 + mock 测试）
2. `fix(engine): store ensure 前移到 marker 写入之前`（§4.1 后半，依赖 1 的新失败源；钉 both 无半成功）
3. `fix(store): restoreAfter skipped/failed 按路径排序`（§4.4）
4. `fix(engine): 非法 seq 报 target-missing`（§4.3）
5. `fix(host): 统一 candidates 错误面并脱敏 internal（含日志留痕）`（§4.2）
6. `fix(client): side 会话回退后同样回填输入框`（§4.5）
7. `chore(deps): 声明与 rc.1 适配线对齐并加守卫`（§4.6，含 lockfile）
8. `refactor: 删除未用代码与死导出`（§4.7）
9. `docs: 同步 React 注释与 tracking-boundary 中文限制`（§4.8）

1 与 3–6 互不依赖（2 依赖 1，8 依赖 5 同改 index/engine 面）；7 在 devDeps 已
指向 rc.1 的现状上做（无需装新版，仅删包并同步 lock）。顺序为建议序，
无强制（除标注的依赖）。

## 6. 验证计划

- 每提交后 `npm run check` 全绿（类型/测试/构建/包布局）。
- 新增/改写测试：discard 删除失败抛错与瞬时收敛、#1/#3 分支补例、both 无半成功
  时序、outcome 排序、seq 负数/上限值两例、candidates 错误面 selector 全集、
  engine-origin internal 文案+日志双断言、side 会话回填翻转断言、
  package-layout 新守卫（先以现状跑红、再改声明跑绿，留作漂移回归证据）。
- 收尾以 `scripts/verify-host.mjs` 宿主链路冒烟（`npm run check` 含则免）。

## 7. 风险与 builder 裁量

- `vi.mock('node:fs/promises')` 波及全体测试模块：mock 须按路径放行、仅定向
  拒绝目标 `rm`，或把 discard 用到的删除原语抽为可注入缝——builder 二选一，
  以测试隔离性优先；不得为此改 store 对外签名。
- discard 持续失败语义见 §4.1（不承诺收敛）；传播时 warning 丢失由 §4.2 的
  日志管道承接原始错误。
- candidates 改发真实 HTTP 状态码且不再有 rejected 日志：内部路由的预期
  变化，提交信息与发版说明明示（§4.2）。
- peer 抬升的兼容代价见 §4.6 代价明示。
- Builder 裁量（不改变对外语义）：mock 策略二选一、守卫断言的正则写法、
  discard 错误是否以名称包装（§4.1，plain `Error` 亦可在 `.path` 中定位）、
  popover 判别位删字段后的类型形状（可用可选字段保留判别或改布尔，由测试钉住）。

## 8. 明确不做

- 整仓合并上游；恢复 Rust 存储/脚本；fork 版本号跟随上游 v0.30.0。
- 删 `gc-failed`（上游 `5ac1226`）：保留三处防御性 catch 与稳定码（§4.1）；
  如需删除须另立决定并同步 store.md/contract.ts 码清单。
- 版本文件 chmod 之类 Rust 形态修复（上游 `75c9f34`）：fork 的 `copyWithHash`
  以 `wx` 新建、mode 只记录不应用到 blob，已等价；还原目标已有
  `chmod|0o200`（store.ts:1178-1180）。
- `sessionDirIsLink`（store.ts:519-525）吞所有错误→false 的收紧（评审 S4：
  克制可接受，与 discard 新传播叠加时 lstat 权限失败仍走既有 false 分支，
  非本轮回归）；`readStoreVersion` 吞错收紧（牵动全部 store 操作错误面）；
  GC 静默段（store.ts:1266）补 warning（可随手小修，但不与 §4.1 混提）。

## 9. 设计者决定（待用户否决）

1. **discard 错误保持 plain `Error` 原样上抛**，不加包装类型、不折叠为
   `UnknownStoreVersionError`（那是「太新」专用通道，store.md:82-86）。
   （评审支持；以名称包装与否留 builder 裁量，见 §7。）
2. **internal 脱敏与日志留痕成对落地**：固定文案 `'internal error'` 只在
   原始错误已写日志的前提下回包（engine.failure 内 log、candidates 注册传
   logger），否则不脱敏。（评审附条件支持，已按条件修订 §4.2。）
3. **candidates 改发真实 HTTP 状态码**（不保留 200 包错误信封）：定位为内部
   路由收敛，不宣称与 v1「完全同构」；picker 只看 `ok`，rejected 日志消失
   为明示的可观察性变化。（评审支持，措辞已降格。）
4. **sandbox peer+devDep 一并删除**：零引用无消费面证据（v1 稿「留 devDep」
   撤回）；今后有消费方连证据加回。（评审：后半须举证，否则一并删。）
5. **signal 采取删除而非接线**：接线仅需一参数，不接是取舍——等待有 5s
   上限、cancel 不可逆、断连无回包对象、registry 侧 signal 语义未核；
   同步删除 abort 直测（engine-contract.test.ts:955-960）。（评审有条件
   支持，理由与测试计划已按 M9 重写。）
6. **outcome 排序只补 `skipped`/`failed` 两列**，不动已有序的 `restored`/
   `deleted`（承 store.md:74-75 既有契约，非新增语义）。
7. **ensure 前移纳入本轮**（评审 B1）：mode 含 files 时，ensure 在 planOf
   之后、任何写入（dropPendingSteering/append marker）之前执行；commitFiles
   内 ensure 保留幂等。不接受「钉半成功现状 + 独立后续」。
