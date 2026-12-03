# dsh-lazy-boot

DSH（DeepSeek Harness）的**分阶段启动器**：把一批重型 / 非关键插件从「DSH 启动时挂载」
推迟到「窗口已经出来之后」再分阶段挂载，从而缩短开窗等待时间。

A **staged boot** plugin for DSH: defer heavy / non-critical plugins away from startup,
then mount them in four stages after the window is already on screen — so the first
paint is not blocked by plugins you do not need yet.

```
不加 lazy-boot           加 lazy-boot
────────────────         ────────────────
[ 全部插件 init ]  →     [ 核心插件 init ] → 窗口出现
       ↓                        ↓
   窗口出现            stage1 → stage2 → stage3 → stage4
                              （窗口已经可用，逐个补上）
```

---

## 它解决什么问题 / Why

DSH 启动时会把 profile 里所有插件一次性 `init()` 完毕，然后才渲染窗口。
插件一多，`windows-mcp-bridge`（拉 MCP 子进程）、`mnemon`（建记忆索引）、
`dsh-ops` / `superpowers-dsh` / `brooks-lint-skills` / `dsh-qa-skills` 这些**体积大、
但启动瞬间并不需要**的插件会把开窗时间一起拖长。

`dsh-lazy-boot` 把「什么时候挂载」这件事从**启动阶段**挪到**窗口出现之后**：
`cordis.patch.yml` 里先用一个 `!!js` 表达式把这些插件声明成 `disabled`，再由
`dsh-lazy-boot` 在合适的时机逐个把 `disabled` 翻回 `false` 并 `init()`。

**失败即是回退**：本插件不生效（没装 / 删了 home patch）时，所有 `disabled:` 表达式里的
stage 变量都停在 `0`，插件就是「不加载」——DSH 依旧正常启动，只是那些插件不会自动起来。
所以它本身没有「装坏了打不开」的风险面。

---

## 工作原理 / How it works

### 触发时机

`apply()` 里注册两条触发路径，先到先跑，`started` 标志保证整轮只执行一次：

| 触发 | 时机 | 说明 |
| --- | --- | --- |
| `webserver/index-inject` | 首次向 Web 页面注入 index 时（≈窗口开始加载） | 主路径 |
| `setTimeout(…, 20000)` | 20 秒 fallback | 万一 index 注入事件没来（无 Web UI、提前退出等） |

触发后再 `sleep(1500)` 让主线程先喘一口气，然后进入 `pass()`。

### 分阶段挂载

`pass()` 按 `PLAN` 逐段推进：先 `await sleep(step.wait)`，把 stage 号写进全局变量，
再把这一段里的每个 id 逐个 `mount()`。

```js
globalThis[Symbol.for('dsh.lazy-boot.stage')] = stage
globalThis.__DSH_LAZY_STAGE__ = stage   // patch 里的 !!js 表达式读的就是这个
```

`disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < N` 在 **patch 求值那一刻**读一次，
所以只要在 `entry.init()` 之前把 `entry.options.disabled` 改成 `false`，
再显式 `init()`，就能把这一行挂上去。

### v2 与 v1 的区别（重要）

v1 用的是 `ctx.hmr.reconcileProfile()` 去重放 patch。**这条路是错的**：

HMR 会把热重载放进 `runExclusive` 事务里执行，而事务的 `AsyncLocalStorage`
会一并泄漏进 `apply()` 里注册的 `setTimeout` 回调。结果是之后每一次 `runExclusive`
都抛 `HMR transactions cannot be nested` —— 所有 stage 全部失败，插件永远挂不上，
而且日志里看不出根因。

v2 改成**直接操作 loader entry**：

```js
for (const entry of pick(id)) {
  entry.options.disabled = false   // 只改内存里的 entry.options
  if (!entry.fiber) await entry.init()
}
```

- 不写回任何文件：`cordis.patch.yml` 一个字节都没动，**下次启动依然按 stage 延迟**；
- 不经过 HMR 事务，没有 `runExclusive` 嵌套与 `AsyncLocalStorage` 泄漏；
- 不依赖 profile 是否有 HMR，`inject: ['hmr', 'loader']` 里的 `hmr` 仅用于拿到加载器上下文。

### id 匹配

单实例 profile 里 entry id 形如 `cost-meter`，嵌套 include 里形如 `include:cost-meter`。
`pick(id)` 只比较最后一段：

```js
const base = own.slice(own.lastIndexOf(':') + 1)
```

所以同一个 PLAN 在扁平与嵌套两种 profile 布局下都能命中；同名多个 entry 会全部挂载。

### 容错

- `mount()` 里任何异常都只写日志、不抛出——某个插件坏了不会带走整段启动；
- `pass()` 跑完如果 `report()` 里还出现 `:off`（启动早期 entry 还没建好），
  等 15 秒再来一轮完整 `pass()`；
- 找不到 entry 记 `MOUNT <id> MISSING`，不会崩；
- 日志写入失败被 try/catch 吞掉，日志坏了不影响挂载本身。

---

## 安装 / Install

本插件是一个**普通 Host 插件**（`package.json` 里没有 `dsh.bundle.patch`）：
装包只负责把代码放进 profile 的 `node_modules`，**是否延迟、延迟到哪个 stage，
全部由你自己写的 home 级 `cordis.patch.yml` 决定**。所以安装分两步。

**第一步：装包**

```bash
# 从 GitHub
dsh plugin --profile desktop add github:lay-folk/dsh-lazy-boot

# 或本机开发（link 模式）
dsh plugin --profile desktop add link:E:/DSH/dsh-lazy-boot
```

也可以用 DSH 目录里的 pnpm 直接装。**注意：它不能走 `plugin_manager` 的 `install_bundle`**——
那条路径要求包声明 `dsh.bundle`，而本插件没有 bundle patch（见「目录结构」一节），
`install_bundle` 会以 `not-bundle` 拒绝。这属于设计选择，不是缺陷。

**第二步：写 home 级 patch**

见下一节。**没有这一步插件不会做任何事**——它被 `insert` 进配置树之后才会开始计时。

---

## 配置：home 级 patch / Home-level patch

在 DSH home 目录建 `cordis.patch.yml`（home 层，覆盖 profile 层）：

```yaml
# 1) 先把 lazy-boot 自己插进来
- insert:
    - id: lazy-boot
      name: dsh-lazy-boot

# 2) 再把要延迟的插件按 stage 声明为 disabled
- id: cost-meter
  disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < 1
- id: windows-mcp-bridge
  disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < 2
- id: mnemon
  disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < 3
- id: dsh-ops
  disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < 4
# …其余同 stage4 的插件都写 < 4
```

数字就是 stage 号：`< N` 表示「stage 还没推进到 N 时保持 disabled」。
stage 号只在启动过程中单调递增，`pass()` 结束后固定在 4。

> **patch 与 PLAN 必须对齐**：patch 决定「初始 disabled 状态」，`index.js` 里的 `PLAN`
> 决定「什么时候翻回 false」。两边 id 不一致时，patch 里多出来的插件会一直 disabled，
> `PLAN` 里多出来的 id 只会记一条 `MISSING`。

### 默认 PLAN

| Stage | 等待 | 插件 |
| --- | --- | --- |
| 1 | 立即（0 ms） | `cost-meter` |
| 2 | +2500 ms | `windows-mcp-bridge` |
| 3 | +3000 ms | `mnemon` |
| 4 | +2000 ms | `dsh-ops`、`dsh-market`、`superpowers-dsh`、`brooks-lint-skills`、`dsh-qa-skills`、`better-dsh-session-deletetool`、`dsh-rewind-plugin`、`windows-mcp-plugin` |

从触发算起，stage4 大约在 **9 秒**后完成（1.5 s 预备 + 2.5 + 3 + 2）。窗口在这之前早已可交互。

`PLAN` 是硬编码在 `index.js` 的 `PLAN` 常量里的——想换插件清单，改这里，同时改 patch。

---

## 日志 / Log

`$DSH_HOME/storages/lazy-boot.log`（`DSH_HOME` 未设时落在 `./storages/`），每行：

```
[2026-12-03T01:22:11.480Z] up=12.35 stage=1 done :: cost-meter:ON windows-mcp-bridge:off …
```

值得关注的几条：

| 行 | 含义 |
| --- | --- |
| `APPLIED stage=0 (v2)` | 插件被加载，尚未开始计时 |
| `TRIGGER via index-inject` / `via fallback` | 哪条触发路径生效 |
| `stage=N done :: …:ON\|off` | 该 stage 跑完的实时状态表 |
| `MOUNT <id> MISSING` | patch / PLAN 里写了，但加载器里没有这个 entry |
| `MOUNT <id> THROW <msg>` | 该插件 `init()` 抛错（已被吞掉，不影响其它插件） |
| `RETRY pending :: …` | 有插件没起来，15 秒后补挂 |
| `DONE :: …` | 全部流程结束，行尾就是最终状态表 |

`$DSH_HOME` 查看最终状态：

```bash
tail -n 5 "$DSH_HOME/storages/lazy-boot.log"
```

---

## 验证 / Verify

1. 重启 DSH，窗口应比原来更快出现（重型插件尚未挂载）。
2. 等约 10 秒，插件逐个出现在工具/面板里——`windows_mcp_*` 工具在 stage2 之后可用，
   `dsh-ops` 工具在 stage4 之后可用。
3. 看日志最后一行 `DONE :: …`，所有 id 都是 `:ON` 即成功。
4. 反向验证：临时删掉 home 的 `cordis.patch.yml` 重启，那些插件应该**一个都不自动加载**，
   说明它们确实是被本方案延迟的，而不是原本就很快。

---

## 卸载 / 回退

**删掉 home 的 `cordis.patch.yml` 并重启 DSH 即恢复原状**——插件不生效就没有任何副作用，
不需要卸载包本体。要彻底移除再 `dsh plugin --profile desktop remove dsh-lazy-boot`。

单独想把某个插件恢复成「一开始就加载」：把它的 `disabled:` 一行删掉即可。

---

## 已知限制 / Limitations

- **PLAN 硬编码**：插件清单写在 `index.js` 的 `PLAN` 常量里，没有配置文件；
  改清单要同时改 `PLAN` 与 `cordis.patch.yml`。
- **依赖 `entry.options.disabled` 与 `entry.init()` 是稳定接口**：本插件直接操作 loader entry，
  跨大版本升级 DSH 后应重新验证（见「验证」一节）。
- **stage 号是全局单值**：同一秒钟内无法让两个 stage 同时生效；需要更细粒度时只能拆更多 stage。
- **一次只跑一轮**：`started` 标志意味着启动后再重载本插件不会重新排程，需重启 DSH。
- **20 秒 fallback 是兜底**：没有 Web UI 的纯 CLI 场景下，延迟挂载会在 20 秒后才开始。
- **不保证「更快」的量级**：收益取决于被延迟插件的实际 `init()` 耗时；插件本身很轻时收益接近噪声。
  请用「验证」一节的方法在自己机器上实测，不要相信任何写死的加速数字。

---

## 目录结构 / Layout

```text
dsh-lazy-boot/
├── index.js      # 全部逻辑，约 130 行：PLAN、触发、mount、日志
├── package.json
└── README.md
```

只有一个文件是真的代码：`index.js`。它依赖的 loader 接口是
`ctx.loader.entries()` → 每个 `entry` 的 `options.id` / `options.disabled` / `fiber` / `init()`。
没有 `lib/`、没有构建步骤、没有测试文件——这个插件的正确性靠日志（见「验证」一节）而不是单元测试。

---

## 兼容性 / Compatibility

- 在 **DSH Desktop 0.2.x** 上开发与验证（`0.2.2-rc.5`）。
- 纯 ESM，无第三方依赖，只用 `node:fs` 与 `node:path`。
- 需要加载器提供 `ctx.loader.entries()` 与 `entry.options` / `entry.fiber` / `entry.init()`；
  这些是 DSH loader 的运行时接口，跨版本可能变化。
- `DSH_HOME` 环境变量决定日志位置；未设置时用进程当前目录。

---

## 许可 / License

MIT
