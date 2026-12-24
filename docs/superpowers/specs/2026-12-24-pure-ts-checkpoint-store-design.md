# 纯 TypeScript 检查点存储设计（替换 Rust 原生核）

- 日期：2026-12-24
- 状态：待用户审批（含 §8 的设计者决定，待否决）
- 范围：`native/store/`（Rust，2438 行）替换为纯 TS 实现；新磁盘格式 v4
- 关联：Timeline `ts-store-design` / `ts-store-plan`；既有契约文档 `docs/contracts/store.md`、格式文档 `docs/format.md`

## 1. 背景与动机

插件的检查点存储目前由 Rust Node-API 核（`native/store/`：store.rs 1559 行 +
fs.rs 383 行 + format.rs 263 行 + lib.rs 233 行）实现，经 `src/store/rust.ts`
的 JS 壳加载。宿主通过 `src/store/index.ts` 门面调用，其中宿主代码实际使用
10 个方法（isLoaded / loadSession / createCheckpoints / stageFirstTouch /
commitFirstTouch / discardFirstTouch / abandonCurrent / preview / restoreAfter /
pruneStale）；`exists` / `captureFirstTouch` / `readStoreVersion` 宿主零调用
（仅壳自引与测试）。除 `isLoaded`（同步布尔）外全部已是 Promise，调用点
（`src/engine.ts`、`src/index.ts`、`src/snapshot-cleanup.ts`）全部已 `await`，
替换不改宿主调用形态。

维持 Rust 的实际成本：

- 构建需要 cargo，并为 5 个平台预构建原生模块；fresh clone 无 addon 时
  `SnapshotStore` 静默降级（`available=false`，方法返回空结果），`npm run check`
  无法在无 cargo 的环境跑完；
- 同步 napi 调用在捕获/恢复期间整段阻塞宿主事件循环；
- v3 格式里相当部分校验代码在处理跨语言对齐（JS `JSON.parse` 数字
  语义、UTF-16 id 消毒、serde 数字序列化），在 TS 里天然不存在。

本 fork 已与上游脱节（见 AGENTS.md 的迭代驱动兼容策略），**不要求读取
现存量 v3 存储数据**。这一条决定了选型：

## 2. 方案比较

- **方案 A：纯 TS 等价实现，兼容 v3 格式。** 唯一价值是存量数据可读；
  在不需要兼容的前提下，它等于把 Rust 格式（含路径版本链命名
  `<hash>@v<N>` 及其 GC 规则）用 TS 重新实现一遍，历史包袱完整保留。
  **不选。**
- **方案 B：纯 TS 新格式（v4），内容寻址。** blob 以 sha256 内容命名，
  去重与 GC 退化为集合运算；删掉跨语言对齐代码；全异步 IO。
  **采纳。** 代价：旧检查点目录作废（由版本门承接，见 §4.5）。
- **方案 C：保留 Rust，本机安装 cargo。** 零改动，但二开仍需 Rust
  工具链，与"不用 Rust"的目标相悖。**不选。**

## 3. 目标 / 非目标 / 反目标

目标：

1. 纯 TS 存储实现（新格式 v4，内容寻址 blob），删除 `native/` 与构建链
   的全部原生环节。
2. `SnapshotStore` 对外签名与语义保持不变，已知例外仅两类：
   (a) 删除 available 降级面（§4.6）；(b) `Checkpoint` 类型形状变化
   （§4.1）。宿主引擎与客户端逻辑零改动（`src/index.ts` 的 available
   分支除外）。
3. 安全不变量不回退：temp+rename 原子写、路径规范化与符号链接守卫、
   恢复时的 parent 位置钉、单文件大小上限、每会话串行化。
4. `npm run check` 在无 cargo 的环境可完整跑通。测试验收口径：**语义
   断言保留、落盘断言按 v4 重写**——深依赖 v3 落盘布局的六个测试文件
   （checkpoint-store / checkpoint-restore / lifecycle-roundtrip /
   store-boundary / store-fixture / package-layout）需改写夹具与落盘
   断言，其余门面测试原样通过（见 §4.8）。

非目标：不做 v3→v4 数据迁移工具；不做跨会话 blob 共享（blob 存放在
会话目录内，GC 简单；跨会话去重收益低且会让 prune 复杂化）。

反目标：不保留双实现或运行时开关；不在 TS 里复刻 v3 的命名规则与
跨语言校验 quirks。

## 4. 设计

### 4.1 模块结构

保持现有分层，只换实现文件：

- `src/store/contract.ts` — 类型与错误 vocabulary。格式相关变更：
  `FileState.blob` 由 `<hash>@v<N>` 文件名改为 64 位小写 sha256 hex
  （或 `null`）；`FileState` 增设可选内部字段 `mtimeMs`（§4.3 stat
  快速路径用，manifest 自有字段）；`Checkpoint` 不再含 `store` 字段，
  改为 manifest 条目形状 `{messageId, time, files}`（版本在 manifest
  顶层，见 §4.2），同步更新 contract 注释与 `src/store/index.ts` 的
  再导出说明。`StoreWarningCode` 枚举、`DEFAULT_MAX_FILE_BYTES`、
  `UnknownStoreVersionError` 全部不变。
- `src/store/index.ts` — 门面不变，仅把 `SnapshotStore` 的来源从
  `./rust.ts` 改为新实现文件。宿主侧无感。
- 新实现拆三份（文件名 builder 可调，职责边界固定）：
  - **store 引擎**：`SnapshotStore` 类、每会话串行化、全部 13 个方法
    的语义（移植自 store.rs，以测试预期为准）。
  - **manifest 编解码**：v4 meta/manifest 的解析、结构校验与序列化。
    TS 侧做结构检查（绝对路径——含拒绝 Windows drive-relative 路径——
    hex64 blob 名、store/sessionFormat 为正安全整数、time 有限非负、
    v 正整数、size 仅 blob 非 null 时存在、mode ≤ 0o7777），数值域
    与现行 `parse_meta`/`parse_checkpoint`/`parse_file_state` 对齐，
    但不复刻 JS-数字语义对齐代码本身。
  - **fs 原语**：原子写（临时文件 + rename）、realpath 与 Windows
    verbatim 前缀（`\\?\`）处理、词法路径规范化、最近存在祖先、
    符号链接目标判定（lstat）、位置钉（parent realpath）计算、
    流式拷贝 + 边拷边哈希、目录体积统计（递归、跳过 `.tmp` 条目、
    lstat 长度累加、错误静默）、`remove_file_force`（删 symlink 本身、
    ENOENT 容忍）与递归删除、UTF-8 字节序比较（load 排序、preview
    结果排序用）、硬链接不可跟踪判定（nlink==1；Windows 下 Node
    `lstat().nlink` 的填充须实测后决定是否需等价手段）、Windows
    mode 映射（仅 readonly 两值；chmod 只设 readonly）与拷贝时源
    权限复制（流式管道下以行 mode 为准，手造行 mode 缺失时的行为
    与现行对齐）。

删除：`src/store/rust.ts`、`native/` 整树。

### 4.2 磁盘布局（v4）

```
<root>/<safeSessionId>/
  meta.json          { "store": 4, "sessionFormat": <num> }
  manifest.json      { "store": 4, "checkpoints": [ { messageId, time, files: { <absPath>: FileState } } ] }
  blobs/<sha[0..2]>/<sha256>
  staging/<token>    first-touch 暂存副本，commit 后转入 blobs/
```

- `safeSessionId` 规则与现行一致：每个非法 UTF-16 码元替换为 `_`
  （不删除字符，如 `a/b`→`a_b`、单个汉字→`__`）；结果为空、`.`、`..`
  时回退 `session`。
- 单文件 `manifest.json` 取代现行 meta + 每消息一文件的布局（meta
  仍保留独立文件，见下）。memo：单个 manifest 在"100 检查点 × 全部
  跟踪路径行"时并非天然小，有跟踪大量路径的工作区须实测其回写成本
  （§5）；时间单调性由 store 引擎维护 `max(now, last+1)` 并在 load 后
  从 manifest 恢复 `last_time`，条目排序键为 time（tiebreak 见 §6）。
- `meta.json` 保留独立文件：`readStoreVersion` 直读它（不查内存状态、
  不入会话链，与现行一致）。
- blob 目录按 sha 前两字符分片，避免单目录文件数膨胀。
- pruneStale **不读 meta**：活跃时间与体积来自全树递归统计（见 §4.1
  fs 原语）；`forget_missing_sessions` 等价行为保留（被删会话移出
  内存、loaded 置 false）。
- 单 manifest 的失败语义：create 批次先在内存快照 order/current，
  manifest 写失败时内存态回滚、不落部分状态；`current` 在写入成功前
  不置位（对齐现行 store.rs:800-845 与 checkpoint-store 测试预期）。

### 4.3 关键语义映射（Rust → TS）

- **写版本 / 去重**：现行 `write_version` + `same_file_bytes`（把新旧
  两份逐字节比对）改为"流式拷贝到 blobs 临时文件并计算 sha256 →
  目标 blob 已存在则丢弃临时文件，否则 rename 入库"。去重判定变成
  一次存在性检查，且跨路径、跨版本回退的内容复用同样命中（现行做不到）。
- **stat 快速路径（与现行 `content_unchanged` 等价，不降级）**：
  逐行记录 `mtimeMs`；判定式 = live 的 size 等于行 size 且
  `live.mtimeMs <= 行.mtimeMs`（行 mtimeMs 缺失则不走捷径）→ 复用旧行，
  但**刷新 mode 与 parent**（对齐现行 store.rs:704-708）。未走捷径时
  拷贝+哈希，以哈希比对旧 blob 决定是否新增版本行。不存在 / 不可
  跟踪 / 超限 / 无 pin / 拷贝失败各分支的"保持旧行或新 null 行"语义
  与现行 recheck_row 逐项对齐（以测试为准，不在此复述）。
- **首触 staging（token 细化）**：`stageFirstTouch` 在拷贝时同步计算
  哈希，token 在内存映射 `{path, hash, size, mode, parent, checkpointRef}`。
  语义要点（对齐 store.rs:894-1129 与 checkpoint-store 测试）：
  - 同路径已 staged 时**复用原暂存行**（二次 stage 不重拷变更后内容，
    仍用首次 preimage），新 token 指向同一暂存行；
  - `commitFirstTouch` 按 token 的 checkpointRef 定位写入对象：即使
    该 checkpoint 已非 current 仍写入；已被 trim 则清理并返回
    `recorded:false`；
  - `discardFirstTouch` 按引用计数删除 staging 文件（仍有其他 token
    引用时不删；等价于现行 cleanup_orphan_blob 查 staged 引用）；
  - stage 时文件不存在：只有行记录、无 staging 文件；
  - commit 把 staging 文件 rename 进 blob 槽位（同一存储根内 rename
    不跨卷）并生成行；GC 保留集必须含内存 staged 引用（§4.4）。
  - stage 仅在存在 current checkpoint 时有效（load 后 current=None，
    再 load 的会话 stage 必 `staged:false` 直到下次 create；
    `captureFirstTouch` 同理）。
- **`captureFirstTouch`**：宿主未使用（仅 stage/commit 路径在用），
  但保留方法与现行语义（直接拷贝入库并记录；TS 侧单槽两步在一个链
  槽内完成，避免现行两次取锁在同步 napi 下的原子性在 await 下丢失）。
- **捕获上限**：拷贝中累计字节超 `maxFileBytes` 即 abort 丢弃临时
  文件并记 oversized（比现行"拷贝前查上限、拷贝中可超限入库"更严，
  为有意收紧，§8）。
- **preview / restore 规划（对齐 `plan_locked`，store.rs:1143-1403）**：
  迭代对象是 **latest 检查点的 files 键集**；每路径行解析 = 目标行，
  或目标之后首个含该路径的行（first_row_after）。守卫检查顺序：
  parent 位置钉 → unsafe（symlink 目标）→ oversized；blob 源文件
  缺失/尺寸不符走 **`failed[]`**（不是 skipped/missing；missing 仅
  用于无任何行，近乎不可达）。结果排序：preview 双排序（UTF-8 字节
  序）；restore 的 skipped 不重排、apply 失败追加在尾（顺序细节以
  测试为准）。"live 与目标 blob 内容相同"判定：size+mtimeMs 捷径
  未命中时流式哈希 live 比对 row.blob（不做逐字节双读比对）。
- **restore 写入**：先 `remove_file_force` 删 temp 本身（不跟随其中
  可能存在的 symlink）再以独占方式写 temp（禁止用默认覆写的
  `copyFile` 直接对 temp 落笔）；写后校验 size（blob 尺寸不符记
  failed，与现行一致；不额外验内容哈希，§8）；rename 覆盖目标，
  失败且目标只读时 chmod 加写后重试（移植现行 store.rs:1430-1439）；
  最后按行 mode chmod。拷贝策略：先试 `COPYFILE_FICLONE`（reflink）
  后备普通 copyFile（恢复路径无哈希需求）。
- **串行化**：每会话一把 Promise 链（`Map<sessionId, Promise>`），
  替代 Rust 的三把 Mutex。细则：
  - 链上操作的异常 **reject 给调用方**，仅保证续链不毒化（不得吞错
    ——测试预期多处 rejects）；
  - `loadSession` 的"已加载早退（!force）"判定**必须在链槽内**做，
    否则并发 ensure 会重置 current 把首触静默丢弃；
  - `createCheckpoints` 空 batch 在 assert_usable 之前早退空结果
    （现行顺序）；
  - `discardFirstTouch` / `abandonCurrent` 不做 assert_usable（未
    加载/too-new 亦可清理，宿主 catch 依赖 abandon 不抛）；
  - `exists`（签名无 sessionId）与 `readStoreVersion` 直读 fs、
    不入会话链（与现行一致；exists 非 ENOENT 错误抛错）；
  - `isLoaded` 同步读内存集合，load 完成时置位（too-new 时亦置位，
    见 §4.5）。
- **原子写**：不做 fsync（与现行一致）；Windows 下 Node `fs.rename`
  覆盖已有文件（libuv MOVEFILE_REPLACE_EXISTING）的语义可依赖。
- **拷贝策略（捕获）**：需边拷边哈希，用 stream pipeline 一次通过。

### 4.4 加载、保留与 GC

- `loadSession(session, {force})` 语义细节（对齐 store.rs:309-561）：
  - 已加载且 !force → 链槽内直接返回；
  - force → 先 reset 内存态（order/current/unavailable/last_time/
    staged；**不清** stage_seq，token 计数跨 reload 单调）；
  - 会话目录 ENOENT → 静默空存储并置 loaded=true，不建目录；
  - meta IO 错误（不可读而非不存在）→ 抛错 fail-closed；meta 损坏/
    结构无效 → discard 分支（§4.5）；
  - load 后 current=None（见 §4.3 首触条）；
  - legacy 警告去重：进程内集合保证每会话只告一次 `legacy-data-ignored`
    （对齐现行 legacy_warned；宿主 agent/created 会 force load，
    不去重则每次重复告警）。
- trim 至保留上限（100）后在 load 时**立即回写 trim 后的 manifest**
  （若有变更），不懒回写——懒回写会让磁盘 manifest 在重启前引用已被
  GC 删除的 blob（§8）。
- GC 保留集 = manifest 引用 ∪ **内存 staged 引用**；触发点：load 与
  create/commit 之后（保留集含 staged）；另行清扫 `manifest.json.tmp`、
  `blobs/**/*.tmp`、`meta.json.tmp` 残留与 staging 孤儿（对齐现行
  store.rs:595-634 的 *.tmp 处理）。
- pruneStale：负/非有限 `maxAgeDays` 抛 `RangeError`；keepActiveId 经
  safeSessionId 与目录名比对；dryRun 不删；全局链与各会话链不互等
  （继承现行竞态，§6 明示）。

### 4.5 版本门全表（沿用现行分支语义，仅 3→4 与布局并入）

原则：警告码与 detail 语义、"load 不抛 / 操作抛"的时机全部与现行
一致（§8）。现行分流逐路映射如下：

| 磁盘状态 | 警告码 | 物理处置 | loaded | 抛错 |
|---|---|---|---|---|
| meta `store > 4` | `store-too-new` | 保留不动 | true（unavailable） | load 不抛；后续 store 操作经 assert_usable 抛 UnknownStoreVersionError |
| meta `store < 4`（含 v3） | `store-format-unsupported`（detail=版本号） | 删 meta.json+manifest.json+blobs/+staging/（不删会话目录本身） | true（空存储） | 否 |
| meta 缺失但有 v4 痕迹（manifest.json/blobs/staging） | `meta-missing` | 同上删除 | true | 否 |
| meta 损坏/结构无效（JSON 坏、字段缺失/类型错） | `meta-corrupt` | 同上删除 | true | 否 |
| meta 合法但 `sessionFormat` 与当前会话不符 | `session-format-mismatch`（detail="现行 vs 存储"） | 同上删除 | true | 否 |
| meta 合法 v4 但 manifest 缺失/损坏/结构无效 | `checkpoint-corrupt`（subject=`manifest.json`） | 删 manifest+blobs+staging，meta 保留 | true | 否 |
| 旧布局成员（数字目录/`store`/`format`/`rescue`/`.pending`/`journal-*`/`restore-journal-*`；v3 的 `checkpoints/`、`versions/` 不在此列） | `legacy-data-ignored` | 不删 legacy 成员；其余按无 meta 空存储 | true | 否 |
| meta IO 错误（不可读非不存在） | — | 不动 | false | 抛错 fail-closed |

关键点（防死锁）：所有 discard 分支必须物理删除旧 `meta.json`——
`ensure_meta` 的"meta 存在即不覆写"意味着保留旧 meta 会让版本门
永远把自己判为 <4、新 manifest 永不可读。v3 目录的 `checkpoints/`、
`versions/` 不属于 legacy 成员清单：v3 且 meta 完好走
`store-format-unsupported` 行并删除（meta+checkpoints+versions 物理
删除后 v4 布局自建）；meta 缺失而仅剩 v3 痕迹走 `meta-missing` 行。
create 时的 ensure 步骤在 meta 缺失时写当前版本 v4。

### 4.6 删除 available 降级面

- 删除 `SnapshotStore.available` / `unavailableReason` 字段与 rust.ts
  的 native-null 空结果分支。
- 删除 `src/index.ts` 中 `if (!store.available)` 的告警分支
  （store 恒可用）。引擎的 `noCheckpoint` 语义不变（"无检查点"≠
  "不可用"），客户端 `files.available` 是另一概念，不动。

### 4.7 构建链、CI 与文档变更

- 删除 `native/` 整树、`scripts/build-native.mjs`、
  `scripts/verify-native-prebuilds.mjs`；`scripts/build.mjs` 删除
  native staging 段（约 114–137 行及结尾日志的 native 计数）。
- `package.json`：删除 `build:native`、`verify:prebuilds`、
  `verify:native-format`、`verify:native-lint` 脚本；
  `check` 简化为 typecheck + build + test + verify:host + pack 干跑；
  `prepack` 简化为 build。`files` 字段不变（仍发布 `lib`）。
  版本号与 engines/peers 本次不动，发版动作另行处理。
- CI：`.github/workflows/ci.yml` 两处 rust-toolchain 引用与
  `publish.yml` 的 prepare/build-native 矩阵（整个原生发版流程）
  需**重构**而非删行：删 native 构建 job 后发版流水线只剩
  typecheck/build/test/pack，版本与 tag 逻辑保留。
- 文档同步：`docs/format.md` 改写为 v4 布局/校验/版本门/GC 语义
  （其 v3 章节含被测试引为规格名源的定义，须同步）；
  `docs/contracts/store.md` 更新格式细节；AGENTS.md 布局行去掉
  `native/store/` 与 `rust.ts` 描述、改为 TS 存储描述。
- `tests/package-layout.test.ts` 删除 native addon 断言段；
  `tests/store-fixture.test.ts` 改为 v4 fixture（由 TS 实现生成后
  录入），删除 `tests/fixtures/store-v3`。

### 4.8 测试策略

- 验收口径：语义断言保留、落盘断言按 v4 重写。须改写夹具/落盘断言
  的文件：checkpoint-store（v3 布局深断言、crash 残留 tmp 名、
  unavailable 降级 describe、版本门 detail 逐一断言需按 §4.5 表
  对齐——分支语义不变，仅布局名替换）、checkpoint-restore（删
  versions/ 前置、truncate 断言改指 blob）、lifecycle-roundtrip
  （读 checkpoints/*.json、目录 utimes 改指 manifest/blobs）、
  store-boundary（读 native 源文件改指 TS 实现）、store-fixture
  （§4.7）、package-layout（删 native 段）。其余门面测试原样通过。
- unavailable 降级相关用例（checkpoint-store 的 available=false
  describe、native 缺失返回空）随 §4.6 删除，改为恒可用断言。
- 新增：同内容异路径共享一份 blob；并发首触同一内容只落一份 blob；
  staging 孤儿在 load 时被清；v3 目录走 `store-format-unsupported`
  且旧 meta 被物理删除（防 §4.5 死锁的回归测试）；manifest 损坏走
  `checkpoint-corrupt` 不抛栈；store 级 pruneStale 测试（现仅有
  snapshot-cleanup 的 fake pruner 透传——RangeError/keepActive/
  dryRun/freedBytes/forget_missing/.tmp 跳过无回归网，本次补齐）。
- 验收门：`npm run check` 在本机（无 cargo）完整通过。

## 5. 性能要点

- 全异步 IO：捕获/恢复不再阻塞宿主事件循环（现行同步 napi 的主要
  结构性缺陷）。
- 哈希在拷贝的同一 pass 内完成（stream pipeline），无额外读遍；
  stat 快速路径（size+mtimeMs）进一步省去未变更文件的拷贝与哈希。
- 捕获上限仍为单文件 8MB 且拷贝中超限即 abort（§4.3），流式处理
  不缓冲整文件。
- manifest 回写成本：每次 create/commit 全量重写至多 100 份 dense
  清单。跟踪路径数数百量级内可接受；数千量级须实测（§6），若成为
  瓶颈的后备方案是按检查点分文件（写放大与单文件原子性二选一，
  本期不预设）。
- GC 为目录列举 + 集合差，blob 数受保留上限与首触量约束。

## 6. 风险与对策、Builder 裁量

风险：

- Windows 路径规范化（verbatim 前缀、大小写）与 realpath 语义差异：
  fs 原语逐项对照 fs.rs 实现。**files 键不做大小写折叠**（现行以
  原样字符串为键，仅 parent pin 经 realpath 取得磁盘大小写用于
  比较）；`nlink` 在 Windows 的填充语义须实测。
- 跨进程并发写同一存储根：现行亦仅进程内 Mutex，
  本设计明示单进程假设（等价现状）。同根双 SnapshotStore 实例无互锁
  （现行亦然，测试以顺序 reopen 使用）。
- safe-id 碰撞：异 sessionId sanitize 后可能映射同一目录（如 `a/b`
  与 `a_b`），现行与本设计同为两把独立会话链写同一 manifest，
  属继承缺陷，明示接受（会话 id 由宿主生成，实践中不碰撞）。
- Promise 链公平性/毒化：§4.3 已规定 reject 给调用方、续链不毒化、
  load 早退槽内判定。
- 在飞链操作跨 unload：store API 无 AbortSignal，插件 dispose 后
  已排队操作仍可能完成落盘；因原子写不产生中间态，接受此风险。
- prune 全局链与会话链不互等：继承现行竞态（prune 可能删正在写
  会话的 blob——现行 keepActiveId 豁免覆盖宿主主场景），明示接受。

Builder 裁量（不改变对外语义）：

- 实现文件拆分与命名（引擎 / manifest / fs 原语三份的边界固定，
  文件名可调）；如最终只需两份亦可。
- staging token 格式（须保证跨 reload 单调配合 stage_seq）、
  warning 的 detail 文本细节（code、subject 与 §4.5 表格语义不变）。
- 条目排序 tiebreak（time 相等时）：现行是 time+文件名；v4 无文件
  名，建议 manifest 中的写入顺序即次序、load 按数组序恢复并以
  messageId 字典序为 tiebreak——须与测试对齐后定，定后回写本文档。
  **已定（实现）**：load 按 `(time, safeFileId(messageId) UTF-8 字节序)`
  排序恢复顺序（`store.ts` loadLocked，含注释）；写入端 time 严格单调
  递增（`max(now, lastTime+1)`），tiebreak 仅防御手写/损坏 manifest。
  与上文「数组序」建议的差异：排序键显式化使截断 100 与 first-row-after
  不依赖数组物理顺序。
- `mtimeMs` 字段：本设计将其定为正式字段（§4.3 快速路径依赖），
  但 builder 若实测其引入的问题（如时间戳粒度误判）可在计划阶段
  提出改走纯哈希判定（§8 第 4 条）。

## 7. 明确不做

- v3→v4 数据迁移；双格式共存读取；跨会话 blob 共享。
- 宿主引擎、客户端、预览/恢复规划算法的任何行为变更。
- 版本号变更与 npm 发版（独立于本设计，见版本范围任务）。

## 8. 设计者决定（builder-check 评审后拍板，待用户否决）

以下为检查代理提出、由本设计拍板取舍的点，用户审批时可逐条否决：

1. **版本门沿用现行分支语义**（§4.5 全表），不合并为单一 legacy 码：
   12 个警告码全部保留，store<4 走 `store-format-unsupported`。
2. **load 对 too-new 不抛**：置 unavailable + 警告后正常返回，后续
   操作经 assert_usable 抛（保住"宿主引擎零改动"）。
3. **旧 meta 物理删除**：所有 discard 分支删旧 meta（防版本门自锁
   死锁）；旧目录本身不删。
4. **stat 快速路径逐行记 `mtimeMs`**（size 等且 live mtime ≤ 行
   mtime 时复用并刷新 mode/parent），而非纯哈希判定——保留现行
   性能行为；同尺寸同刻改内容的窗口风险与现行同类，接受。
5. **manifest 损坏整单弃** + 一条 `checkpoint-corrupt`
   （subject=`manifest.json`），不做逐条跳过清洗。
6. **trim 后 load 时立即回写** manifest（不懒回写）。
7. **捕获超限中途 abort**（比现行更严；现行拷贝中增长可超限入库）。
8. **restore 不验内容哈希**，仅 size 校验（与现行边界一致）。
9. **plan 的 live 相同判定**走 mtime 捷径 + 流式哈希，不做逐字节比。
