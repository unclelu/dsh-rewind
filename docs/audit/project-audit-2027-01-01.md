# 项目全面审计报告（2027-01-01）

> 审计对象：`D:\code\dsh-plugin\dsh-rewind`（dsh-rewind 二开版），基线 HEAD `e85a91d`，分支 `main`。
> 审计类型：常规安全与正确性审计 + 结构完整性审计 + bug 检查。
> 方法：三路并行只读代码审计（结构完整性 / 宿主与 checkpoint store / engine 与 client），根代理对高危与关键发现逐条抽查复核（含 Node `fs.rm` 符号链接行为实测）；基线 `npm run check` 全量通过。
> 本文为时点审计快照（history 性质），不是常驻文档；后续修复状态以代码与 CHANGELOG 为准。

## 1. 执行摘要

整体状态良好：无交付阻断级问题，全部测试与构建检查通过（`npm run check` exit=0，含 tarball 打包校验）。
共确认高危 2 项、中危 11 项、低危与信息项 20 余项（原评中危 17 项，其中 6 项经独立复核下调为低危，见附录 C）。高危集中在两处：

1. **HS-H1** checkpoint store 的过期清理 `pruneStale` 对 store 根目录下任意过期子目录无所有权校验即递归强删；
2. **EC-H1** `both` 模式回退非原子：marker 先落盘、文件后提交，文件提交抛未分类错误时结论已写入而文件未还原，且无恢复路径。

结构面无高危，但 Rust 时代残留三处中危：发布流程文档与实际 workflow 自相矛盾、benchmark 复现链断裂、原生平台矩阵在纯 TS 后继续空转（详见第 2 节）。

## 2. 结构完整性审计

核对范围：`git ls-files` 全量清单与 `AGENTS.md`、`docs/architecture.md`、`docs/README.md` 三层索引逐项对照；全部 `*.md` 相对链接（93 个）与 backtick 路径引用（267 个唯一项）存在性检查；TODO/FIXME 与注释代码扫描；`scripts/` 8 个脚本的引用映射；`package.json` peer/dev 声明与实际 import 三方对照；locale 键集合递归拍平对照；store v4 fixture 哈希实算；CI workflow 与 CONTRIBUTING 命令一致性。

### 2.1 中危

#### ST-M1 发布流程文档与 workflow 自相矛盾（确证）

- 证据：`CONTRIBUTING.md:75` 称推送 `v<version>` tag 后 CI 自动以 Sigstore provenance 发布；`docs/release/release.md:13` 称本地 publish 需要 `native/prebuilds/`（该目录不存在，实测 `Test-Path native` 为假），`:17-18`、`:61` 称 CI 发布自动带 provenance。
- 矛盾：`.github/workflows/publish.yml:18-21` 明确注释本 fork 从不在 tag push 时发布，`publish.yml:26-27` 触发仅 `workflow_dispatch`，无 tag 触发；且注释指出 trusted publisher 配置仍指向原上游仓。
- 影响：完全按 CONTRIBUTING/release.md 操作不会触发任何发布，属于「照文档操作必失败」的确定性不一致。高置信度。
- 建议：二选一统一口径——若保留手动 dispatch 模式，改 CONTRIBUTING.md:75 与 release.md:13、17-18、61 为手动触发说明并删除 native/prebuilds 前置条件；若要恢复 tag 发布，改 publish.yml 触发器并同步 npm trusted publisher 配置。

#### ST-M2 benchmark 复现链断裂且叙事过时（确证）

- 证据：`docs/benchmarks/rust-store.md:1-6` 为 Rust v0.29 对比，`:71` 称 v3 格式不变，`:88-93` 给复现步骤，`:100-102` 要求 native addon 已构建；`docs/benchmarks/store.mjs:174-175` 无 `lib/native` 直接抛错；而 `scripts/build.mjs:57-58` 清空 `lib/` 后 `:65-115` 只产 `lib/index.js`、`lib/client.js`、`lib/types/`，不再产 `lib/native`。
- 影响：按文档复现必败；全文仍是 Rust/v3 叙事，与现纯 TS v4（`README.md:26`、`docs/format.md:49` 的 `store: 4`）矛盾，属过时文档。
- 建议：给该文加过时横幅并标注「历史归档，勿据此复现」，或按纯 TS v4 重跑一轮 benchmark 后更新。

#### ST-M3 原生平台矩阵在纯 TS 后继续空转（确证）

- 证据：`platforms.json:2-29` 仍定义 4 个平台 artifact（`:6,12` `libdsh_rewind_store.so`、`:17,22` `.dylib`、`:27` `dsh_rewind_store.dll`，含 manylinux 容器 `:5,11`）；`README.md:26-27` 明示 native/store 与 cargo 已删、无 per-platform binaries；`scripts/platforms.mjs:1` 自称 native platform matrix，其 `currentTarget()`（`:22-28`）全仓仅定义无调用（rg 实测为死导出，仅 `build.mjs:29` 导入同文件的 `ROOT`）；`.github/workflows/ci.yml:32,65` 运行 `verify-ci-platforms.mjs` 校验该矩阵，`:57-70` 的 platform job 在各平台重复 `npm ci/build/test/verify:host`。
- 影响：纯 TS 后无原生产物可验，属无意义 CI 成本与误导性残留；运行时无害，故评中危而非高危。
- 建议：退役 `platforms.json` 矩阵与 platform job（或改为单一平台 job）；`platforms.mjs` 仅保留仍被引用的 `ROOT` 导出并删除 `currentTarget`。

### 2.2 低危与信息项

#### ST-L1 architecture.md 脚本清单过时（确证，低）

`docs/architecture.md:58-61` 只列 build.mjs、verify-ci-platforms.mjs、verify-host.mjs、session-decode/encode.mjs，缺实际存在且被引用的 `scripts/changelog-extract.mjs`（publish.yml:115、tests/changelog-extract.test.ts）、`scripts/platforms.mjs`（build.mjs:29 导入 ROOT）、`scripts/verify-preview-assets.mjs`（package.json:70、preview-assets.yml:24）。同文件 src 模块清单经逐个 basename 核对 37 个源文件均有命中，无缺项。

#### ST-L2 依赖卫生：peer 声明零 import（需人确认，低）

`@deepseek-ai/dsh-client-connection` 在 package.json:79（peer）、:99（optional meta）、:152（devDep），但 src/scripts 中零 import（rg 实测），仅 tests/package-layout.test.ts:220,250 字符串冻结集提及；package.json:56-61 的 dsh.client.inject 亦未列它。可能是宿主基线模块的刻意声明，仓内无证据说明，删除前需确认宿主侧要求。

#### ST-L3 依赖卫生：6 个 devDep 零直接 import（需人确认，低）

`@deepseek-ai/dsh-attachment`（package.json:150）、`dsh-client-commands`（:151）、`dsh-client-store`（:154）、`dsh-error`（:164）、`dsh-scope`（:169）、`dsh-typert-protocol`（:180）在 src/scripts/tests 中零 import，仅 package-layout.test.ts 字符串命中；该测试 :241-243 注释称 client-store 因类型引用保留，其余可能为同类传递类型依赖（tsc 解析其他包 .d.ts 需要），仓内无法证伪，不宜直接删，列为需维护者确认。

#### ST-L4 类型/运行时 import 不在 peer 面（确证事实，影响低）

src 对 `@deepseek-ai/dsh-agent`（engine.ts:15、index.ts:28，均为 import type）、`dsh-api-session-controller`（client/index.ts:15 等 6 文件，type-only）、`dsh-client-ui-session`（client/index.ts:28 空 type import）及 react（action.tsx:16 等 5 文件值 import）、react-dom（pending-mount.tsx:17 createPortal）有 import，但 peerDependencies 无此 5 项（react/react-dom 仅 devDeps package.json:187-188）；生成的 lib/types/*.d.ts 确实引用它们。运行时安全有代码证据：build.mjs:72 宿主侧外部化 `@deepseek-ai/*`、:84-91 client 外部化 react/react-dom/primitives 由宿主提供，package-layout.test.ts:215-217 注明该设计有意为之。不判 bug，仅记录 npm 类型消费者面不完整。

#### ST-L5 screenshots.json 不在 files 白名单（可疑，低）

`screenshots.json:1-6` 列 4 张 assets/screenshots/*.png（文件实存且被 git 跟踪；另有 add-plugin.png、plugin-setting.png 被 README.md:65,98 使用但不在清单内）；package.json:42-50 的 files 仅含 assets/icon.svg，不含 screenshots.json 与 assets/screenshots/**。若市场侧从 npm tarball 读取截图清单将缺失；若从 GitHub 仓读取则无影响，仓内无证据判定，须人核对宿主约定。

#### ST-L6 索引小漂移（确证，低）

（1）`docs/README.md:9-26` 索引未收录 docs/superpowers/ 四文件、docs/preview.svg、docs/preview.zh.svg、docs/benchmarks/store.mjs（本报告落档时已补 audit/ 一行）。（2）AGENTS.md:15-32 布局概览未列 src/engine.ts、src/marker.ts、src/store-warnings.ts（architecture.md 有列且经核对齐全，概览省略可接受，仅记录）。

#### ST-L7 测试文件级映射缺口（确证，低）

以 tests 内对 src 路径的直接 import 串实测：`src/client/errors.ts`、`src/client/icon.tsx`、`src/marker.ts`、`src/store/contract.ts`、`src/store/store.ts` 无直接 import 的测试文件（后两者经 store/index.ts 门面被 checkpoint-store/engine-contract 等间接覆盖，符合「只经门面」的设计）。其余 32 个源文件均有至少一个直接 import 的测试文件。仅文件级结论，未做分支级覆盖分析（仓内未配置 coverage，这本身是一项可观测性缺口，见第 5 节）。

### 2.3 已核对一致（通过项）

- 链接：全部 md 相对链接 93 个，broken=0（根代理与独立复核方各自脚本复测一致；93 为本报告落盘后口径，审计前基线为 91）；backtick 路径引用 43 项缺失经分类均为非缺陷：harness-reference.md 约 19 项是上游宿主仓路径（该文 :5-6 已注明）、superpowers 历史快照中的已删路径、contracts 示例占位、README 中已移除 native/store 的叙述。
- TODO/FIXME/XXX/HACK/@deprecated：src/scripts/tests/docs（排除 CHANGELOG）仅 1 命中（superpowers 计划文 TODO(task-7)）；src 与 scripts 零命中，无注释掉的整段代码。
- format.md 经核对已是纯 TS v4（:3-8、:49），无 Rust v3 漂移。
- 版本一致性：engines.dsh（package.json:25）`>=0.4.0-rc.1 <0.5.0-0` 与各 peer 及 CHANGELOG 顶部声明一致；devDeps 全钉 0.4.1-alpha.1 与 CHANGELOG 对齐记录自洽；无 dependencies 字段，与 build 外部化策略一致。
- 交付物：name 与 cordis.patch.yml 一致；main/types/exports 指向的 lib/ 实物存在；lib/index.js 仅外部 import `@deepseek-ai/*` 与 node 内置，与 build.mjs 产物定义一致（未重跑构建验证新鲜度，但基线 check 已重构建并通过）。
- locale：8 个 locale/*.json 均为 meta.title/description/detail 三键，与 en.json 集合完全一致、无空值。
- fixture：tests/fixtures/store-v4 两 blob 实算 SHA-256 与文件名全等，大小与 manifest 记录一致。

## 3. 宿主与 checkpoint store 审计

范围：`src/index.ts` 路由、 `src/store/*`（store.ts/fs.ts/manifest.ts/contract.ts/index.ts）、 `src/snapshot-cleanup.ts`、 `src/store-warnings.ts`、 `scripts/build.mjs` 的产物边界。

### 3.1 高危

#### HS-H1 pruneStale 无所有权校验递归删除 store 根下任意过期目录（确证，根代理复核）

- 证据：`src/store/store.ts:445-465` 遍历根目录条目，`lstat` 确认目录后以 `dirSizeAndLastActive` 算出目录内最新 mtime，`lastActiveMs < cutoff` 即 `removePathForce(dir, true)` 递归强删；全程没有校验该目录是否确实是本插件的会话目录（不读 meta.json、不验 format/store 版本、无所有权标记）。仅 `.tmp` 后缀条目跳过（:446）；`keepName` 只保护当前活跃会话一个目录（:457）。
- 触发条件：store 根目录下存在任意非本插件目录且其内文件 mtime 全部早于清理保留窗（默认天数）时，自动清理或手动 prune 即递归删除。根目录默认是插件私有目录，故现实触发面为「根目录被误指到共享/已有数据的目录」或「第三方在根内放置目录」；一旦触发，删除不可恢复（无回收站、无确认）。
- 对照：per-session 的 `forgetMissingSessions`（:476-492）只在删除后清内存状态；读路径 `assertUsable` 对格式不符的会话是 fail-closed 拒载的，唯独 prune 删除路径不做任何格式门禁，不对称。
- 建议：删除前要求目录含合法 `meta.json` 且 `store` 版本在支持范围（例如 v4），否则跳过并计数告警；同时给 prune 报告增加 skippedForeign 计数便于诊断。

### 3.2 中危

> 注：HS-M3、HS-M4、HS-M5、HS-M6 经独立复核下调为低危（见附录 C），仍保留本节便于与原评对照，标题已逐项标注。

#### HS-M1 会话子目录与 store 根的符号链接未钉住（部分确证，根代理实测更正后成立）

- 证据：`sessionDirIsLink`（store.ts:518-525）与 `runExclusive`（:533-550）只检查会话目录本身是不是链接；store 根路径、`blobs/<xx>` 分片子目录、`staging` 子目录均为普通拼接路径，后续 capture/restore/GC 扫描不复查。`runExclusive` 上方注释（:527-532）声称「no code path reads, writes or deletes through a link planted at `<root>/<sessionId>`」——表述范围仅限会话目录本身，与实现一致；但读者易误以为整棵子树都被钉住。
- 根代理实测更正：Node `fs.rm({recursive:true})` 在 Windows 上用 junction 实测不跟随子目录链接（目标目录文件完好），且 `dirSizeAndLastActive`（fs.ts:267-296）基于 lstat 不下钻链接目录，故 prune 路径的删除跟随风险不成立，原报告「GC 会跟随删除」一项降级撤销。成立的风险是反向：capture/restore 经 `blobs/` 子目录的写入会跟随链接写到根外，读取损坏/替换的 blob 时没有位置钉住，属纵深防御缺口（前提是攻击者已有 store 根写权限，与会话目录链接威胁模型同级）。
- 建议：对根目录与 blobs/staging 做一次性 lstat 钉住（记录 realpath 并在每次 op 前复核），或把注释改为明确只保证会话目录层级。

#### HS-M2 blob 内容完整性不回验：同尺寸损坏静默恢复（确证，根代理复核后精确化）

- 证据：恢复计划 `blobOk` 仅比对尺寸（store.ts:1100-1101），`hashFile` 调用（:1110、:1136）校验的是 live 工作区文件与 manifest 记录的哈希是否一致，从不回验 blob 文件自身字节；`store.ts:1162` 复制后只再比尺寸。故 blob 被同尺寸改写（磁盘静默损坏、外部误改）时，恢复会静默写回损坏内容，无任何告警。
- 影响面：内容寻址命名（blob 文件名即 sha256 前缀）本可低成本复验——恢复复制流式算哈希后比对文件名即可，代价约一次读。
- 建议：restore 复制时流式复验哈希，不符即把该行降为 failed 并报告。

#### HS-M3 capture/restore 的 lstat 检查与按路径 copy 间存在符号链接 TOCTOU（低危，独立复核下调）

- 证据：capture 侧先 lstat 判定源文件类型再以路径 `copyWithHash`（fs.ts）；restore 侧 `isUnsafeTarget`（store.ts:1122）与复制之间同样是路径级操作。检查与使用之间若源/目标路径被替换为链接，copy 会跟随（fs.ts 的 copy 实现以 `createReadStream`/`createWriteStream` 按路径打开）。
- 说明：这是经典的 check-then-use 窗口，利用前提是本地攻击者能实时改动工作区文件，威胁模型下概率低；但与「父目录符号链接位置 pin」已有加固（fs.ts 注释与 checkpoint-restore 测试）不在同一层级，值得在报告中如实登记。
- 建议：源侧打开后用句柄 stat 复核（fs.open + fstat），目标侧维持现有独占创建语义。
- 复核下调说明：restore 侧现有缓解强于原评——`copyExclusive`（fs.ts:362-372）先删目标临时名再 EXCL 拷贝，`applyRestore` 以 rename 替换目标条目本身，最终组件链接不被跟随，残余仅父目录在计划后被替换（计划期有 `parentStillMatches`，store.ts:1118）；且 docs/security-model.md 已直述「A link swapped in after the check is not re-checked」、capture 跟随路径属已接受残余风险。故降为低危，capture 侧窗口登记保留。

#### HS-M4 原子写全程无 fsync，断电/OS 崩溃一致性缺口（确证，低危，复核下调）

- 证据：`atomicWriteJson`（fs.ts:248-264）为临时文件 + rename，无 `fsync`/目录 fsync（fs.ts:5 注释直写 no fsync，全仓 rg fsync 仅此一处）；blob 落盘 rename 同样无同步。断电或 OS 崩溃时 rename 可能只持久化了目录项而内容未落盘，manifest 可能指向半写 blob。（原稿含「进程被杀」亦可致不一致——进程死亡不丢操作系统已缓冲数据，该表述高估影响面，经复核更正，严重度下调。）
- 缓解现状：半写 blob 在恢复时多因尺寸不符被报 failed（叠加 HS-M2 同尺寸场景则无声）；Windows 上 rename 覆盖重试逻辑（:254-263）处理的是 EPERM 瞬态，与持久性无关。
- 建议：在 rename 前对文件句柄 fsync（可配置或在 manifest 提交点做一次批量 sync），预算可接受。

#### HS-M5 全局 prune 链与 per-session 链漂移、forgetMissingSessions 无锁（低危，复核下调）

- 证据：`pruneStale` 走独立的 `pruneChain`（store.ts:422）串行化全局删除，但 `forgetMissingSessions`（:476-492）在同一流程末尾无锁遍历 `this.sessions` 并直接改状态/删除 Map 条目，不走 per-session 链。
- 复核更正：原稿「`.tmp` 跳过导致 lastActive 低估」子断言经复核证伪——`dirSizeAndLastActive`（fs.ts:267-296）跳过 .tmp 文件名的同时仍计各目录自身 mtime（:279），临时文件创建会更新父目录 mtime，活跃信号并未丢失；且 docs/superpowers/plans/2026-12-24-pure-ts-checkpoint-store.md:256 明载该全局链为 spec 已接受竞态。残余仅 forgetMissingSessions 无锁改 Map 一项，触发需 prune 与 capture 精确交错，降为低危登记。
- 建议：forgetMissingSessions 并入 per-session 链或在 prune 前统一取快照。

#### HS-M6 manifest 绝对路径即能力、无 workspace 约束（设计登记，低危）

- 证据：manifest 行记录绝对工作区路径，restore 按记录路径写回（store.ts 计划阶段对每个 path 做 parentStillMatches/isUnsafeTarget 检查，:1118-1122）。若 manifest 被外部篡改，路径检查只能拦链接与父目录漂移，拦不住「合法路径但不属本工作区」的写入。
- 说明：这属于「store 数据可信」前提的设计选择。复核更正：docs/security-model.md 已直述该前提（non-goal 明写不防同 OS 用户篡改、store 文件用进程默认权限、宿主用户视为可信，并有 Restores name only recorded paths），原稿「文档未见直述」不成立。故本项仅保留能力事实登记，降为低危。

#### HS-M7 单条坏 checkpoint 或 meta 损坏即整库 discarding，无抢救路径（设计登记）

- 证据：`assertUsable`/加载链对 meta 版本不符、manifest 损坏等情况整库置 unavailable（fail-closed，符合既定策略），但无「跳过坏条目、抢救其余 checkpoint」的降级路径，用户面对的是整段历史文件回退能力丧失。
- 说明：fail-closed 本身正确；问题在可用性。建议至少在错误面区分「版本过新（需升级插件）」与「单条损坏（可跳过并告警）」两类，并把不可恢复原因写入诊断面。
- 复核补充（原稿表述过宽，两处例外）：store 版本过新分支（meta.store 大于 CURRENT）只置 unavailableVersion 并告警 store-too-new，不 discard（store.ts:615-619）；另有按 session.messageIds 过滤孤儿 checkpoint 的局部抢救（store.ts:652-656）。核心结论（解析全有全无、无坏条目跳过路径，中危保留）不变。

#### HS-M8 自动清理门闩：首次触发即消耗，配置后启用同 mount 内不重查（确证）

- 证据：门闩本体在调用方 `src/index.ts:640-641`——`gate.checked=true` 在 `runAutoCleanupCheck` 之前置位，故 enabled=false / 读配置失败都会消耗门闩，同 mount 内开开关不重查（index.ts:704 每 mount 新 gate；触发点 :755、:839）。被调方 `snapshot-cleanup.ts:74-96` 本身无门闩：:86-90 读失败/disabled 直接返回，:91 abort 检查后 :92 prune。另 prune 执行中 abort 不停止已有测试明示（tests/snapshot-cleanup.test.ts:106）。（门闩定位原稿系于 snapshot-cleanup.ts:92 一带不精确，经复核更正，行为结论不变。）
- 影响：用户预期「开启开关即清理」落空；属行为与直觉的偏差而非数据风险。
- 建议：门闩只在 enabled 且成功读到 policy 后消耗；开关翻转时发事件重置门闩。

### 3.3 低危与信息项

- **HS-L1 pruneStale 接受任意正分数 maxAgeDays**（store.ts:419-421 仅查 finite 且 >0）。经核查，入口 index.ts:118 以 schemastery（index.ts:34 导入，原稿误称 zod）`step(1).min(1)` 约束配置，复核方实测 1.5 被拒（expected number multiple of 1），fraction 实际不可达；仅 store 公开 API 层不设限。信息项。
- **HS-L2 固定恢复临时名会删除同名既存用户文件**（restore 临时名确定性构造后先删再写）：工作区恰有同名文件时会被覆盖删除，概率低、影响局部。建议临时名加随机后缀并独占创建。
- **HS-L3 mtime 记录后从不恢复**：manifest 记录 mtimeMs，若干路径用它做未变更判定（store.ts:817、1130-1131），但 restore 写回后不回设 mtime，构建系统等按 mtime 判断的工具可能多一次重编。纯体验项。
- **HS-L4 readStoreVersion/exists 绕过链接检查**：轻量探测路径未走 sessionDirIsLink，仅 lstat 存在性。探测本身无写放大，登记备查。复核补充：`readStoreVersion`（store.ts:191-205）在 src 无生产调用方，仅 tests 使用，实际风险低于登记。
- **HS-L5 planLocked 缺 blob 路径先无上限 hash 后查超限**：复核精确化——超限判定（store.ts:1126-1129）在 blobOk 路径上先于 :1136 的 hashFile，仅 blobOk=false 分支（:1105-1110）在任何超限检查前就哈希活文件。半成立，低危不变；建议先判尺寸再算哈希。
- **HS-L6 failed[] 原始错误消息透传契约调用方**（store.ts:1115、1138 的 message 含系统错误文本，经 index.ts:502-512 原样透传）：与正文脱敏策略（固定文案）不一致，属信息泄漏面（本地插件场景危害低，但与既定脱敏姿态矛盾）。
- **HS-L7 build.mjs 烟测仅文本扫描**：构建脚本对产物只做字符串断言、未真正动态 import `lib/index.js`，产物级运行时错误（如顶层引用未定义）要到 verify:host 才暴露。建议在 check 链加一次 `node -e import(lib/index.js)` 冒烟。

## 4. engine 与 client 审计

范围：`src/engine.ts`、`src/rewind.ts`、`src/marker.ts`、 `src/index.ts` 路由与 http 契约、 `src/client/*` 全部（`styles.ts` 仅确认行数未逐行审）。

### 4.1 高危

#### EC-H1 both 模式非原子：marker 先落、文件后提交，中途失败无恢复路径（确证，根代理复核）

- 证据：`src/engine.ts:373-380` 先 `session.append` marker（surface replace 已在日志中生效），`:383` 才 `await commitFiles`。`commitFiles`/restoreAfter 抛未分类错误（IO 等，非 unknown-version/no-checkpoint 的正常 failed 通道）时，marker 已落盘、文件未还原、整体回 `internal`；客户端收到失败不 refill；用户重试同一 headSeq 时因 head 已含 marker 在 `:332-335` 撞 `head-changed`；且不存在「补做文件提交」的恢复入口，文件状态与对话状态永久错位，直到用户手动处理工作区。
- 测试缺口：`syncFiles`/`commitFiles` 在 tests 中 0 命中，marker 已写而 files 失败的场景无覆盖。
- 建议：两条路线任一——（a）先 commitFiles 成功再 append marker，失败时对话无痕迹可直接重试；（b）把失败降级为结构化部分成功（marker 已落则返回 conversation 已回退 + files failed 明细并允许单独重试文件）。路线 (a) 需评估 commitFiles 是否依赖 marker 存在（当前顺序注释未说明）；推进前先补一条 both 模式中途失败的集成测试锁定预期语义。

### 4.2 中危

> 注：EC-M2、EC-M6 经独立复核下调为低危（见附录 C），仍保留本节便于与原评对照，标题已逐项标注。

#### EC-M1 提交成功后同步观察（syncFiles）抛错把成功翻成 500（确证，根代理复核）

- 证据：`src/index.ts:492-496` commit 成功返回后，`:497` 在 guard（:516-524）内 `await deps.syncFiles(...)`，该 await 无独立 try；`ctx.emit` 抛错即被 guard 转 `internal` 返回客户端，但提交本身已完成。客户端视角是失败（不 refill、照 EC-H1 路径重试撞 head-changed），服务端视角是已回退。
- 建议：syncFiles 失败只记日志不翻转结果（观察失败不应改写已提交事实），或把它降级为响应中的附带告警字段。根代理置信度高（代码事实），触发概率取决于 emit 实现，判中。

#### EC-M2 idle 检查至 append 之间存在窗口且 head 不复查（低危，独立复核下调）

- 证据：`engine.ts:360` 检查 idle 直到 `:369` fresh `readLog` 之间有 cancel + `waitForAgentIdle` 等待；等待期间被接纳的新 user 消息会在 :369 之后被纳入新快照 plan 并被 shadow（代码注释 :367-368 说明了 tool result 追加的预期，该语义对「门被关后新入队的用户消息」同样成立，需确认是否符合产品意图）。窗口收窄后仍存：`:369 readLog` 到 `:373 append` 之间无 headSeq 复查，files 模式下（:346 检查后 `commitFiles` await）同类窗口存在——此时恰好启动的新 turn 持有工作区，文件提交可能与之争用。
- 建议：在 append 前复查 `session.seq` 未变（或以 plan 的 surfaceEnd 与当前 head 比对），变则以 head-changed 失败让客户端刷新重试。
- 复核下调说明：engine.ts:367-368 注释明示等待期追加的工具结果须入撤回集、pending steering 于 :372 有意丢弃，wait 期新到消息被纳入计划属设计意图而非缺陷；残余危害仅剩「wait 期已 durable 的用户消息被一并影子化」的窄边与 readLog 到 append 间无复查一事，降为低危。

#### EC-M3 客户端 8 秒超时与服务端无超时续跑不一致（确证）

- 证据：`src/client/host-api.ts:15` TIMEOUT=8000，:261/:293 以 `AbortSignal.timeout` 发起；非 abort 类失败返回 `internal` 并透传原始 message（:280/:312）；engine 侧无任何 signal/截止时间（grep=0）。restore/preview 超 8 秒时服务端可能最终成功而客户端已报 internal 且不 refill，重试撞 head-changed，用户感知为「点了没反应又回退不了」。
- 测试缺口：client-host-api 有超时路径测试，无「服务端超时后完成」场景。
- 建议：长操作（both/files restore）放宽客户端超时或改服务端确认查询（commit 后以 health/preview 对账）；至少把 timeout 失败与显式失败在 UI 上区分。

#### EC-M4 abort 信号仅在 await 边界前检查，长 await 中途不响应（确证代码）

- 证据：`src/index.ts:738` 取 abort 状态后 `:739 await loadSession` 无复查，:750 之后 `ensure/create`、:836 之后 stage/next/finishStaged 均无复查点；engine commit 全程无 signal，插件卸载后在飞提交会继续 append marker + restore 文件。
- 影响：卸载/关闭窗口的瞬间在途回退仍会写日志与工作区，用户不可见且不可控。概率低、后果有界，登记为中。
- 建议：在各 await 边界后检查 `signal.aborted` 并提前以内部失败退出（已在 inflight/planner 层面的写操作除外）。

#### EC-M5 preview 不是只读（确证）

- 证据：`engine.ts:291` previewFiles 无条件调用，`:411 ensureStoreSession` → `loadSession` 可触发 prune/GC 与状态加载，与 :281-282 注释「preview 只读」的语义矛盾；conversation-only 预览也被迫加载 store；且 `previewFiles` 仅吞 unknown-version（:409-429），其余加载错误直接拖垮整个 preview（本应只影响 files 段）。
- 建议：preview 的 files 段改为只查已加载状态（未加载则报告 files 不可用）或把加载失败降级为 preview 内的结构化提示，不拖垮 conversation 段。测试侧无「preview 不触发 load」的断言。

#### EC-M6 hidden 用 seq 区间而非 surface 成员集，与 engine 撤回集分歧（确证分歧，低危待端到端定性，复核下调）

- 证据：`src/client/hidden.ts:112-115` 以 `cut = target..marker` 的 seq 区间判定隐藏，`visibility.ts:341 deriveOne` 隐藏区间内所有 anchor；engine 的撤回集是 surface 成员计算（rewind.ts:175 `surface.slice`）。区间内非 surface 节点（如已被 compaction 影子化的 compact summary）会被 client 隐藏，与 replace 的 surface 语义不一致。
- 影响：rewind 越过 compaction 边界时，界面可见内容可能与服务端 surface 预期不一致（多隐或少隐）。置信度中，需人读 anchor 语义后定性（anchor 是「渲染行」粒度，成员集是「事件」粒度，映射关系本身需要一次专门核对）。登记为中危待定性项，建议补一条「跨 compaction 边界回退」的端到端可见性测试。
- 复核下调说明：区间为成员集超集的分歧在代码层确凿（hidden.ts:108-118、visibility.ts:359-360 对 rewind.ts:175），但 `deriveTurnProcess`（visibility.ts:363-385）对 Turn summary 有额外门控部分缓和，且 anchor 的真实呈现（Chat assembler 是否呈现非 surface 节点）单测层不可验、需端到端测试定性。严重度由中危待定下调为低危待定，登记保留，建议补「跨 compaction 边界回退」端到端可见性测试后重新定级。

### 4.3 低危

- **EC-L1 preview 的 headSeq 滞后**：`engine.ts:295` headSeq 在 `previewFiles` await（:291）后才由 `session.seq-1` 计算，返回 head 可能新于计划快照（:289）。commit 会重 plan 故不影响正确性，仅预览数字与快照不一致。
- **EC-L2 负 seq/headSeq 落 404/409 而非 400**：`index.ts:441` seq 仅验 safe-integer，负数 → 404 target-missing；:486 headSeq 负数 → 409 head-changed。`targetEventOf` 守卫完整（engine.ts:395-406），属语义错误码问题。另 `seqOfUserMessage`（engine.ts:149-156，index.ts:449）不验 source.kind，marker/注入消息 id 可解析后才在下游被拒、文案误导。测试：targetEventOf/seqOfUserMessage 直接覆盖 0 命中，content-type 校验覆盖较好（25 命中）。
- **EC-L3 错误码对客户端不可区分**：`src/client/errors.ts:12-19` 把 target-missing/session-not-found/bad-request 全部落到通用 `internal` 文案；error 四键实位于 `src/client/locales.ts:28-31`（原稿误引 `locale/en.json:28-31`，该文件只有 meta 三键共 7 行，经复核更正）。叠加 engine.ts:257-266 planOf 把 not-on-surface 全映射 target-missing，陈旧候选点击只见「回退未能完成」。建议给可区分的失败补 locale 键。
- **EC-L4 marker-node start 可抛错**：`marker-node.ts:115-118` 在缺 event/源为空时 throw，与 match 的形状假设冲突；assembler 若以不同形状调用可致整会话 build 失败（SEAM 注释 :126-131 自承）。`hidden.ts:87-90 hasRewindMarker` 仅看 data.rewind 对象存在，畸形数据时节点被隐藏但 cut 不成立（:112-114），影子行反而可见。测试对 start 调用形状未确认。
- **EC-L5 popover 纵向不 clamp**：`popover.ts:299` 测高、:301-304 side 锁定、:308 top 无上下限（水平有 clamp :309-311），内容加载后高度变化或滚动后可溢出顶部。测试以开关/焦点为主。
- **EC-L6 popover renderImpactStep 异步裸写 DOM**：`popover.ts:195` 定义、:497 调用，await 后无 isConnected/popoverEl 复查，Esc 关闭后写已分离节点 + focus 无操作，闭包滞留至 8s 超时。基本无害。
- **EC-L7 二次挂载双包装与 tick 空转**：`mount.tsx:177-185` takeOver 每 mount 独立 taken map，二次 install 把已包装行当 official 再包一层 → 双按钮，路径在代码上成立；:188-196 tick register 后立即 dispose，ledger 若在 microtask 批处理则净零，属宿主语义、单测层不可验。正常卸载在先不触发；双挂载无测试。登记保留低危，触发条件未证。
- **EC-L8 pending 匹配在 host 重排/虚拟化时可能绑错**：`pending.ts:123-136` 以序号优先 + 附件计数/文本匹配，`pending-mount.tsx:97-111` 逐 root 配对；host 重排、虚拟化插入非 steering 行时，计数或文本相同可绑错 itemId → 撤错消息（文本不符时 fail-safe 丢按钮）。复核更正后半：deps（:280）确不含 root，但 :226-233 的 MutationObserver 回调有 isConnected 检测触发整体 refresh，content root 更换的窗口较原稿描述窄（检测依赖旧 root 上还有 mutation、新 root observer 需等下次 refresh）。宿主渲染序保证需人读，置信度低。
- **EC-L9 refill 三处弱点**：（a）Lexical 回退虚假成功——`rewind-flow.ts:72-78` execCommand 失败后仍 `textContent =` 并 return true，Lexical 可能下一帧覆盖，调用方以为成功（主路 facade.setDraft :108 优先，仅非 Chromium 回退）；（b）restoreImages 校验弱——`client/index.ts:288` 仅 `typeof number`（NaN 可过）、:313 `subagent===null` 严格判定与 inert 口径不一致、4 类 mediaType 之外仅 warn 日志后跳过（有日志但无用户提示，原稿「静默」表述已精确化）；（c）护栏读 DOM 文本而非 facade draft，瞬时不一致时可覆盖用户输入。fillComposer/restoreImages 基础覆盖存在，b/c 场景无覆盖。
- **EC-L10 retract 静默失败**：`retract.ts:53-63` 顺序删、首败即 break；:63-66 仅 refill 首目标，后续连带撤回内容不恢复（设计即整段撤回，信息项）；updateQueue 返回 !ok 仅记日志无提示且 popover 已先关，用户无感知（claimed 失败有 durable 行兜底）。主路径有 13 命中测试。
- **EC-L11 takeover 回调重入**：`command-takeover.ts:128-141` withdraw/dismiss 后才置 taken=true，回调重入 takeover 可内外双权限，外层 dispose 因 !taken（:147）早退致命令不恢复；`claim.ts:138-143` dispose 清 listeners 不 publish，快照短暂滞后。需异常回调，概率低；三套件有基础重入测试，此序未覆盖。
- **EC-L12 启动期降级粘性**：（a）`client/index.ts:186-194` settingsScope 一次失败即本 mount 永久 undefined 不再查，checkpointing 默认 true、readOwner 默认 auto，与设置卡注册（:362）另行再 get 可能不一致，settingsScope 测试 0 命中；（b）`readHostCommands`（:401-421）remote 未定义立即 undefined（:402）、三重试 250*attempt 耗尽（:411-416）后 `command-conflicts.ts:34-39` 保持 optimistic，host 已占名时仍显示本插件命令，readHostCommands 测试 0 命中；（c）`syncSession`（:424-430）仅取首个 mainView retained，多视图可能用错会话快照；无 retained 时（:427）不重置 current，留陈旧值。
- **EC-L13 性能与陈旧缓存**：（a）messageId 预览至少 2 次全量 readEvents（index.ts:449 + engine.ts:289）+ ensure 再全读（:159-165），candidates 全读（:351），visibility deriveAll O(N×cuts)（:329）；（b）hostCandidates 永不淘汰（:441-448），失败回 cached 陈旧候选 → target-missing → 通用 internal，onSelect 查无静默返回（:467-468），并发 fetch 无 generation 控制。长会话下可感知，列为低。

### 4.4 已核验正向项（无问题）

- single-flight 原子性正确：`engine.ts:327-330` has+add 同步相邻（targetEventOf 的 await 在 :326 不破原子性），finally :386-388 删除。
- `targetEventOf` 守卫完整（engine.ts:395-406，含 MAX_SAFE_INTEGER 边界）；candidates 经 `surface.has` 过滤（rewind.ts:130）；seq=0/最新/中段经 slice（:175）正确；已回退区间再回退 → not-on-surface（:165-170）纯函数层正确。
- `waitForAgentIdle` timer 清理正确（:193-208）；`discardBody` 仅 candidates 走 !ok 路径（host-api.ts:192、228-230），preview/commit 经 settle 消费响应体不泄漏连接。
- failure() 实体在 engine.ts:460-468、路由 guard 在 index.ts:516-524（原稿引用路径有误，经复核更正），固定文案脱敏，仅日志记原始错；files.failed[].message 原样透传，docs/contracts/store.md:61,79-80 仅述 per-file failure 记入 failed 且 store 不返回本地化文本，并未承诺脱敏（与 HS-L6 同源，信息级）。

## 5. 测试覆盖与验证状态

- 基线：审计前后 `npm run check` 均 exit=0（含类型检查、全量测试、构建、打包 tarball 校验，产物 `dsh-rewind-plugin-0.30.3.tgz`）。独立复核方另行全量跑 vitest：44 文件、472 passed / 8 skipped（仅跑测试子集，因 build 会改写 lib 与其只读约束冲突；全量 check 的 exit=0 由根代理基线运行背书）。
- 结构面：32/37 个源文件有直接 import 的测试文件；缺口见 ST-L7。仓内未配置 coverage 工具，本次未做分支级覆盖测量——这是本次审计的观测性缺口，建议后续引入 `vitest --coverage` 基线（contracts/compat 套件已存在但覆盖率未知）。
- 行为缺口（与前文发现对应，按优先级）：
  1. EC-H1：both 模式 marker 已写、files 提交失败的集成场景（syncFiles 在 tests 中 0 命中；commitFiles 字面有 3 行同名局部变量命中 engine-contract.test.ts:776-780，未调用引擎私有实现、无该场景覆盖——原稿「0 命中」字面不准，语义结论成立，经复核更正）。
  2. EC-M1：commit 成功后 syncFiles 抛错的响应语义。
  3. EC-M5：preview 不触发 store load 的断言。
  4. EC-M6：跨 compaction 边界回退的端到端可见性。
  5. HS-H1：pruneStale 跳过非 store 目录的用例（根内放置非本插件目录 + meta 不符）。
  6. HS-M2：同尺寸 blob 改写后 restore 应 failed 的用例。
  7. EC-L2/L12：负 seq 错误码、settingsScope/readHostCommands 的失败路径（两处测试 0 命中）。

## 6. 建议修复顺序

| 优先级 | 项 | 动作摘要 | 类型 |
| --- | --- | --- | --- |
| P0 | HS-H1 | pruneStale 删除前验 meta.json 所有权 | 代码 |
| P0 | EC-H1 | both 改为先 files 后 marker，或结构化部分成功 + 可重试 | 代码+测试 |
| P1 | EC-M1 | syncFiles 失败不翻转已提交结果 | 代码 |
| P1 | HS-M2 | restore 复制时流式复验 blob 哈希 | 代码 |
| P1 | EC-M5 | preview 只读化 / 加载失败降级 | 代码 |
| P1 | ST-M1 | 统一发布流程口径（CONTRIBUTING/release.md/publish.yml） | 文档 |
| P2 | EC-M3/EC-M4 | 超时对账、abort 检查点 | 代码 |
| P2 | HS-M1（HS-M3/HS-M4 已下调低危） | 根与子目录链接钉住；TOCTOU 与 fsync 登记备查 | 代码 |
| P2 | ST-M2/ST-M3 | benchmark 横幅或重跑；退役平台矩阵 | 文档+CI |
| P3 | HS-L*/EC-L*/ST-L* | 错误码语义、locale 键、临时名、索引补登 | 代码+文档 |

说明：P0/P1 为「可能造成数据错位或误删」的项，建议先于一切重构；ST-M1 为纯文档项但影响发布操作，建议顺手在下一次发布前完成。

## 附录 A：检查范围与未覆盖项

结构审计未覆盖：md 内锚点（#…）目标存在性仅查路径部分；superpowers 历史计划文档中的行号断言未逐一复核（定性为归档语境）；未做 ts-prune 级全仓未引用导出排查（仅 scripts 深查 + src 抽样，`currentTarget` 一项已确证）；未运行 coverage；harness-reference 的跨仓路径未联网逐一验证上游现存；运行时/宿主集成功能行为不在结构审计范围。

宿主/store 审计未覆盖：manifest codec 的畸形输入全集（仅抽查 store.ts/fs.ts 主路径）；Windows 保留名（CON/AUX 等）在路径拼接各层的全量核查；进程级崩溃注入未实测（HS-M4 为代码确证而非故障注入）。

engine/client 审计未覆盖：`src/client/styles.ts` 仅确认行数（254 行）未逐行审；Lexical 回退的真实浏览器行为、host 对 marker start 的 assembler 调用形状、pending 的渲染序保证等需真机/人读复核（见 EC-M6、EC-L4、EC-L8）。

## 附录 B：复核记录

- HS-H1、HS-M1（部分）、HS-M2、ST-M1：根代理直接读码复核，其中 HS-M1 的「rm 跟随链接」子项经 Node + Junction 实测不成立，已在正文中更正，原「GC 跟随删除」结论撤销。
- HS-L1：根代理核查 index.ts:118 zod 约束后由低危降为信息项。
- EC-H1、EC-M1：根代理读 engine.ts:320-392 与 index.ts:485-524 原码复核确认。
- EC-M2：按原码修正窗口描述（等待期消息的纳入是 :367-368 注释载明的预期语义，残余窗口收窄至 readLog→append 与 files 模式检查→提交两处）。
- 链接总检：根代理独立脚本复测全部 md 相对链接，结果 ALL LINKS OK，与结构审计结论一致。
- 基线测试：`npm run check` exit=0（审计开始时执行）。
- 独立复核（2027-01-01，子代理只读复核，未跑 npm run check，仅自跑 vitest 472 passed）：65 项中 CONFIRMED 50、PARTIAL 15、REFUTED 0；附录 C 为据此修订的逐项记录。

## 附录 C：独立复核结论与本报告修订记录

复核方法：独立子代理在不知原审计过程的前提下，逐项阅读本报告后亲自读码/rg 计数/行为实测核对（仓库只读，未修改任何文件；TEMP 目录内做 Node fs 与 schemastery 行为实测；自跑 vitest 全量 44 文件、472 passed / 8 skipped）。共核 65 项，结果 CONFIRMED 50、PARTIAL 15、REFUTED 0（另有 2 处字面子断言被证伪，折入对应项的 PARTIAL）。

- **严重度下调 6 项（M 降 L，报告已逐项标注）**：HS-M3（restore 侧 EXCL+rename 缓解与 security-model 已登记残余）、HS-M4（进程被杀不丢已缓冲数据，仅断电/OS 崩溃成立）、HS-M5（.tmp 子断言证伪且全局链为 spec 已接受竞态）、HS-M6（security-model 已直述可信前提）、EC-M2（wait 期纳入新消息为注释载明设计意图）、EC-M6（分歧确凿但影响需端到端测试定性）。两高危 HS-H1、EC-H1 与结构面 ST-M1/M2/M3 均 CONFIRMED，严重度不变。
- **证伪的子断言 2 处（已在正文中更正）**：HS-M5「.tmp 跳过低估 lastActive」不成立（目录自身 mtime 仍计入，fs.ts:279）；第 5 节「commitFiles 在 tests 中 0 命中」字面不成立（engine-contract.test.ts:776-780 的同名局部变量），语义结论（无 both 失败集成场景）成立。
- **引用/定位更正（已在正文中改正）**：HS-M8 门闩位置（index.ts:640-641 而非 snapshot-cleanup.ts:92）、HS-L1 的 schemastery（非 zod）、EC-L3 四键位置（src/client/locales.ts:28-31 而非 locale/en.json）、4.4 节 failure() 实体位置（engine.ts:460-468）、EC-L8 后半窗口收窄（isConnected 检测存在）、EC-L9(b) 丢图有 warn 日志、HS-L5 半成立的精确化、HS-M7 两处例外（版本过新不 discard、孤儿 checkpoint 局部抢救）、链接计数口径（审计后 93 / 基线 91）。
- **仍待真机或宿主源码定性（UNVERIFIABLE 折入项）**：EC-M6 的 anchor 呈现、EC-L7 的 ledger 批处理语义、EC-L8 的 host 渲染序保证；`npm run check` 全量 exit=0 未由复核方执行（build 改写 lib 与只读约束冲突），以其 vitest 全量通过与根代理基线运行互证。

---

- 审计执行：2027-01-01，基线 HEAD `e85a91d`。
- 本文为只读审计产出，不含修复提交；修复批次、回归测试补强另行安排（见第 6 节建议顺序）。
- 行号以基线 HEAD 为准；修复合入后行号将漂移，正文中以提交哈希定位为准。
