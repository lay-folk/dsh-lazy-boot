# dsh-lazy-boot

DSH（DeepSeek Harness）的**按体积分阶段启动器**：体积超过阈值的插件不在启动时挂载，
而是等窗口已经出来之后，再分四个 stage 逐个补上。

A **size-based staged boot** plugin for DSH: plugins bigger than a threshold are kept out of
startup and mounted in four stages after the window is already on screen.

```
不加 lazy-boot                 加 lazy-boot
────────────────               ────────────────
[ 全部插件 init ]  →           [ 轻插件 init ] → 窗口出现
       ↓                              ↓
   窗口出现                  stage1 → 2 → 3 → 4（窗口已经可用）
```

---

## 它解决什么问题 / Why

DSH 启动时会把 profile 里所有插件一次性 `init()` 完，再渲染窗口。插件一多，那些
**体积大、启动瞬间又不需要**的插件会把开窗时间一起拖长。

`dsh-lazy-boot` 把「什么时候挂载」从**启动阶段**挪到**窗口出现之后**：先由 home 级
`cordis.patch.yml` 里的一条 `!!js` 表达式把它们声明成 `disabled`，再由本插件在合适的
时机把 `disabled` 翻回 `false` 并 `init()`。

**失败即是回退**：本插件不生效（没装 / 删了 home patch）时，`disabled:` 表达式里的 stage
变量停在 `0`，那些插件就是不加载——DSH 照样正常启动，只是它们不会自动起来。
所以它没有「装坏了打不开」的风险面。

---

## 怎么决定谁该延迟：按体积

v5 不再维护任何硬编码名单。每次启动，插件自己扫一遍 profile 的 `node_modules`，
把**体积 ≥ 阈值**（默认 `1024` KB）且声明了 `dsh` 字段的包挑出来，自动写进
`cordis.patch.yml` 的一个 managed 区块里。

```
SIZE scanned=3 cached=12 threshold=1024KB picked=1 :: dsh-ops=1552K
```

被挑中的插件下一次启动就生效。**不需要手工维护清单**：装了新插件、它够大，下次启动自动纳入；
卸载了，行自动消失。

### 为什么是体积，以及它的代价

体积是**粗略代理指标，不是因果指标**。我在本机 16 个插件上同时量了包体积和冷 import 耗时，
皮尔逊相关系数 **r = 0.265** —— 弱相关，两个反例很刺眼：

| 包 | 体积 | 冷 import |
| --- | --- | --- |
| `@tt-a1i/archify-dsh` | 19.9 MB | **2 ms** |
| `@xmanrui/dsh-im` | 17.8 MB | **816 ms** |

体积差 10%，耗时差 400 倍。所以：**体积只能挑出「大概率重」的候选，选错了也只是白等几秒，
不会白挑一个真正轻的插件**。真实加载耗时才是好指标，但它需要额外测量（独立子进程
`import()`），本项目按使用者要求选择了体积这条更简单的路。

阈值可配（见「配置」）：插件普遍很大就把阈值调高，普遍很小就调低。

---

## 工作原理 / How it works

### 触发时机

`apply()` 注册两条触发路径，先到先跑，`started` 保证整轮只执行一次：

| 触发 | 时机 | 说明 |
| --- | --- | --- |
| `webserver/index-inject` | 首次向页面注入 index（≈窗口开始加载） | 主路径 |
| `setTimeout(…, 20000)` | 20 秒 fallback | index 注入事件没来时兜底 |

触发后先 `sleep(1500)` 让主线程喘口气，再进入 `pass()`。

### 分阶段挂载

```js
globalThis[Symbol.for('dsh.lazy-boot.stage')] = stage
globalThis.__DSH_LAZY_STAGE__ = stage   // patch 里的 !!js 表达式读这个
```

`disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < N` 在 patch 求值那一刻读一次，
所以只要在 `entry.init()` 之前把 `entry.options.disabled` 改成 `false` 再显式 `init()`，
就能把这一行挂上去：

```js
for (const entry of pick(id)) {
  if (entry.fiber) continue
  entry.options.disabled = false   // 只改内存里的 entry.options
  await entry.init()
}
```

- **不写回任何文件**：`cordis.patch.yml` 一个字节都没动，下次启动依然按 stage 延迟；
- **不经过 HMR**，没有 `runExclusive` 嵌套（见下）。

### 为什么绝不用 `ctx.hmr.reconcileProfile()`（v1 的死因）

v1 用 HMR 去重放 patch，这条路是错的：HMR 把热重载放在 `runExclusive` 事务里，
而事务的 `AsyncLocalStorage` 会一并泄漏进 `apply()` 里注册的 `setTimeout` 回调。
结果是之后每次 `runExclusive` 都抛 `HMR transactions cannot be nested`
—— 全部 stage 失败、插件永远挂不上，而且日志里看不出根因。

### 名单发现

不在哪一行写死名单，而是取两个集合的交集：

```
home patch 里带 __DSH_LAZY_STAGE__ 的行  ∩  加载器里此刻确实存在的 entry
```

三态判定：

| 状态 | 含义 | 动作 |
| --- | --- | --- |
| `ON` | `entry.fiber` 已存在 | 跳过 |
| `off` | entry 存在但没挂上 | 挂它 |
| `MISSING` | 加载器里根本没这个 entry | **永久移除，永不重试** |

`MISSING` 与 `off` 必须分开：v2 把它们混为一谈，拿一个不存在的 id 判定「还没挂上」，
于是每次启动都白等 15 秒重试一遍。

### id 匹配

单实例 profile 里 entry id 形如 `dsh-ops`，嵌套 include 里形如 `include:dsh-ops`。
`pick(id)` 只比最后一段，两种布局都能命中；同名多个 entry 会全部挂载。

挑选时是反过来的：先按 `entry.options.name` 归到包名，再看这个包的体积。
**一个包可以有多个 entry** —— `billion-context` 同时注册了 `bili-native` 与
`bili-compaction-gate`，`@gavinc-cn/touchstone-dsh` 同时注册了主入口与 `/autocommit`。
所以包名到 entry 是**一对多**的映射，同一包的每个 entry 都会被写进区块；
只写最后一个的话，大包就等于延迟了一半（那一半照样在启动时加载）。

### 自动维护 patch

只在 `MANAGED_BEGIN` / `MANAGED_END` 两行哨兵之间写，区块外一个字节都不碰。
三条硬约束：

1. **已经有手动声明的 id 绝不重复写**。同一个 `- id:` 在 patch 里出现两次时，
   后一条会覆盖前一条（含你手写的 `config`），等于自动逻辑把人写的东西抹掉。
2. **手动声明成延迟的 id 也不重写** —— 它的 stage 由你决定，不由体积决定。
3. **禁用优先于延迟**：profile patch 里写死 `disabled: true` 的 id 一律不挂载，
   哪怕 home 层声明了 stage。managed 区块里的 id 会自动移除；手写行只跳过、不代改
   （避免抹掉人写的东西）。

内容没变就不写文件，避免无谓的 file watch 抖动。
一个可接管条目都没有、且区块本来就不存在时，**连空区块也不写** —— 否则每次启动都会
给一个干净的 patch 塞一段空注释并触发一次 watch。

### 卸载残留清理

已卸载插件常把数据留在 `$DSH_HOME` 下（如 `decay-memory/`、`rollover/`）。
本插件扫一眼顶层目录，找出「不像已装插件的数据目录」，**移进回收站**：

```
$DSH_HOME/storages/lazy-boot-trash/<时间戳>/
```

**不是 `rm`。** 误判的代价不对称：多留一份垃圾只是占地方，误删是数据丢失。
要真删就去删那个目录。以下一律不动：

- `CORE_DIRS` 里的 DSH 自身目录（`storages` / `sessions` / `profiles` / …）；
- **profile 目录本身**（按 `realpath` 单独比对——误删 profile 等于抹掉全部配置）；
- 名字能对上任何已装插件的目录；
- 里面装着已装插件子目录的容器目录。

`cleanResidue: false` 可改成只报告不移动。

---

## 安装 / Install

本插件是**普通 Host 插件**（`package.json` 里没有 `dsh.bundle.patch`），分两步。

**第一步：装包**

```bash
dsh plugin --profile desktop add github:lay-folk/dsh-lazy-boot
# 或本机开发
dsh plugin --profile desktop add link:E:/DSH/dsh-lazy-boot
```

它不能走 `plugin_manager` 的 `install_bundle` —— 那条路径要求包声明 `dsh.bundle`，
本插件没有 bundle patch，会以 `not-bundle` 拒绝。这是设计选择，不是缺陷。

**第二步：把 lazy-boot 自己插进 home patch**

```yaml
- insert:
    - id: lazy-boot
      name: dsh-lazy-boot
```

**没有这一步插件不会做任何事。** 延迟哪些插件不用你写——managed 区块会自己生成。

---

## 配置 / Config

`apply(ctx, config)` 读取四个键：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `thresholdKb` | `1024` | 体积 ≥ 这个值才延迟。调到 `0` 等于延迟全部，调到很大等于全不延迟 |
| `stage` | `4` | 延迟到第几个 stage 挂载 |
| `autoPatch` | `true` | 是否自动维护 managed 区块。关掉就只按已有 patch 行挂载，不再挑选 |
| `cleanResidue` | `true` | `false` = 只报告残留目录，不移动 |

在 home 层 `cordis.patch.yml` 里给 lazy-boot 那一项加 `config`：

```yaml
- insert:
    - id: lazy-boot
      name: dsh-lazy-boot
      config:
        thresholdKb: 2048
```

### stage 节奏

| Stage | 等待 | 内容 |
| --- | --- | --- |
| 1 | 立即 | 最大的一批里最靠前的 |
| 2 | +2500 ms | |
| 3 | +3000 ms | |
| 4 | +2000 ms | 其余（默认目标段） |

从触发算起 stage4 约在 **9 秒**后完成（1.5 + 2.5 + 3 + 2）。窗口在这之前早已可交互。

---

## 日志 / Log

`$DSH_HOME/storages/lazy-boot.log`：

```
[2026-12-03T03:56:23.466Z] up=11.38 PLAN s4:dsh-ops
[2026-12-03T03:56:23.471Z] up=11.38 SIZE scanned=0 cached=12 total=12 threshold=1024KB picked=1 :: dsh-ops=1552K
[2026-12-03T03:56:25.481Z] up=13.39 DONE :: dsh-ops:ON
```

| 行 | 含义 |
| --- | --- |
| `APPLIED stage=0 (v5)` | 插件已加载，尚未计时 |
| `TRIGGER via index-inject` / `via fallback` | 哪条触发路径生效 |
| `PLAN s<N>:<id> …` | 本轮要挂载谁、挂到第几段 |
| `SIZE scanned= cached= total= threshold= picked=` | 体积扫描结果（`cached` 是用缓存跳过的；同一包多个 entry 会各占一条 `picked`） |
| `SIZE manual (不接管) :: …` | 够大但你手动声明过，不改它 |
| `SKIP <id>=already-on` | 本来就已挂载 |
| `SKIP <id>=user-disabled` | 你在 profile patch / 插件市场里禁用了它，跳过不挂载 |
| `MISSING <id> (entry 不存在 → 从名单移除，永不重试)` | 幻影 id，永久剔除 |
| `MOUNT <id> THROW <msg>` | 该插件 `init()` 抛错（已吞掉，不影响其它） |
| `CTX inactive … → 中止本轮挂载` | profile 热重载把插件树重建了，旧 ctx 已失效；本轮安静收手，剩余插件等下次启动（不会再崩 host） |
| `ABORT <msg>` | 兜底捕获到的其它异常，只进日志，不逃成 rejection |
| `RETRY pending …` | 还有 `off` 的，15 秒后补挂 |
| `RESIDUE none` / `RESIDUE moved <dir> …` | 残留扫描结果 |
| `PATCH created/updated managed block` | 自动区块有变化，下次启动生效 |
| `PATCH unchanged` | 内容一致，没写文件 |
| `PATCH untouched (无可接管条目，且不存在 managed 区块)` | 没有可延迟的插件，也就不去创建空区块 |
| `DONE :: <id>:ON …` | 全部结束，行尾是最终状态表 |

---

## 验证 / Verify

1. 重启 DSH，窗口应比原来更快出现（重插件还没挂）。
2. 约 10 秒后看日志最后一行 `DONE :: …`，被挑中的 id 都是 `:ON`。
3. 看 `SIZE` 行：`picked` 的数字与 patch 区块里的条目数应一致。
4. 反向验证：删掉 home `cordis.patch.yml` 里的 managed 区块后重启，
   那些插件应该**一个都不自动加载** —— 说明确实是本方案在延迟，而不是它们本来就快。

---

## 卸载 / 回退

**删掉 home 的 `cordis.patch.yml` 并重启即恢复原状**，不需要卸载包本体。
想单独放行某个插件：把 managed 区块里它那两行删掉（或把它挪到区块外手动声明）。
在市场里禁用某个插件同样有效：挂载时会被跳过（`SKIP …=user-disabled`），managed 区块里的行下次启动自动移除。
要彻底移除再 `dsh plugin --profile desktop remove dsh-lazy-boot`。

---

## 已知限制 / Limitations

- **体积是弱相关代理，不是耗时**（r=0.265）。挑大不挑小，已按使用者选择固定下来。
- **依赖 `entry.options.disabled` / `entry.fiber` / `entry.init()` 是稳定接口**：
  直接操作 loader entry，跨大版本升级 DSH 后应重新验证。
- **stage 号是全局单值**：同一时刻无法让两个 stage 同时生效。
- **一次只跑一轮**：`started` 保证不重排，改了配置要重启 DSH。
- **20 秒 fallback** 意味着纯 CLI（无 Web UI）场景下延迟挂载会晚 20 秒才开始。
- **managed 区块会被覆盖**：手改区块内的行，下次启动就被重写。要手写请写在区块外。
- **热重载窗口内不挂载**：装/卸插件、改 patch 会触发 profile 重载并重建 entry 树，
  旧 ctx 随即失效（`inactive context`）。此时本轮 stage 直接中止、只记日志——
  DSH host 把未处理的 rejection 当 fatal 错误（exit 1），所以绝不能让它抛出去。
  被中止的 stage-4 插件下次启动时照常挂载。
- **扫描有预算**：`SCAN` 上限 4000 文件 / 96 MB / 单包 25 ms / 总计 2000 ms，
  超预算的包按已扫到的部分计体积（偏小），宁可能漏挑也不拖慢启动。
- **符号链接包也算**：`link:` 与 pnpm 软链安装的插件正常参与扫描。
- **包名靠 `entry.options.name` 反查**：不是每个 entry 的 moduleName 都与包名一致
  （`windows-mcp-bridge` 的 moduleName 是 `@deepseek-ai/dsh-mcp-client`），
  查不到包名的 entry 不会被自动接管，需要手动写进 patch。

---

## 目录结构 / Layout

```text
dsh-lazy-boot/
├── index.js      # 全部逻辑（单文件，约 800 行）
├── package.json
└── README.md
```

无 `lib/`、无构建步骤、无第三方依赖，只用 `node:fs` 与 `node:path`。

---

## 兼容性 / Compatibility

- 在 **DSH Desktop 0.2.x** 上开发与验证。
- 纯 ESM，只用 `node:fs` / `node:path`。
- 需要加载器提供 `ctx.loader.entries()` 与 `entry.options` / `entry.fiber` / `entry.init()`。
- `DSH_HOME` 决定日志与 patch 位置；未设置时用进程当前目录。

---

## 许可 / License

MIT
