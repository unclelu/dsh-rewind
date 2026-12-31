# 审计发现结构化修复方案（2027-01-01）

> 输入：[项目全面审计报告](project-audit-2027-01-01.md)（基线 `e85a91d`，含附录 C 独立复核修订）。
> 性质：本文是**设计方案**，不是执行记录。每项发现只在这里出现一次，归入其根因所属的结构主题；后续实现以本方案为纲分阶段落地，逐项「报告编号 → 主题」的追溯见第 4 节。
> 约束来源：`docs/boundaries.md`（设计边界）、`docs/architecture.md`（模块分层）、`docs/security-model.md`（威胁模型）、`docs/contracts/store.md` 与 `docs/contracts/engine-v1.md`（对外契约）。本方案不改变这些文档声明的产品边界；若实现中发现必须改变契约，须先改契约文档再改代码。

## 1. 设计原则

逐项修补审计发现的失效模式是：同一个根因会在下一个入口复发。本方案只做五件事，每件事在代码中对应一个「收口点」或「不变量」，发现项只是收口点建成后的自然落点：

1. **不变量先于修补。** 每主题先写清系统应恒成立的谓词（如「被删除的目录必然归属本 store」），实现即谓词的强制点，测试即谓词的反例集。
2. **单一收口点。** 删除、路径解析、提交结局、错误映射、DOM 写入各只有一个实现入口；视角上「禁止清单」（哪些地方不许再裸调 `rm`、裸拼路径、裸写 DOM）与收口点同时落地，并用测试或检查脚本把禁止清单变成门禁，而不是靠注释提醒后来者。
3. **结局状态机优先于调用顺序。** 凡涉及跨子系统副作用的流程，先定义持久结局（已提交 / 部分成功 / 未提交）与所有入口可查询的对账方式，再谈步骤顺序。顺序是状态机的实现细节，不是语义本身。
4. **单一事实源。** 同一个派生概念（谁被撤回、什么是归属、错误码有哪些）只许一处定义；其他端消费定义或其序列化产物，禁止在另一端用近似算法重新派生。
5. **门禁防再漂移。** 文档与 workflow、清单与目录、peer 声明与 import 面这类「两处副本」关系，全部收敛为「一处生成 + 一处断言」或显式 allowlist + 检查脚本；一次性对齐改完后形态不变，下次漂移仍会发生。

与 AGENTS.md「避免过度抽象」的关系：本方案新增的共享点均已有两个以上真实调用方（删除路径被 prune/GC/遗忘流程共用、路径解析被 capture/restore/探测共用、DOM 写入被 popover/pending/rewind-flow 共用），满足「第二个使用者」证据门槛，不是预设抽象。反之，主题内明确标注「不做」之处不得顺手扩张。
与 AGENTS.md「避免过度抽象」的关系：本方案新增的共享点均已有两个以上真实调用方（删除路径被 prune/GC 共用，`forgetMissingSessions` 只清内存状态、不删路径，不在此列，见 T6；路径解析被 capture/restore/探测共用、DOM 写入被 popover/pending/rewind-flow 共用），满足「第二个使用者」证据门槛，不是预设抽象。反之，主题内明确标注「不做」之处不得顺手扩张。

## 2. 主题总览

| 主题 | 一句话 | 覆盖发现 | 最高级别 |
| --- | --- | --- | --- |
| T1 所有权与路径钉住 | 删除与写入只作用于经同一谓词验证归属、且路径未逃逸钉住根的条目 | HS-H1、HS-M1、HS-M3、HS-L2、HS-L4 | 高 |
| T2 内容完整性与持久性 | 读出的字节必验、写出的字节必承诺；断电保证分级明示 | HS-M2、HS-M4、HS-L3、HS-L5 | 中 |
| T3 故障隔离与降级加载 | 坏条目隔离检疫，好条目继续可用；整库拒绝仅限无法判定归属时 | HS-M7、HS-M6、HS-L6 | 中 |
| T4 事务化提交与结果语义 | 一次回退只有一个提交点，结局三态可查询、可对账、重试幂等 | EC-H1、EC-M1、EC-M2、EC-M3、EC-M4 | 高 |
| T5 只读查询与写入能力分离 | preview/candidates 零写副作用，段级独立成败 | EC-M5、EC-L1 | 中 |
| T6 清理调度状态机 | 门闩语义、调度锁、可中断 prune 统一定义 | HS-M8、HS-M5、HS-L1 | 中 |
| T7 surface 单一事实源 | 撤回集定义只在 `rewind.ts`，client 消费成员集而非重算区间 | EC-M6、EC-L4 | 低（待定性） |
| T8 发布与 CI 真实性 | 发布剧本一处为准，死矩阵退役，历史文档显式归档 | ST-M1、ST-M2、ST-M3 | 中 |
| T9 依赖与交付面门禁 | 声明与 import 面、files 白名单由检查脚本对账 | ST-L2、ST-L3、ST-L4、ST-L5 | 低 |
| T10 错误码与本地化契约 | 错误码枚举单点定义，完备性与边界校验由测试断言 | EC-L2、EC-L3 | 低 |
| T11 可观测性与测试基线 | 行为缺口按主题补测，启动/挂载/DOM 写入统一状态机与守卫 | ST-L6、ST-L7、HS-L7、EC-L5、EC-L6、EC-L7、EC-L8、EC-L9、EC-L10、EC-L11、EC-L12、EC-L13 | 低 |

## 3. 主题设计

### T1 所有权与路径钉住

**不变量**：(a) 任何被删除的路径，其归属已按单一谓词验证（目录含本 store 的所有权标记、格式版本受支持、条目身份与路径一致）；(b) 任何写入路径解析后仍位于钉住根的 realpath 之内，解析失败即拒绝该操作（条目级失败，见 T3），不降级为裸路径直写。

**现状根因**：删除逻辑（`pruneStale`、`forgetMissingSessions`、GC 扫描）各自遍历、各自判断，唯独删除路径没有归属门禁（HS-H1）；链接检查只覆盖会话目录本身，根与 `blobs/`、`staging` 子目录靠路径拼接裸奔（HS-M1）；探测路径（HS-L4）又是一条绕过检查的旁路。旁路越多，逐个修补越修越漏。

**设计**：

1. **根所有权标记**：store 根目录写入所有权文件（格式与版本随 `docs/format.md` 登记，与 per-session `meta.json` 同级），`pruneStale` 删除任何会话目录前先验根标记存在且版本兼容；根标记缺失/版本不识时整轮 prune 只报告不删除。
1. **根所有权标记**：store 根目录写入所有权文件（格式与版本随 `docs/format.md` 登记，与 per-session `meta.json` 同级），`pruneStale` 删除任何会话目录前先验根标记存在且版本兼容。存量语义与 backfill（复核补）：根标记写入时机定为首次成功 load（meta 受支持）时补写，构造期无 IO（store.ts:172-175），不得在 constructor 写；存量 store 无根标记时视为 `legacy-owned`，prune 谓词降级为逐会话 `meta.json` 判定（仍不得删归属不明条目）；根标记存在但版本不识、或根内出现与标记代际冲突的异源证据时，才整轮只报告不删除（与 T3 的 `refused` 触发面统一，见 T3 第 1 点）。
2. **归属谓词唯一实现** `isOwnedSessionDir(name)`：读 `meta.json`，断言 `store` 版本受支持、`sessionId` 与目录名一致。prune、GC、`forgetMissingSessions`、任何未来删除入口必须经此谓词；未知目录一律 skip 并计入诊断计数 `skippedForeign`（不删除、只报告），与读取路径已有的 fail-closed 姿态对称。
3. **删除双通道，各自收口（复核修订）**：删除面实测两条物理通道并存——目录删除 `removePathForce`（调用 3 处：store.ts:465/685/1242）与文件删除 `removeFileForce`（调用 14 处：store 层 11 处，含工作区目标删除 store.ts:391；fs 层内部临时文件清理 3 处）。store 内条目走 `guardedRemove(realpath)`：删除前复核 `realpath` 仍等于谓词验证时的登记值，复核不过即放弃该条目并计数。工作区目标删除走既有谓词通道：`parentStillMatches` / `isUnsafeTarget`（store.ts:381-388）通过后才执行。两通道的物理原语只许存在于通道实现内部，通道外新增裸删除调用即门禁失败；原稿「删除单一通道、只收口 `removePathForce`」撤销。
4. **路径解析收口** `resolvePinned(base, segments)`（落在 `src/store/fs.ts`）：对根、`blobs/<xx>`、`staging`、会话目录做一次性 realpath 登记，每次开操作前复核父链未逃逸登记根。capture/restore/GC/探测（含 HS-L4 的轻量路径）全部改走此入口；「只读探测可豁免复核」若保留，必须是入口上的显式参数并在 `docs/security-model.md` 登记，不许再有隐式旁路。
4. **路径解析收口** `resolvePinned(base, segments)`（落在 `src/store/fs.ts`）：对根、`blobs/<xx>`、`staging`、会话目录做一次性 realpath 登记，每次开操作前复核父链未逃逸登记根。capture/restore/GC/探测（含 HS-L4 的轻量路径）全部改走此入口；「只读探测可豁免复核」若保留，必须是入口上的显式参数并在 `docs/security-model.md` 登记，不许再有隐式旁路。目标尚不存在时（capture 的 blob 临时名，store.ts:835）以既有 `nearestExistingAncestor`（fs.ts:99）为锚登记父链，创建后复核；该入口落在 capture 热路径上，其 realpath 成本须以基准用例认领（阶段 1 验收），不得无测量直接上线。
5. **临时写唯一原语**：推广既有 `copyExclusive` 的独占语义为所有临时文件/临时名的唯一写法——随机后缀 + `wx` 独占创建，禁止「确定性临时名先删后写」（HS-L2）与「先检查后按路径 copy」的 TOCTOU 形态（HS-M3 的 capture 侧）；源侧改为打开句柄后 `fstat` 复核类型再读流，检查与使用绑定到同一句柄。

**不做**：不引入 `openat` 式 dirfd 常驻句柄（Node 在 Windows 上无等价物，realpath 复核 + 句柄绑定是本仓可达上限）；不改威胁模型——同 OS 用户已有根写权限时仍属已接受残余（`docs/security-model.md` 已登记）。

**验收锚点**：根内放非本插件目录（无标记/异版本 meta）时 prune 跳过且计数；`blobs/` 分片被替换为链接时 capture 拒绝该条目而非写出根外；临时名冲突不再删除既存文件。

### T2 内容完整性与持久性

**不变量**：凡从 blob 读出的字节，在被使用（写入工作区或计入判定）之前必已流式复验「sha256 == 文件名且 size == manifest 记录」；凡写入的 blob，落盘内容必满足其命名承诺；超限判定先于一切哈希（先尺寸后内容）。

**现状根因**：内容寻址的命名承诺（文件名即哈希）被各路径各自兑现：恢复只比尺寸（HS-M2）、`blobOk=false` 分支先无上限哈希活文件（HS-L5）、原子写无同步导致断电下承诺悬空（HS-M4）。逐处补哈希必然漏掉新入口；正解是把「blob 只能带着自己的哈希被读出/写出」收进 `fs.ts` 的 blob 读写原语，调用方拿到的字节恒为已验者。

**设计**：

1. `readVerifiedBlob` / 写侧 `writeBlobVerified` 成为 store 内唯一的 blob 读写通道：读时流式复验，不符返回结构化 `blob-corrupt` 条目级失败（见 T3），禁止静默恢复同尺寸损坏内容；写时 rename 前自检 size/hash 与目标名一致。
1. `readVerifiedBlob` / 写侧 `writeBlobVerified` 成为 store 内唯一的 blob 读写通道：读时流式复验，不符返回结构化 `blob-corrupt` 条目级失败（见 T3），禁止静默恢复同尺寸损坏内容；写时 rename 前自检 size/hash 与目标名一致。preview 与正式 restore 共用 `planLocked`，走同一验证口径（不存在「preview 谎报可用、正式恢复才失败」的口子）；哈希复验只在通道读时发生一次，T4 的 PREPARE 不再重复全量预验，只做尺寸门与存在性预检（见 T4 第 1 点）。
2. 尺寸门前置到通道入口：超限直接 skip，不对超限文件算哈希（HS-L5 两分支一并收敛：须点名 `planLocked` 的 `!blobOk` 活文件分支——store.ts:1108-1115 在 oversized 检查（1126）之前先对活文件 `hashFile`，尺寸门必须前置于该次哈希）；live 文件一侧沿用既有 `hashFile` 但同样受尺寸门约束。
3. **分级持久性（按平台分级，复核修订）**：进程崩溃安全由「临时文件 + rename」既有机制保证（复核已证进程被杀不丢已缓冲数据）；断电保证单独分级并写入 `docs/format.md` 与 `docs/security-model.md`——POSIX 档：manifest 提交点文件 `fsync` + 目录 `fsync`；Windows 档：只承诺文件 `fsync` + rename（目录 fsync 在 Windows 无可靠语义，不承诺）。blob 数据 `fsync` 作为可配置档位（默认关，提交点开）。前置改造：现 `atomicWriteJson` 走无句柄 `writeFile`（fs.ts:250），须改 open→write→sync→rename 并保留 EPERM 重试（fs.ts:254-263），同时新增 sync 注入缝（设计与验收锚点见下）；不再出现「靠运气」类未声明语义（HS-M4）。
4. restore 写回后回设 manifest 记录的 `mtimeMs`（HS-L3），使 mtime 敏感的构建工具不被迫重编——归入「恢复应用语义」一节并补测试。

**不做**：不做后台周期 scrub（成本与本地插件定位不符）；哈希复验只发生于使用时刻与提交时刻。

**验收锚点**：blob 同尺寸改写后 restore 报告该文件 failed 且工作区内容不变；断电档位开启时 manifest 提交点可观测到 fsync 调用（测试以可注入的 sync 观察点断言，而非真断电）。
**验收锚点**：blob 同尺寸改写后 restore 报告该文件 failed 且工作区内容不变；断电档位开启时 manifest 提交点可观测到 fsync 调用（测试以新增的 sync 注入缝断言，而非真断电；该缝为本主题认领的新增设计项）；Windows 档位验收只断言文件 fsync 与 rename 顺序，不要求目录 fsync。

### T3 故障隔离与降级加载

**不变量**：加载失败的影响域 = 最小可判定单元（优先 checkpoint 条目，其次单文件行）；整库不可用仅当「无法判定归属或格式代际」时成立（见 T1 根标记）。错误面永不向契约调用方透传原始系统错误文本。

**现状根因**：解析是全有全无的（manifest 解析失败即整库 discarding，HS-M7）；错误脱敏靠各出口自觉，`failed[].message` 漏出原文（HS-L6）；manifest 绝对路径无工作区归属校验，篡改时整行写错位置（HS-M6 已降级为低危，但其结构成因——路径校验只查链接不查归属——应随条目级失败一并解决，成本为零的顺带收敛）。

**设计**：

1. **三类不可用拆分并显式命名**：`upgrade-needed`（版本过新：不 discard、不写、告警，复用既有 `store-too-new` 分支）；`quarantined`（结构损坏的单条 checkpoint 或 manifest 行：跳过并计数告警，其余条目照常可恢复；粒度收窄为 checkpoint 级——manifest 解析层改为收集 rejects，现全有全无解析 manifest.ts:147-157、行内非法位置 138-140；整表 JSON 不可解析时仍走既有整表处置并计数，「逐行」在该边界不成立，须明示）；`refused`（根内存在异源证据：整库拒载拒写；触发面与 T1 的 backfill/legacy-owned 语义统一，存量无根标记不再整库拒载）。三类分别进诊断面与响应码，禁止再用一个 unavailable 吞掉全部语义。注意：三类进 wire 即契约变更，升版裁决见 D6。
2. **逐行失败而非整批判失败**：manifest 行级校验（路径归属、尺寸、哈希可验性）失败只让该行 `failed`。路径归属校验复用既有捕获时位置钉：`FileState.parent`（contract.ts:57-58）+ 恢复时 `parentStillMatches`（store.ts:1118）与 `isUnsafeTarget`（1122）；不新增任何 manifest 字段——原稿「工作区根在 checkpoint 时记录」无对应字段（FileState 只有 parent），复核撤销该虚构依赖；parent 缺失的行维持既有 no-location-pin 语义并计数。
3. **孤儿抢救制度化**：既有「按 `session.messageIds` 过滤孤儿 checkpoint」（store.ts:652-656）的局部逻辑提升为加载管线的正式阶段——可达性过滤后剩余条目即可恢复集，抢救结果（跳过数与原因）进诊断输出，让 HS-M7 的「已有一处例外」变成统一语义而不是巧合。
4. **错误出口统一映射**：store 层错误在门面（`src/store/index.ts`）映射为稳定 code + 脱敏文案（与 engine `failure()` 的固定文案同一策略、同一张表），`failed[].message` 只含 code 与脱敏文本；新增契约测试断言透传面无系统错误原文样式（盘符路径、`ENOENT` 等）。覆盖面补一条：`StoreWarning.detail`（contract.ts:126-127）经 `formatStoreWarning` 插值进日志原文（store-warnings.ts:12-19），其中可含 meta 路径类盘符文本（store.ts:616-618）——脱敏须在门面生成 warning 时完成，detail 只保留 code 与非路径诊断值，不得留第二漏点。

**不做**：不自动修复损坏数据（检疫只隔离与报告，不猜测修复）；不改变 fail-closed 的方向——隔离的是影响域，不是错误姿态。

**验收锚点**：manifest 损坏一行时其余 checkpoint 可恢复且响应含 quarantined 计数；版本过新时无 discard 且诊断明确指向升级；`failed[]` 文本不含原始系统错误。

### T4 事务化提交与结果语义

**不变量**：一次回退在任意时刻只有三种可查询结局——`committed`（对话与文件均已生效）、`partial`（对话已生效；文件段逐行部分成功，明细见 `files.failed[]`，且可单独重试文件段）、`not-committed`（对话未生效；文件段在路线 (a) 下可能已部分落盘，逐行账面如实呈现，重试须经对账后幂等续作——原稿「什么都没生效」定义与文件先行路线矛盾，复核撤销）。任何观察者（syncFiles、事件发射、日志）失败都不得改变已登记结局；超时、取消、崩溃后的重试都先对账再决定动作。

**现状根因**：语义由步骤顺序隐含定义——marker 先 append、文件后 commit（EC-H1），提交后同步观察在同一 guard 内抛错翻转结局（EC-M1），客户端 8 秒超时与服务端无界续跑互不知情（EC-M3），abort 只在偶然的 await 边界被检查（EC-M4），head 复查缺位使等待期窗口成为语义的一部分（EC-M2 残余）。逐个修补会得到「顺序对了但观察者仍能翻转」「观察者不翻转了但超时仍撞墙」的打地鼠链条——必须先有状态机。

**设计**：

1. **三阶段管线**（在 `src/engine.ts` 内收敛为单条管线，路由与 picker 共用同一管线而非各自编排）：
   - PREPARE：纯计算（除 quiesce 外）无持久副作用——先完成 quiesce（cancel 在途 turn→等待 idle→`dropPendingSteering`，engine.ts:360-372 的既有步骤前置进管线且只执行一次；quiesce 必须位于文件提交之前，文件先行路线下尤其不得后移，否则在途 turn 会在恢复期间继续写工作区——原管线漏此步，复核补入）；再定目标、复查 `headSeq` 未漂移（EC-M2 残余窗口的最终检查点）、对将被恢复的 blob 只做尺寸门与存在性预检（内容哈希复验只在 T2 通道读时发生一次，不在此重复全量预验）、生成执行计划。PREPARE 失败即 `not-committed`；quiesce 本身失败（如 turn 未停下，engine.ts:364）属未提交失败，照常结构化返回。
   - COMMIT：唯一决胜点。实施顺序定为**先文件后 marker**——文件提交成功才 append marker；marker 写入是单行追加（append-only 不变量下天然原子），其成功即结局登记为 committed。文件提交中途失败即 `not-committed`（对话未生效；已落盘文件行不回滚，由 `files.failed[]` 与逐行账面如实呈现，重试经对账幂等续作）。须明示：路线 (a) 的可见性残余是 EC-H1 的镜像翻面（先文件可见、后对话可见）而非消除，不得宣称零痕迹；不额外发明回滚协议。
   - POST：syncFiles 等观察者只记诊断、绝不进 guard 翻转结局（EC-M1 收口）；发射失败仅进日志与诊断面。
2. **路线选型前置核查**（阶段 0，见第 5 节）：先验证「`commitFiles` 不依赖 marker 先存在」这一路线 (a) 的前提（当前顺序无注释说明依赖关系）。前提成立走路线 (a)；不成立则走路线 (b)：维持 marker 先行，但 COMMIT 登记 `partial` 结构化结局 + 文件段单独重试入口。两条路线共用同一 PREPARE/状态机骨架，差异仅在决胜点位置——此设计即保证选型不推翻主体。复核结论补记：代码层前提已确认成立——`commitFiles`→`restoreAfter`（engine.ts:437）→`planLocked` 只用 `state.order` 与活文件（store.ts:1053-1063），不读 marker/log；阶段 0 只需以测试锁定反序并裁决语义残余的表述（见 COMMIT 条）。
3. **幂等键与对账**：请求以 `(sessionId, targetMessageId, headSeq)` 为幂等键；重试先对账——若 head 已含等价 marker（`sourceEventSeqs` 集合相等），直接返回既有结局而不是撞 `head-changed` 死路（EC-H1 恢复路径、EC-M3 超时善后共用同一对账入口）。客户端超时后以对账查询（扩展既有 preview/health 或新增 status 只读段）确认结局再 refill/提示，不再把超时当失败猜测。对账细节（复核补）：marker 不携带 `targetMessageId`（marker.ts:28-29 的 source 无私有字段），对账须以 `sourceEventSeqs[0]` 的 seq 反查 messageId 再比集合；幂等键的持久源声明为会话日志本身（内存对账表重启即失，不得作唯一依据）；全量 readLog 对账只发生在重试路径，其成本在阶段 3 验收中认领。
4. **截止时间与取消贯穿**：请求级预算（deadline）从路由注入 engine，长操作客户端超时放宽到大于服务端预算，或服务端在预算内必回结构化结局；`AbortSignal` 经 `awaitCancellable` 封装在每个 await 边界后复查（PREPARE 与单个文件行之间可中断，决胜点之后不可中断——中断点表即契约，写进 `docs/contracts/engine-v1.md`）。副作用观察者（POST）同样不响应 abort 的翻转语义。
5. **结局类型单点贯穿**：`committed | partial | not-committed` 在 engine → route → host-api → client 的类型与映射只定义一次，今后任何新失败通道必须先归类进三态再实现。三态与新码若进 wire 即契约升版，裁决见 D6——升版未定案前本条只约束内部类型，不得以「内部重构」名义先行改变 wire 形状。

**不做**：不在工作区侧发明事务回滚（文件恢复的逐行账面即诚实账目）；不引入跨进程分布式事务（单宿主进程内管线足够）；日志仍只追加一事件，marker 仍是唯一变异。

**验收锚点**：故障注入下「files 提交抛错」→ 结论为 `not-committed` 且重试同一请求成功；「syncFiles 抛错」→ 仍回 committed；「客户端超时后服务端完成」→ 对账查询返回 committed 且不产生重复 marker。

### T5 只读查询与写入能力分离

**不变量**：preview/candidates 的任何执行路径零写入（不触发加载落盘、不触发 GC/prune、不改内存中的可写状态）；多段结果（conversation/files）独立成败；返回值中任何序号都属于同一个已定格的快照时点。

**现状根因**：只读入口与写入管线共用 `ensureStoreSession`（EC-M5），「是否加载」是隐式副作用而非能力边界；加上一处加载失败拖垮整段预览、headSeq 在 await 后取数（EC-L1），只读性被逐点侵蚀。

**设计**：

1. **只读加载变体（复核修订，取代原三态拒读）**：会话三态 `unloaded | loaded | unavailable` 只作能力标记，不作拒读理由。`unloaded` 时只读入口走只读加载变体：同一加载管线解析 meta/manifest 并快照 `order`，但不 `discardStorage`、不重写 manifest、不跑 GC（对照现 loadLocked 的写盘点 store.ts:596-673），检疫信息只进诊断面。如此既满足「只读零写副作用」，又不违反 engine-v1「既有 checkpoint 在 checkpointing 关闭时仍可用」（engine-v1.md:96-98；关闭时 pre-step 不 ensure，index.ts:757-764）——原稿「unloaded 拒读」会使该类会话 files 段永久不可用，属回归，撤销。完整的 discard/重写/GC 加载仅由 checkpoint 写入管线触发。原因码区分版本过新/已检疫（见 T3 三类），未加载不再是不可用原因。
2. **段级隔离**：preview 的 conversation 段失败与 files 段失败分别成结构；files 段任何错误（只读加载、检疫、blob 损坏）不得拖垮 conversation 段，只读加载变体失败同样只影响 files 段。
3. **快照定格**：preview 入口先一次性定格 `headSeq/surface` 快照，各段自快照派生（EC-L1 收口）；后续段内 await 不得刷新定格值，防并发推进下的数字漂移。
4. **能力门禁测试**：以「store 根只读（或注入禁止写观察点）跑 preview 全路径仍成功且无写入计数」为常设用例，今后任何新只读入口自动受同一用例约束的框架覆盖（按入口枚举注册）。

**不做**：不为只读路径复制一套 store 读取实现——只读变体是同一管线加 readOnly 开关，不是第二套解析；能力标记不得升级为拒读门（见第 1 点）。

**验收锚点**：未加载会话的 preview 经只读加载变体返回 files 结果（与正式恢复相同的验证口径，见 T2），且 store 根无任何写入（mtime/写入计数不变）；files 段注入只读加载失败时 conversation 段结果完整；checkpointing 关闭期间已有 checkpoint 的会话 preview 仍可用（engine-v1:96-98 回归用例）。

### T6 清理调度状态机

**不变量**：清理的每次执行都必须可解释——为何此时执行（门闩/开关/手动）、作用于什么集合（归属谓词结果）、删了/跳了/败了各多少（计数报告）；门闩消耗条件与用户可见的开关语义一致；清理与会话操作不存在无锁交错点。

**现状根因**：自动清理门闩在检查前即消耗（HS-M8，`src/index.ts:640-641`），配置后启用同 mount 不重查；全局 prune 与 per-session 链是两条调度线，`forgetMissingSessions` 在线外改状态（HS-M5）；中止信号对执行中的删除无效（既有测试已明示该语义但无上层定义）。三者都是「调度语义未成文、靠实现细节决定」。

**设计**：

1. **门闩语义改写**：门闩仅在「已启用 ∧ policy 成功读取」后消耗；policy 读取失败或 disabled 不消耗。门闩键取已读 policy 快照 `{enabled, maxAgeDays}` 的值元组：后续读取得到不同值即视为配置变更、重置门闩。仓内无 policy 版本号亦无配置变更事件 API（复核确认：policy 只是 live config 的 get()，index.ts:674-675）——原稿「以 policy 版本号为门闩键」及「发事件重置」均无落地依据，撤销，不虚构宿主事件。`docs/snapshot-auto-cleanup.md` 同步改写语义段，行为与文档一起验收。
2. **单一调度锁**：全局 prune、`forgetMissingSessions` 与 per-session 写操作统一进同一调度域——或并入 `pruneChain`、或以读写锁分区，选一并写明死锁论证（锁序：调度锁 → per-session 链，禁止反向）。`forgetMissingSessions` 在锁内取会话快照后操作，消除 HS-M5 的无锁交错点。等待图须落成文验收（复核补）：列出 `pruneChain` → per-session 链的全部等待边（已知边：prune 尾部在 pruneChain 上调 `forgetMissingSessions`，store.ts:471），并证明 capture/restore 链内不存在反向等待 `pruneChain` 的边；无此论证不得合入——原稿一句话锁序不足以验收。
3. **可中断分批 prune**：prune 按批次推进并在批次间检查 abort；已完成批次幂等（再跑为 no-op），报告输出 `deleted / skippedForeign / failed / aborted` 计数（与 T1 谓词、T3 诊断面共用输出结构）。「执行中 abort」语义从测试默示升格为契约明示：批次内不中断、批次间必响应。报告新字段进 `PruneStaleReport`（contract.ts:96-104）即公开类型变更，须随 D6 升版裁决一并处理。
4. **参数双层校验**（HS-L1）：`maxAgeDays` 在 store 公开 API 层同步强制整数下限，与入口 schemastery 约束一致，防绕过门面的直调。

**不做**：不引入后台定时器常驻调度（维持既有触发模型）；不改变默认保留窗数值。

**验收锚点**：mount 内先 disabled 后开启可再次触发检查；读取 policy 失败不消耗门闩；prune 期间 capture 不出现 Map 状态不一致（并发注入测试）。

### T7 surface 单一事实源

**不变量**：被撤回集合只有一个定义——`src/rewind.ts` 基于有序 surface 的成员集计算；client 的隐藏判定消费该定义的序列化产物（marker 已携带的成员信息），禁止在 client 侧用 seq 区间近似重算。

**现状根因**：engine 撤回集是成员集（`surface.slice`），client 隐藏用 seq 区间（`hidden.ts:112-115`），两者在跨 compaction 场景分歧（EC-M6，经复核降为低危待端到端定性）；marker-node 启动可抛与匹配谓词不对齐（EC-L4）同属「派生层各行其是」。

**设计**：

1. **先定性后迁移**（阶段 0）：补跨 compaction 边界回退的端到端可见性测试，确认 Chat assembler 对非 surface 节点（compact summary）的真实呈现；在定性之前本主题不动代码——低危待定项先行大改正是打地鼠的反面（无证据重构）。阶段 0 核查增一项：真机验证 marker-node `start(context, match)` 中 `match.event` 的真实形状（现实现 marker-node.ts:112-119 以该形状为前提，未经宿主证实），fail-soft 谓词共享以此核查为准。
2. 定性后迁移：client 隐藏判定改为消费 marker 载荷中的成员集合（`sourceEventSeqs`/surfaceOps 已有序列化信息）；`deriveTurnProcess` 的门控逻辑与成员集统一到一个纯函数并加属性测试（任意 surface + marker ⇒ 可见性 == surface 成员关系）。复核删项：原稿「成员信息缺失时降级区间」无真实场景——存量 marker 必带非空 `sourceEventSeqs`（marker-node.ts:101-103 的 match 守卫），降级分支删除；若阶段 0 真机核查发现例外案例（无成员集的历史 marker）再补，并须带诊断计数。
3. **启动 fail-soft**（EC-L4）：marker-node `start` 的形状校验与 `match` 共用同一谓词，畸形数据时降级为不可见节点 + 诊断日志，禁止抛错污染整会话构建。

**跨包边界说明**：成员集经 marker 载荷跨越 host/client 边界，不新增 client 对 host 模块的直接依赖（构建外部化策略不变），单一事实源由「定义在 host、产物随事件流转」实现。

**验收锚点**：跨 compaction 回退 e2e 中界面可见集 == engine 撤回集之补集；畸形 marker 数据不抛错且有诊断。

### T8 发布与 CI 真实性

**不变量**：发布流程只有一份事实源叙述；CI 中不存在对已退役产物的验证；历史文档显式标注归档状态而非静默误导。文档与 workflow 的任何一侧变更，另一侧必须在同一变更内跟随，并以检查脚本把关。

**现状根因**：发布叙述三处副本（CONTRIBUTING、`docs/release/release.md`、publish.yml 注释）各写一份且互相矛盾（ST-M1）；原生矩阵与纯 TS 现实脱节后无人认领，CI 继续为不存在的 .so/.dll 跑平台 job（ST-M3）；benchmark 文档停留在 Rust/v3 时代且复现链已断（ST-M2）。共同点：没有「叙述从哪来、何时作废」的机制。

**设计**：

1. **发布剧本一处为准**：以 `publish.yml` 为事实源（手动 `workflow_dispatch`，fork 从不 tag 发布），`CONTRIBUTING.md:75` 与 `docs/release/release.md` 改写为其派生叙述，删除 `native/prebuilds/` 前置与「tag 自动 provenance」表述，并注明 trusted publisher 仍指向原上游仓此一外部约束。若将来改走 tag 发布，必须同时改 workflow 触发器、trusted publisher 配置与本节决策记录——三者缺一不得合入。
2. **死矩阵退役**：删除 `platforms.json` 的四平台 artifact 定义、CI 的 platform job 与空转校验；`scripts/platforms.mjs` 仅保留仍被引用的 `ROOT` 导出，删除死导出 `currentTarget`。退役后 CI 只保留真实产物的验证路径（构建 + host 验证 + 全测试）。
3. **历史文档归档横幅**：`docs/benchmarks/rust-store.md` 加历史归档横幅（Rust v0.29/v3 时代产物，复现链已随原生构建退役断裂，勿据此操作）；`docs/benchmarks/store.mjs` 同步标注。若日后确有纯 TS v4 复测需求，按「先重跑出数、再写叙述」的顺序新建文档，禁止在旧文上续写。
4. **防再漂移门禁**：`docs/architecture.md` 的 scripts 清单改为与 `scripts/` 目录扫描比对的检查项（接入既有 check 链脚本或测试），索引完整性（docs/README 收录关系）同理纳入链接检查的既有脚本范围——漂移在合入时被拦，而不是审计时被发现。

**验收锚点**：按修订后 CONTRIBUTING 操作可真实触发发布流程的对应步骤；CI 无平台矩阵 job；architecture 脚本清单与目录一致（检查脚本断言）。

### T9 依赖与交付面门禁

**不变量**：`package.json` 的每项声明（peer/dev/files）要么有代码引用证据，要么在显式 allowlist 中注明保留理由（宿主基线、类型传递依赖、外部化设计）；无证据、无理由的声明不许存在。

**现状根因**：peer 零 import（ST-L2）、6 个 devDep 零直接 import（ST-L3）、5 项 import 不在 peer 面（ST-L4，实为有意外部化设计但无门禁记录）、`screenshots.json` 不在 files 白名单（ST-L5）——四项同属「声明与实际面对账缺失」。逐项删/留讨论完还会漂移。

**设计**：

1. **对账脚本进 check**：扩展既有 package-layout 测试为三方对照——`src/scripts/tests` 的真实 import 面 × peerDependencies × devDependencies × `files` 白名单；差异必须落在 allowlist 条目中（条目含理由与复审条件），否则 check 失败。
2. **悬置项逐项决议并落档**：`@deepseek-ai/dsh-client-connection` 须向宿主侧确认基线要求后决议（保留则入 allowlist 注明宿主依据，删除则同步清理 optional meta 与布局测试冻结集）；6 个 devDep 逐项以「tsc 类型解析是否需要」实测判定；screenshots 须确认市场侧读取来源（tarball vs GitHub）后决定是否入 `files`。决议结果写回本节，allowlist 是决议的产物而非搪塞清单。
3. **外部化设计显式化**（ST-L4）：5 项不在 peer 面的 import 在 allowlist 中注明「构建期外部化、宿主运行时提供（build.mjs）」及类型消费者面的已知限制，消除「看起来像漏声明」的长期疑惑。

**不做**：不因对账而把 react 等运行时依赖改入 peerDependencies（既有外部化设计经核查成立，改动面过大且无收益证据）。

**验收锚点**：删除任一 allowlist 理由条目或新增未声明 import 时 check 失败；package-layout 测试输出差异清单为空。

### T10 错误码与本地化契约

**不变量**：错误码枚举单点定义并穷举映射到 client 文案；可区分的失败不许塌陷进通用 `internal`；边界输入校验在路由入口单点完成，错误码语义（400/404/409）与输入性质一一对应。

**现状根因**：码映射表不完备（EC-L3）、`not-on-surface` 与 `target-missing` 混码、负数 seq 落 404/409 而非 400（EC-L2）、`seqOfUserMessage` 不验来源种类——错误语义在各路由与映射点各自决定。

**设计**：

1. **枚举单点**：host 侧稳定错误码集中定义（含 `not-on-surface` 与 `target-missing` 拆分、`head-changed`、T3 三类不可用码、blob 损坏码），client `errors.ts` 的映射完备性由测试断言（枚举每个码必有 locale 条目，无码落入 internal 桶）。码表扩张即 wire 变更，须随 D6 升版，不得以内部重构名义绕过（engine-v1.md:175 七码闭集、36-37 未知码即失败）。
2. **入口校验收口**：seq/headSeq 的范围与类型校验收敛到路由共用 validator（负数/非整数 → 400），消息 id 解析统一验 `source.kind`；新路由必须经 validator，不得自理边界。
3. locale 键随枚举增删由完备性测试驱动，杜绝「加了码忘了文案」。

**验收锚点**：负 seq 返回 400；陈旧候选（not-on-surface）与真不存在（target-missing）在 client 文案可区分；新增枚举码未配文案时测试失败。

### T11 可观测性与测试基线

**不变量**：审计点名的行为缺口全部转化为常设回归用例；一切「降级粘性 / 不可恢复探测 / 异步裸写 DOM」形态收敛为带状态语义的统一实现，使新入口自动获得正确行为。

**现状根因**：多项低危同源——失败探测一次定格（EC-L12）、挂载/接管非幂等（EC-L7、EC-L11）、异步回调裸写 DOM（EC-L5、EC-L6、EC-L9、EC-L10）、陈旧缓存回退（EC-L13）、构建只做文本扫描（HS-L7）、覆盖率不可见（ST-L7 与审计第 5 节）。逐个补症状会得到五套各行其是的守卫。

**设计**：

1. **统一状态机组**：(a) 启动探测（settingsScope、readHostCommands）改为带退避的可重试探测状态机，禁止 mount 级一次失败定格；`syncSession` 无 retained 时重置 current（EC-L12）。(b) 挂载/接管幂等：takeover 安装先识别已包装行、回调重入以 taken 标志前置 + 重入锁收口，dispose 与 publish 的顺序契约成文（EC-L7、EC-L11、EC-L8 中可测的部分：重挂载、重入、root 替换后 observer 归属）。(c) DOM 写入收口 `writeDOM` 守卫（同步 DOM 写经显式豁免清单放行，见验收锚点）：一切 await 后写 DOM 必经 `isConnected` + 修订代次复查；popover 纵向 clamp 与水平同一规则；refill 只走 facade 单一路径且回读校验，Lexical 回退失败如实返回失败而非假成功，护栏改读 facade draft（EC-L5、EC-L6、EC-L9、EC-L10）。(d) 候选缓存加代次：并发 fetch 以 generation 丢弃过期响应，失败不回陈旧缓存而走结构化错误（EC-L13b；与 T10 码表对接）。
2. **构建冒烟**（HS-L7）：check 链增加动态 import `lib/index.js` 的冒烟步骤，产物级顶层错误在构建时暴露。
3. **覆盖率基线**：引入 `vitest --coverage` 产出但**不设硬阈值**，先建立逐套件基线供趋势观察；缺口以本节行为清单为准逐项补测（事务故障注入、所有权外目录 prune、blob 同尺寸损坏、preview 不触发 load、abort 中途、门闩重置、负 seq 码、双挂载/重入）。覆盖率数值本身不当目标。
4. **索引与清单常设检查**：并入 T8 第 4 项（architecture 脚本清单、docs 索引收录关系自动比对），ST-L6 的人工补登改为门禁拦截。
5. 性能项（EC-L13a：单次请求重复全量 readEvents、deriveAll 复杂度）列为机会项：仅在 T4/T5 重构顺路且可测时做请求级快照复用，不单独立项。

> 实施偏差记录（阶段 5b，T11-1c）：「护栏改读 facade draft」不可行——宿主 SessionFace 类型面无读 draft 接口（`dsh-client-ui-session` 类型面 grep `draft` 零命中），故不存在可读的 facade draft；护栏继续读输入框 DOM `textContent`，写路径仍独走 facade 写口，`fillComposerEditable` 回退改回读校验、如实返回成败。
> 实施偏差记录（阶段 5b，T11-1c）：「护栏改读 facade draft」不可行——宿主 SessionFace 类型面无读 draft 接口（`dsh-client-ui-session` 类型面 grep `draft` 零命中），故不存在可读的 facade draft；护栏继续读输入框 DOM `textContent`，写路径仍独走 facade 写口，`fillComposerEditable` 回退改回读校验、如实返回成败。「一切 await 后写 DOM 必经 `isConnected`」在 `renderImpactStep` 落为等价形态（`document.body.includes(popoverEl)` 自包含判定），因该渲染只写自身 popover 子树，与 `isConnected` 对本元素的判定一致；其余 await 后写点仍为字面 `isConnected` 复查。

**验收锚点**：上述行为用例全部入仓且在故障注入下失败时能转红；writeDOM 之外无裸异步 DOM 写——断言形态降级为可执行方案（复核）：评审清单逐项过 + 针对 await 后写 DOM 模式的定向 lint；同步 DOM 写为合法路径，经 writeDOM 豁免清单放行，不追求机器无法判定的全静态门禁。

## 4. 审计项 → 主题追溯矩阵

| 发现 | 主题 | 落地阶段 |
| --- | --- | --- |
| HS-H1 | T1 | 阶段 1 |
| HS-M1 | T1 | 阶段 1 |
| HS-M2 | T2 | 阶段 2 |
| HS-M3 | T1 | 阶段 1 |
| HS-M4 | T2 | 阶段 2 |
| HS-M5 | T6 | 阶段 1 |
| HS-M6 | T3 | 阶段 2 |
| HS-M7 | T3 | 阶段 2 |
| HS-M8 | T6 | 阶段 1 |
| HS-L1 | T6 | 阶段 1 |
| HS-L2 | T1 | 阶段 1 |
| HS-L3 | T2 | 阶段 2 |
| HS-L4 | T1 | 阶段 1 |
| HS-L5 | T2 | 阶段 2 |
| HS-L6 | T3 | 阶段 2 |
| HS-L7 | T11 | 阶段 5b |
| EC-H1 | T4 | 阶段 3 |
| EC-M1 | T4 | 阶段 3 |
| EC-M2 | T4 | 阶段 3 |
| EC-M3 | T4 | 阶段 3 |
| EC-M4 | T4 | 阶段 3 |
| EC-M5 | T5 | 阶段 3 |
| EC-M6 | T7 | 阶段 4（先定性） |
| EC-L1 | T5 | 阶段 3 |
| EC-L2 | T10 | 阶段 5a |
| EC-L3 | T10 | 阶段 5a |
| EC-L4 | T7 | 阶段 4 |
| EC-L5 | T11 | 阶段 5b |
| EC-L6 | T11 | 阶段 5b |
| EC-L7 | T11 | 阶段 5b |
| EC-L8 | T11 | 阶段 5b |
| EC-L9 | T11 | 阶段 5b |
| EC-L10 | T11 | 阶段 5b |
| EC-L11 | T11 | 阶段 5b |
| EC-L12 | T11 | 阶段 5b |
| EC-L13 | T11 | 阶段 5b |
| ST-M1 | T8 | 阶段 1（提前，纯文档） |
| ST-M2 | T8 | 阶段 5a |
| ST-M3 | T8 | 阶段 5a |
| ST-L1 | T8/T11 | 阶段 5a/5b |
| ST-L2 | T9 | 阶段 5b |
| ST-L3 | T9 | 阶段 5b |
| ST-L4 | T9 | 阶段 5b |
| ST-L5 | T9 | 阶段 5b |
| ST-L6 | T11 | 阶段 5b |
| ST-L7 | T11 | 阶段 5b |

## 5. 分阶段落地顺序

每阶段一个逻辑变更集，独立过 `npm run check`，阶段内先补测试（失败）再实现（通过）。阶段间不交叠文件所有权，适合逐阶段评审与回滚。

**阶段依赖边（复核补，原稿缺失）**：T2 验证通道 → T4 的 PREPARE 预检与提交读通道；T3 码表最小集 → T4 三态归类、T5 诊断原因码、T10 枚举完备性；T1 归属谓词 → T6 分批 prune 的删除谓词；D6 升版裁决 → 阶段 2 起一切 wire 变更。下表次序即按此拓扑：完整性与码表（阶段 2）先于事务管线与只读分离（阶段 3）——原稿阶段 2/3 次序倒置（T4 引用 T2 通道、T5 引用 T3 码却排在先），复核交换。

### 阶段 0：两项前置核查（只读结论，不改代码）

1. T4 路线核查：确认 `commitFiles` 是否依赖 marker 先存在（读 engine/store 调用链并以测试验证反序可行性），产出选型结论记录在案。
2. T7 定性核查：跨 compaction 回退 e2e 可见性测试先行落仓（允许先以「记录现状语义」形态入仓），确认非 surface 节点呈现事实。
3. T7 `start` 形状核查：真机确认 marker-node `start(context, match)` 拿到 `match.event` 的真实形状（marker-node.ts:112-119），作为 fail-soft 谓词共享的前提。
4. T4 路线核查补注：代码层前提已由独立复核确认成立（见第 9 节），阶段 0 只需补反序可行性测试并裁决语义残余表述。

### 阶段 1：store 所有权与清理调度（T1 + T6，HS-H1/M1/M3/M5/M8/L1/L2/L4）

根标记与归属谓词、`resolvePinned` 收口、删除单一通道、临时写唯一原语、调度单锁 + 门闩语义 + 分批可中断 prune。同步修订 `docs/format.md`（根标记）、`docs/security-model.md`（钉住范围表述）、`docs/snapshot-auto-cleanup.md`（门闩语义）。并顺路落地 T8 的 ST-M1 纯文档项（CONTRIBUTING 与 release 文档向 publish.yml 对齐，发布误操作风险存续期最长，复核同意提前，不等阶段 5）。resolvePinned 的 capture 热路径成本基准在本阶段验收。

### 阶段 2：完整性与故障隔离（T2 + T3，HS-M2/M4/M6/M7/L3/L5/L6）

blob 验证通道（含 preview 同口径）、尺寸门前置（点名 planLocked 活文件分支）、分级 fsync（平台分级 + sync 注入缝）、mtime 回设、三类不可用拆分与 checkpoint 级检疫、门面错误脱敏（含 `StoreWarning.detail`）。本阶段先行落地 D6 契约升版裁决：先改契约文档——`docs/contracts/store.md`（失败语义、`PruneStaleReport` 新字段）、`docs/contracts/engine-v1.md`（码表与版本），再改代码。同步修订 `docs/format.md`（持久性分级）。

### 阶段 3：事务管线与只读分离（T4 + T5，EC-H1/M1/M2/M3/M4/M5/L1）

三阶段管线（含 quiesce 前置、只执行一次）、结局三态、幂等对账（`sourceEventSeqs[0]` 反查、日志为持久源）、deadline/abort 贯穿、只读加载变体与段级隔离（T5 按复核修订：三态只作能力标记，不拒读）。同步修订 `docs/contracts/engine-v1.md`（中断点表、三态语义、升版后版本号）与 `docs/architecture.md`（rewind 管线图）。

### 阶段 4：surface 单一事实源（T7，EC-M6/L4）

依阶段 0 定性结论实施成员集消费与启动 fail-soft；定性为「无实际分歧」时本阶段收缩为测试与注释收敛，不强行迁移。

### 阶段 5a：发布真实性与错误码契约（T8 余 + T10，ST-M2/M3、EC-L2/L3）

死矩阵退役、benchmark 归档横幅、architecture 脚本清单与索引一致性门禁、错误码枚举单点与入口 validator。

### 阶段 5b：依赖门禁与可观测性基线（T9 + T11，ST-L1/L2/L3/L4/L5/L6/L7、HS-L7、EC-L5～L13）

三方对账门禁与悬置决议（基线确认、screenshots 来源须设外部确认退出条件，无确认不得卡死本阶段其余项）、统一状态机组按子系统分多个 commits（启动探测/挂载接管/DOM 写入/缓存代次）、构建冒烟、coverage 基线。拆分理由：原阶段 5 清单约 20 项单阶段过载，与「每阶段一个逻辑变更集」自相矛盾（复核 S5）。

## 6. 待决议点（实现前需确认）

| # | 决议 | 选项与本方案推荐 |
| --- | --- | --- |
| D1 | T4 决胜点位置 | 代码层前提已复核确认成立（见 T4 第 2 点）；推荐「先文件后 marker」——但失败时文件段可能部分落盘，靠对账幂等重试，不宣称零痕迹（原稿「失败零痕迹」撤销） |
| D2 | fsync 默认档位 | 推荐「提交点 fsync 默认开、blob 数据 fsync 默认关并可配置」；若性能敏感可改为全关但仅在设置中明示断电不保证 |
| D3 | 发布模式 | 推荐维持手动 dispatch（fork 无 trusted publisher 权限）；恢复 tag 发布须先解决外部权限配置 |
| D4 | benchmark 去向 | 推荐加横幅归档冻结；有真实复测需求时另立新文重跑 |
| D5 | screenshots.json 是否入 `files` | 取决于市场侧读取来源确认结果（T9 决议项） |
| D6 | 契约升版（复核新增） | 推荐升 engine v2：三态结局、新码（`quarantined`/`refused`/`blob-corrupt` 类）、`AvailabilityReason` 扩值、`PruneStaleReport` 新字段均为 wire/公开类型变更，打破 engine-v1 七码闭集（engine-v1.md:175）与未知码即失败规则（36-37）、`CONTRACT_VERSION`（engine.ts:32）与 AvailabilityReason 双值闭集（engine.ts:38），不能以内部重构名义绕过；阶段 2 落地前先改契约文档（store.md + engine-v1.md，health contract 版本同步递增）。若选「三态与新码仅内部」则新码仍须升版，两案差异只在三态是否进 wire——须在阶段 2 开工前定案 |

## 7. 非目标

- 不改变产品边界（`docs/boundaries.md`）：不做全树快照、不做 git 操作、不做多 DSH 版本兼容层。
- 不改 v4 数据格式的既有字段语义；本方案新增的根所有权标记是唯一格式增量，且须在阶段 1 同步登记进 `docs/format.md` 与 fixture。复核确认：`FileState.parent` 已是既有位置钉，本方案不再新增任何 manifest 字段；T3 检疫收窄与码表变更不改变 v4 字段语义（格式增量仅根标记，契约增量见 D6）。
- 不设 coverage 硬阈值、不做无关模块重构、不借阶段之名顺手优化无关代码（机会项仅限 T11 第 5 点且须可测）。
- 不引入新的运行时依赖；检查脚本限于既有工具链（node/typescript/vitest）。

## 8. 风险与回滚要点

- 阶段 1 的归属谓词若过严，会把合法会话目录误判为 foreign 而拒绝清理——缓解：谓词只管删除，不管读取与写入；误判后果是「删不掉」而非「读不到」，且 `skippedForeign` 计数使问题可观测。
- 根标记 backfill 与契约升版的过渡期：存量无标记 store 按 legacy-owned 降级判定（删不掉的风险可观测、读不到的风险不存在）；升 v2 后旧 client 遇未知码按契约「未知码即失败」处理，须以同发版收口，不得新旧长期混跑。
- 阶段 2 的顺序变更影响既有集成测试的时序假设——须以阶段 0 的核查测试先行锁定，再改管线；回滚单元为单个逻辑提交，`npm run check` 为每阶段的合入门禁。
- 阶段 3 的检疫改变错误面形状：契约测试（engine-contract / store-boundary）须同步更新预期，禁止放宽断言了事。
- 全部阶段完成后，审计报告中的行号引用失效属预期；以提交哈希与本方案的主题编号追溯，不回改审计快照。

## 9. 独立评审复核记录（2027-01-01 补记）

本方案经独立只读评审（M1–M9 必须修正项、S1–S9 建议、a–e 承重核查），根代理逐项复核代码后修订。复核结论：M1–M6、M8、M9 与 S1–S9 全部确认（无证伪项）；M7 方向确认、计数修正为 `removeFileForce` 调用 14 处（store 层 11 + fs 内部 3）、`removePathForce` 调用 3 处。处置：M1→阶段 2/3 交换并补依赖边；M2→T5 改只读加载变体（三态只作能力标记）；M3→T1 backfill 与 legacy-owned 语义；M4→T3 收窄为 checkpoint 级检疫、删除虚构 root 字段；M5→T4 三态重定义、管线补 quiesce、删「失败零痕迹」；M6→新增决议 D6（推荐升 v2）；M7→T1 双通道删除；M8→T6 门闩键改已读快照；M9→T2 平台分级 fsync + sync 注入缝认领；S1→T1 不存在路径锚定与热路径成本基准；S2→T2 点名 planLocked 活文件分支并裁决 preview 同口径；S3→T4 对账反查细节；S4→T7 删不可达降级、阶段 0 增 start 形状核查；S5→阶段 5 拆 5a/5b、ST-M1 提前阶段 1；S6→T6 等待图论证准入；S7→审计附录 A 未覆盖项登记为已知残余（Windows 保留名、manifest 畸形全集、styles.ts 逐行、真机 Lexical/assembler——T1 路径收口验收须含保留名用例或显式延期）；S8→T11 的 writeDOM 门禁降级为评审清单 + 定向 lint；S9→T3 脱敏覆盖 `StoreWarning.detail`。a–e 核查与复核一致：b 成立；a 代码层成立、零痕迹不成立；c 不成立，已由双通道修正；d/e 部分成立，已由只读变体与分级 fsync 修正。

---

- 方案依据：`docs/audit/project-audit-2027-01-01.md`（2027-01-01，基线 `e85a91d`）。
- 状态：设计稿（已按独立评审复核修订，见第 9 节），待第 6 节决议后按第 5 节阶段落地。
