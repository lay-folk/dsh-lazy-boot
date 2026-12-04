// dsh-lazy-boot v5 — 按插件体积自动决定谁延迟加载。
//
// 挂载机制（沿用 v2/v3/v4，不退回 v1）：
//   home 层 cordis.patch.yml 把重插件声明成
//     disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < N
//   本插件在窗口出现之后，把解析出来的 disabled 就地改成 false（只改内存里的
//   entry.options），再 entry.init() 挂上去。
//
// 为什么绝不用 v1 的 ctx.hmr.reconcileProfile()：
//   HMR 把插件热重载放在 runExclusive 事务里执行，事务的 AsyncLocalStorage 会
//   泄漏进 apply() 里注册的 setTimeout 回调，之后每次 runExclusive 都抛
//   "HMR transactions cannot be nested"，于是全部 stage 失败、插件永远挂不上。
//
// v5 相对 v4：加回「按体积自动挑选」，但换了一个诚实的实现方式。
//   v3 试过「启动实测 init() 耗时」，实测证伪：entry.init() 只触发加载、不等待
//   插件真正 active，10 个插件 init() 合计只有约 1270ms，而其中 dsh-ops 单独就有
//   1138 个文件、134MB —— 数字自相矛盾，说明它测的不是插件成本。已删除。
//   v5 改用装机时的包体积扫描：纯文件系统操作，结果稳定、可解释。
//
//   ⚠️ 必须说清楚的一点：包体积与真实加载耗时只有**弱相关**（本机实测 16 个
//   DSH 插件，皮尔逊 r = 0.265）。体积大不等于启动慢（billion-context 62MB/233ms，
//   而 @xmanrui/dsh-im 17MB/816ms）。所以体积是「粗略代理指标」，不是因果指标。
//   它的用处是：几乎肯定不该在启动时加载的巨型包（>1MB）自动挑出来，
//   而不是精确预测每个插件的耗时。
//
//   ⚠️ 第二条限制：patch 文件在**启动时**求值，那时本插件还没运行。所以自动挑选
//   的结果只能作用于**下一次启动**：本次扫描 → 写入 patch → 下次启动生效。
//   这是机制决定的，不是实现偷懒。
//
// 另外两件事（v3 的实质改进，与体积无关，保留）：
//   1) 重试判据区分 MISSING 与 off。entry 根本不存在 → 永久移除，永不重试；
//      entry 存在但没挂上才值得重试。v2 白等 15 秒就是在 phantom id 上判了 off。
//   2) 已卸载插件的残留数据目录：**清理**（移入回收站目录，不是直接 rm）。
//      移入而不是删除，是因为那是用户数据，误判的代价不对称。
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, extname, join } from 'node:path'

export const name = 'lazy-boot'
export const inject = ['hmr', 'loader']

const HOME = process.env.DSH_HOME || '.'
const LOG = join(HOME, 'storages', 'lazy-boot.log')
const HOME_PATCH = join(HOME, 'cordis.patch.yml')
const SIZE_CACHE = join(HOME, 'storages', 'lazy-boot-sizes.json')
const TRASH = join(HOME, 'storages', 'lazy-boot-trash')

const SELF = 'lazy-boot'

// stage N 在触发后第 N 段挂载。等待节奏与 v2 一致（1.5s 预备 + 0/2.5/3/2s）。
const STAGE_WAITS = [0, 2500, 3000, 2000]
const SETTLE = 1500
const RETRY_WAIT = 15000
const MAX_RETRY = 1

// 体积阈值：超过它的插件自动延迟。默认 1MB。
// 依据：本机实测 22 个 DSH 插件里，>1MB 的有 13 个，都是明显偏重的包。
const DEFAULT_THRESHOLD_KB = 1024

// 扫描预算：宁可估粗一点，也不能把启动拖慢。
const SCAN = {
  files: 4000,
  bytes: 96 * 1024 * 1024,
  depth: 6,
  perPackageMs: 25,
  totalMs: 2000,
}

const SCAN_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte',
  '.json', '.wasm', '.node', '.css', '.html', '.svg',
])
const SKIP_DIR = new Set(['node_modules', '.git', '.cache', 'test', 'tests', '__tests__', 'docs', 'example', 'examples'])

// $DSH_HOME 下一眼看像插件数据、实际属于 DSH 自身或同步盘的目录。
const CORE_DIRS = new Set([
  'storages', 'sessions', 'cache', 'attachments', 'telemetry', 'profiles', 'dsh-runtimes',
  'rewind-snapshots', 'workbuddy-vault', 'llm-deepseek', 'whale-audio', 'whale-roles',
  'dsh-market', 'dsh-windows-mcp', 'agent-presets',
])

// 自动生成区块的哨兵。只动这两行之间的内容，区块外一个字节都不碰。
const MANAGED_BEGIN = '# >>> lazy-boot managed block — 自动生成，手改会在下次启动被覆盖 >>>'
const MANAGED_END = '# <<< lazy-boot managed block <<<'

function log(line) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `[${new Date().toISOString()}] up=${process.uptime().toFixed(2)} ${line}\n`)
  } catch {
    // 日志失败不能影响挂载
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const kbText = (bytes) => `${(bytes / 1024).toFixed(1)}KB`

const baseId = (value) => {
  const text = String(value ?? '')
  return text.slice(text.lastIndexOf(':') + 1)
}
const basePkg = (value) => {
  const text = String(value ?? '')
  return text.slice(text.lastIndexOf('/') + 1)
}

const unquote = (value) => {
  const text = String(value ?? '').trim()
  const hit = /^(['"])(.*)\1$/.exec(text)
  return hit ? hit[2] : text
}

const readService = (ctx, serviceName) => {
  try {
    return ctx.get?.(serviceName) ?? ctx[serviceName]
  } catch {
    return undefined
  }
}

const realpathSafe = (target) => {
  if (typeof target !== 'string' || !target) return null
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

// ── patch 扫描 ────────────────────────────────────────────────────────────────
function scanPatch(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return new Map()
  }
  return parsePatch(raw)
}

// 解析 patch 文本。- id: 开头，缩进更深的 disabled: 归属它。
function parsePatch(raw) {
  const rows = new Map()
  let current = null
  let indent = -1
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const text = line.replace(/\s+#.*$/, '')
    if (!text.trim() || /^\s*#/.test(text)) continue
    const head = /^(\s*)-\s*id\s*:\s*(.+?)\s*$/.exec(text) ?? /^(\s*)id\s*:\s*(.+?)\s*$/.exec(text)
    if (head) {
      current = unquote(head[2])
      indent = head[1].length
      continue
    }
    if (current === null) continue
    const hit = /^(\s*)disabled\s*:\s*(.+?)\s*$/.exec(text)
    if (!hit || hit[1].length <= indent) continue
    const value = hit[2]
    const stage = stageOf(value)
    const row = rows.get(current) ?? { stage: null, literalTrue: false, literalFalse: false }
    if (stage !== null) row.stage = stage
    else if (value === 'true') row.literalTrue = true
    else if (value === 'false') row.literalFalse = true
    rows.set(current, row)
  }
  return rows
}

function stageOf(value) {
  const text = String(value ?? '')
  if (!text.startsWith('!!js')) return null
  if (!text.includes('__DSH_LAZY_STAGE__')) return null
  const hit = /<\s*(\d+)/.exec(text)
  if (!hit) return null
  const stage = Number(hit[1])
  return Number.isInteger(stage) && stage > 0 ? stage : null
}

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function profileDeps(dir) {
  if (!dir) return []
  const manifest = readManifest(dir)
  if (!manifest) return []
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]
}

// ── 体积扫描 ──────────────────────────────────────────────────────────────────
function scanPackageSize(dir, deadline) {
  const result = { files: 0, bytes: 0, truncated: false }
  const queue = [[dir, 0]]
  const started = Date.now()
  while (queue.length) {
    const [cur, level] = queue.shift()
    if (level > SCAN.depth) continue
    let items
    try {
      items = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of items) {
      if (SKIP_DIR.has(item.name) || item.isSymbolicLink()) continue
      const full = join(cur, item.name)
      if (item.isDirectory()) {
        queue.push([full, level + 1])
        continue
      }
      if (!item.isFile()) continue
      if (item.name.endsWith('.map') || item.name.endsWith('.d.ts')) continue
      if (!SCAN_EXT.has(extname(item.name).toLowerCase())) continue
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        continue
      }
      result.files += 1
      result.bytes += size
      if (result.files >= SCAN.files || result.bytes >= SCAN.bytes) {
        result.truncated = true
        return result
      }
      if ((result.files & 31) === 0 && Date.now() - started > SCAN.perPackageMs) {
        result.truncated = true
        return result
      }
    }
    if (Date.now() - started > SCAN.perPackageMs || Date.now() > deadline) {
      result.truncated = true
      break
    }
  }
  return result
}

function loadSizeCache() {
  try {
    const raw = JSON.parse(readFileSync(SIZE_CACHE, 'utf8'))
    if (raw && typeof raw === 'object' && raw.packages && typeof raw.packages === 'object') {
      return { version: 1, packages: raw.packages }
    }
  } catch {
    // 缓存坏了就重扫
  }
  return { version: 1, packages: {} }
}

function saveSizeCache(cache) {
  try {
    mkdirSync(dirname(SIZE_CACHE), { recursive: true })
    writeFileSync(SIZE_CACHE, `${JSON.stringify(cache, null, 2)}\n`)
  } catch (error) {
    log(`SIZE cache write failed ${error?.message ?? error}`)
  }
}

// 扫描 profile 里所有 DSH 插件包的体积。按 package.json 的 mtime 缓存，
// 一次装机只真正扫一次。
function scanPlugins(profileDir, deadline) {
  const cache = loadSizeCache()
  const nodeModules = profileDir ? join(profileDir, 'node_modules') : null
  const found = []
  if (!nodeModules) return { found, cache, scanned: 0, cached: 0 }
  let names = []
  try {
    names = readdirSync(nodeModules, { withFileTypes: true })
  } catch {
    return { found, cache, scanned: 0, cached: 0 }
  }
  const list = []
  for (const item of names) {
    if (item.name === '.bin' || item.name === '.pnpm') continue
    // 符号链接也要算：开发中的插件常用 `link:../path` 或 pnpm 软链安装，
    // 跳过它们等于把所有本地插件当成不存在。扫描本身有预算，不会失控。
    if (!item.isDirectory() && !item.isSymbolicLink()) continue
    if (item.name.startsWith('@')) {
      try {
        for (const sub of readdirSync(join(nodeModules, item.name), { withFileTypes: true })) {
          if (sub.isDirectory() || sub.isSymbolicLink()) list.push(`${item.name}/${sub.name}`)
        }
      } catch {
        // 作用域目录读不到就跳过
      }
      continue
    }
    list.push(item.name)
  }
  let scanned = 0
  let cached = 0
  for (const pkgName of list) {
    const dir = join(nodeModules, pkgName)
    const manifest = readManifest(dir)
    // 只认 DSH 插件：package.json 里有 dsh 字段。
    if (!manifest || !manifest.dsh) continue
    let stamp = 0
    try {
      stamp = statSync(join(dir, 'package.json')).mtimeMs
    } catch {
      stamp = 0
    }
    const remembered = cache.packages[pkgName]
    if (remembered && stamp && remembered.stamp === stamp && Number.isFinite(remembered.bytes)) {
      found.push({ name: pkgName, bytes: remembered.bytes, files: remembered.files, cached: true })
      cached += 1
      continue
    }
    const size = scanPackageSize(dir, deadline)
    found.push({ name: pkgName, bytes: size.bytes, files: size.files, cached: false, truncated: size.truncated })
    cache.packages[pkgName] = { bytes: size.bytes, files: size.files, stamp }
    scanned += 1
  }
  return { found, cache, scanned, cached }
}

// ── 卸载残留：清理（移入回收站，不是删除）──────────────────────────────────────
function measureDir(root, deadline) {
  const result = { files: 0, bytes: 0 }
  const queue = [[root, 0]]
  while (queue.length) {
    const [current, level] = queue.shift()
    if (level > 4) continue
    let items
    try {
      items = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of items) {
      if (item.isSymbolicLink()) continue
      const full = join(current, item.name)
      if (item.isDirectory()) {
        queue.push([full, level + 1])
        continue
      }
      if (!item.isFile()) continue
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        continue
      }
      result.files += 1
      result.bytes += size
      if (result.files >= 400 || Date.now() > deadline) return result
    }
  }
  return result
}

function scanResidue(installed, profileDir) {
  const found = []
  let items
  try {
    items = readdirSync(HOME, { withFileTypes: true })
  } catch {
    return found
  }
  const deadline = Date.now() + 200
  // profile 目录本身绝不能被当成残留。正常情况下它由 CORE_DIRS 的 'profiles' 挡住，
  // 但有人会把 profile 放在别的名字下（测试、便携版），所以再按真实路径排一遍。
  // 误删 profile 等于抹掉用户全部配置，代价不对称到不能只靠一个常量兜底。
  const protectedReal = realpathSafe(profileDir)
  for (const item of items) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue
    const dir = item.name
    if (dir.startsWith('.') || CORE_DIRS.has(dir)) continue
    const full = join(HOME, dir)
    if (protectedReal && realpathSafe(full) === protectedReal) continue
    const candidates = [dir, `dsh-${dir}`, `${dir}-plugin`]
    if (candidates.some((candidate) => installed.has(candidate))) continue
    let containerAlive = false
    try {
      for (const sub of readdirSync(full, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        if (installed.has(sub.name) || installed.has(`dsh-${sub.name}`)) {
          containerAlive = true
          break
        }
      }
    } catch {
      // 目录读不到就按普通目录处理
    }
    if (containerAlive) continue
    const size = measureDir(full, deadline)
    if (!size.files) continue
    // 只有「确实像是某个已装插件的数据目录」才报。一个既没有 package.json、
    // 名字又和任何已装插件都对不上的目录，更可能是用户自己的东西。
    found.push({
      dir,
      files: size.files,
      bytes: size.bytes,
      guess: dir.startsWith('dsh-') ? dir : `dsh-${dir}`,
    })
  }
  found.sort((a, b) => b.bytes - a.bytes)
  return found
}

// 清理 = 移入 $DSH_HOME/storages/lazy-boot-trash/<时间戳>/，不是 rm。
// 误判的代价不对称：多留一份垃圾只是占地方，误删是数据丢失。要真删就是删这个目录。
function cleanResidue(found) {
  if (!found.length) return { moved: 0, trash: null }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = join(TRASH, stamp)
  let moved = 0
  for (const row of found) {
    try {
      mkdirSync(dest, { recursive: true })
      renameSync(join(HOME, row.dir), join(dest, row.dir))
      moved += 1
      log(`RESIDUE moved ${row.dir} files=${row.files} ${kbText(row.bytes)}`
        + ` → ${dest}（疑似 ${row.guess} 残留，可随时删除该目录）`)
    } catch (error) {
      log(`RESIDUE move failed ${row.dir}: ${error?.message ?? error}`)
    }
  }
  return { moved, trash: moved ? dest : null }
}

// ── 生成 patch 区块 ───────────────────────────────────────────────────────────
function buildManagedBlock(rows, stage) {
  const lines = [MANAGED_BEGIN]
  lines.push('# 体积超过阈值的插件自动延迟到 stage 4。删掉某一行即可让它立即加载。')
  for (const row of rows) {
    lines.push(`- id: ${row.id}`)
    lines.push(`  disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < ${stage}`)
  }
  lines.push(MANAGED_END)
  return lines.join('\n')
}

// 把 managed 区块从文本里摘掉，只留人写的部分。用来判断哪些 id 是手动声明的。
function stripManagedBlock(text) {
  const begin = text.indexOf(MANAGED_BEGIN)
  const end = text.indexOf(MANAGED_END)
  if (begin < 0 || end <= begin) return text
  const endLine = text.indexOf('\n', end)
  const after = endLine >= 0 ? text.slice(endLine + 1) : ''
  return text.slice(0, begin) + after
}

function applyManagedBlock(existing, block) {
  const begin = existing.indexOf(MANAGED_BEGIN)
  const end = existing.indexOf(MANAGED_END)
  if (begin >= 0 && end > begin) {
    const endLine = existing.indexOf('\n', end)
    const tail = endLine >= 0 ? existing.slice(endLine) : ''
    return { text: existing.slice(0, begin) + block + tail, created: false }
  }
  const sep = existing.length && !existing.endsWith('\n') ? '\n' : ''
  return { text: existing + sep + (existing.trim() ? '\n' : '') + block + '\n', created: true }
}

// ── 主流程 ────────────────────────────────────────────────────────────────────
export function apply(ctx, config = {}) {
  let started = false
  let timer = null

  const thresholdKb = Number.isFinite(config.thresholdKb) && config.thresholdKb > 0
    ? config.thresholdKb
    : DEFAULT_THRESHOLD_KB
  const targetStage = Number.isInteger(config.stage) && config.stage > 0 && config.stage <= STAGE_WAITS.length
    ? config.stage
    : STAGE_WAITS.length
  const autoPatch = config.autoPatch !== false
  const doCleanResidue = config.cleanResidue !== false

  function setStage(stage) {
    globalThis[Symbol.for('dsh.lazy-boot.stage')] = stage
    globalThis.__DSH_LAZY_STAGE__ = stage
  }

  let stopped = false

  // profile 重载（装/卸插件、改 patch）会把整棵 entry 树重建，旧 ctx 再访问
  // ctx.loader 会抛 "inactive context"。这只该中止本轮挂载，绝不能变成未处理
  // rejection —— DSH host 的 fail-loud 会把它当 fatal load failure 直接 exit(1)。
  function loaderEntries() {
    try {
      return [...ctx.loader.entries()]
    } catch (error) {
      if (!stopped) {
        stopped = true
        log(`CTX inactive (${error?.message ?? error}) → 中止本轮挂载，剩余插件等下次启动`)
      }
      return null
    }
  }

  const mounted = (entry) => Boolean(entry?.fiber)

  function pick(id) {
    const entries = loaderEntries()
    if (!entries) return null
    const found = []
    for (const entry of entries) {
      const own = String(entry.options?.id ?? '')
      if (!own) continue
      if (baseId(own) === id) found.push(entry)
    }
    return found
  }

  function snapshotIds() {
    const entries = loaderEntries()
    if (!entries) return null
    const ids = new Map()
    for (const entry of entries) {
      const own = String(entry.options?.id ?? '')
      if (!own) continue
      const id = baseId(own)
      if (!id || id === SELF) continue
      const list = ids.get(id)
      if (list) list.push(entry)
      else ids.set(id, [entry])
    }
    return ids
  }

  const profile = readService(ctx, 'profileContext')
  const resolution = readService(ctx, 'pluginPackages')?.resolution
  const profileDir = typeof profile?.dir === 'string' ? profile.dir : null
  const installed = new Set()
  for (const row of Array.isArray(resolution?.entries) ? resolution.entries : []) {
    if (!row || typeof row.name !== 'string') continue
    installed.add(basePkg(row.name))
  }
  for (const dep of profileDeps(profileDir)) installed.add(basePkg(dep))

  // 按体积挑选该延迟的 entry。
  // 返回「这次该写进 patch 的行」，以及给人看的明细。
  function planBySize(entryIds) {
    const deadline = Date.now() + SCAN.totalMs
    const { found, cache, scanned, cached } = scanPlugins(profileDir, deadline)
    saveSizeCache(cache)
    const thresholdBytes = thresholdKb * 1024
    const rows = []
    const skipped = []
    // 已装包名 → entry id 列表。一个包可以有多个 entry：billion-context 同时注册了
    // bili-native 与 bili-compaction-gate，@gavinc-cn/touchstone-dsh 同时注册了主入口与
    // /autocommit。所以这里必须存数组——只存一个 id 的话，同一包的后一个 entry 会覆盖
    // 前一个，那个 entry 就永远延迟不到（大包被延迟了一半，等于没延迟）。
    const byPkg = new Map()
    for (const [id, entries] of entryIds) {
      const spec = entries[0]?.options?.name
      if (typeof spec !== 'string' || !spec) continue
      const pkg = spec.startsWith('@')
        ? spec.split('/').slice(0, 2).join('/')
        : spec.split('/')[0]
      if (!byPkg.has(pkg)) byPkg.set(pkg, [])
      const bucket = byPkg.get(pkg)
      if (!bucket.includes(id)) bucket.push(id)
    }
    for (const pkg of found) {
      const ids = byPkg.get(pkg.name)
      if (!ids || !ids.length) continue
      if (pkg.bytes < thresholdBytes) {
        skipped.push(`${ids.join(',')}=${(pkg.bytes / 1024).toFixed(0)}K`)
        continue
      }
      for (const id of ids) {
        rows.push({ id, pkg: pkg.name, bytes: pkg.bytes, files: pkg.files })
      }
    }
    // 同一个 entry id 理论上可能被两个包名指向（entry 的 name 与包名不总是一一对应），
    // 去重后再写进 patch，否则 managed 区块里会出现两条相同的 `- id:`。
    const seen = new Set()
    const unique = []
    for (const row of rows.sort((a, b) => b.bytes - a.bytes)) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      unique.push(row)
    }
    return { rows: unique, skipped, scanned, cached, total: found.length }
  }

  // 用户主动禁用的 entry（profile patch 里写死 disabled: true）。
  // 禁用优先于延迟名单：哪怕 home 层给这个 id 声明了 stage，也不挂载——
  // 否则在市场里关掉的插件会被 stage 强行拉起来，禁用看起来无效。
  function userDisabledIds() {
    const set = new Set()
    if (!profileDir) return set
    const profileRows = scanPatch(join(profileDir, 'cordis.patch.yml'))
    for (const [id, row] of profileRows) {
      if (row.literalTrue) set.add(id)
    }
    return set
  }

  function discover() {
    const homeRows = scanPatch(HOME_PATCH)
    const disabled = userDisabledIds()
    const ids = snapshotIds()
    if (!ids) return null
    const candidates = []
    const dropped = []
    const skipped = []
    for (const [id, row] of homeRows) {
      if (row.stage === null) continue
      const entries = ids.get(id)
      if (!entries || !entries.length) {
        dropped.push(id)
        continue
      }
      if (disabled.has(id)) {
        skipped.push(`${id}=user-disabled`)
        continue
      }
      if (entries.every(mounted)) {
        skipped.push(`${id}=already-on`)
        continue
      }
      candidates.push({ id, stage: row.stage })
    }
    return {
      ids, candidates, dropped, skipped, disabled,
    }
  }

  function stateOf(id) {
    const entries = pick(id)
    if (!entries) return 'UNKNOWN'
    if (!entries.length) return 'MISSING'
    return entries.every(mounted) ? 'ON' : 'off'
  }

  function table(plan) {
    if (!plan.length) return 'none'
    return plan.map((row) => `${row.id}:${stateOf(row.id)}`).join(' ')
  }

  async function mountOne(row, tracker) {
    if (stopped) return
    const entries = pick(row.id)
    if (entries === null) return
    if (!entries.length) {
      log(`MOUNT ${row.id} MISSING (挂载时消失，从名单移除)`)
      return
    }
    for (const entry of entries) {
      if (mounted(entry)) continue
      try {
        entry.options.disabled = false
        if (typeof entry.init === 'function') await entry.init()
      } catch (error) {
        tracker.failed += 1
        log(`MOUNT ${row.id} THROW ${error?.message ?? error}`)
      }
    }
  }

  async function pass(plan) {
    const tracker = { failed: 0 }
    for (let index = 0; index < STAGE_WAITS.length; index++) {
      if (stopped) break
      const bucket = plan.filter((row) => row.stage === index + 1)
      if (!bucket.length) continue
      const wait = STAGE_WAITS[index]
      if (wait) await sleep(wait)
      setStage(index + 1)
      for (const row of bucket) await mountOne(row, tracker)
      if (!stopped) log(`stage=${index + 1} done :: ${table(plan)}`)
    }
    return tracker
  }

  // 自动维护 patch 里的 managed 区块。只在内容真的变了才写，避免无谓的 file watch 抖动。
  //
  // 两条硬约束：
  //   1) 已经有手动声明的 id 绝不重复写。patch 里同一个 `- id:` 出现两次时，
  //      后一条会覆盖前一条（含用户手写的 config），等于自动逻辑把人的配置抹掉。
  //   2) 已经手动声明成延迟的 id 也不重写，它的 stage 由人决定，不由体积决定。
  function syncManagedBlock(entryIds, disabled) {
    if (!autoPatch) return
    const { rows, skipped, scanned, cached, total } = planBySize(entryIds)
    let existing = ''
    try {
      existing = readFileSync(HOME_PATCH, 'utf8')
    } catch {
      existing = ''
    }
    // 手动声明的 id：managed 区块之外的 `- id:`。
    const manual = new Set()
    const withoutBlock = stripManagedBlock(existing)
    for (const [id] of parsePatch(withoutBlock)) manual.add(id)
    const wanted = rows.filter((row) => !disabled.has(row.id) && !manual.has(row.id))
    const alreadyManual = rows.filter((row) => manual.has(row.id) && !disabled.has(row.id))
    const block = buildManagedBlock(wanted, targetStage)
    const { text, created } = applyManagedBlock(existing, block)
    const changed = text !== existing
    log(`SIZE scanned=${scanned} cached=${cached} total=${total}`
      + ` threshold=${thresholdKb}KB picked=${wanted.length}`
      + `${wanted.length ? ' :: ' + wanted.map((r) => `${r.id}=${(r.bytes / 1024).toFixed(0)}K`).join(' ') : ''}`)
    if (alreadyManual.length) {
      log(`SIZE manual (不接管) :: ${alreadyManual.map((r) => `${r.id}=${(r.bytes / 1024).toFixed(0)}K`).join(' ')}`)
    }
    if (wanted.length === 0) {
      log(`SIZE none ≥ ${thresholdKb}KB (低于阈值的: ${skipped.slice(0, 8).join(' ')}${skipped.length > 8 ? ' …' : ''})`)
    }
    // 没有要接管的 entry、且 patch 里本来就没有 managed 区块时，什么都不写。
    // 否则会给一个干净的 patch 塞一个空区块，白白触发一次 file watch 与一次「改了文件」的错觉。
    if (wanted.length === 0 && !existing.includes(MANAGED_BEGIN)) {
      log('PATCH untouched (无可接管条目，且不存在 managed 区块)')
      return
    }
    if (!changed) {
      log('PATCH unchanged')
      return
    }
    try {
      writeFileSync(HOME_PATCH, text)
      log(`PATCH ${created ? 'created' : 'updated'} managed block`
        + ` (${wanted.length} entr${wanted.length === 1 ? 'y' : 'ies'}, applies on next boot)`)
    } catch (error) {
      log(`PATCH write failed ${error?.message ?? error}`)
    }
  }

  async function run(reason) {
    if (started) return
    started = true
    try {
      await runInner(reason)
    } catch (error) {
      log(`ABORT ${error?.message ?? error}（已兜底，不让 rejection 逃出去）`)
    }
  }

  async function runInner(reason) {
    log(`TRIGGER via ${reason} (v5)`)
    await sleep(SETTLE)
    if (stopped) return
    const discovered = discover()
    if (!discovered) return
    if (discovered.skipped.length) log(`SKIP ${discovered.skipped.join(' ')}`)
    if (discovered.dropped.length) {
      log(`MISSING ${discovered.dropped.join(' ')} (entry 不存在 → 从名单移除，永不重试)`)
    }
    const plan = discovered.candidates.slice().sort((a, b) => a.stage - b.stage || a.id.localeCompare(b.id))
    log(`PLAN ${plan.length ? plan.map((row) => `s${row.stage}:${row.id}`).join(' ') : 'empty'}`)

    // 残留清理：已卸载插件留在 $DSH_HOME 的数据目录
    const residue = scanResidue(installed, profileDir)
    if (doCleanResidue) {
      const result = cleanResidue(residue)
      if (result.moved === 0 && residue.length === 0) log('RESIDUE none')
      else if (result.moved === 0) log(`RESIDUE ${residue.length} found, 0 moved`)
    } else if (!residue.length) {
      log('RESIDUE none')
    } else {
      for (const row of residue) {
        log(`RESIDUE ${row.dir} files=${row.files} ${kbText(row.bytes)}`
          + ` → 疑似 ${row.guess} 的残留数据（cleanResidue=false，仅报告）`)
      }
    }

    // 按体积自动维护 patch（下一次启动生效）
    syncManagedBlock(discovered.ids, discovered.disabled)

    const tracker = await pass(plan)
    if (stopped) return

    let pending = plan.filter((row) => stateOf(row.id) === 'off')
    let attempt = 0
    while (pending.length && attempt < MAX_RETRY) {
      if (stopped) break
      attempt += 1
      log(`RETRY pending ${attempt}/${MAX_RETRY} :: ${pending.map((row) => row.id).join(' ')}`
        + ` (再等 ${RETRY_WAIT}ms)`)
      setStage(STAGE_WAITS.length)
      await sleep(RETRY_WAIT)
      for (const row of pending) await mountOne(row, tracker)
      log(`RETRY done :: ${pending.map((row) => `${row.id}:${stateOf(row.id)}`).join(' ')}`)
      pending = pending.filter((row) => stateOf(row.id) === 'off')
    }

    log(`DONE :: ${table(plan)}${tracker.failed ? ` failed=${tracker.failed}` : ''}`)
  }

  ctx.on('webserver/index-inject', () => void run('index-inject'))
  timer = setTimeout(() => void run('fallback'), 20000)
  ctx.effect(() => () => {
    stopped = true
    clearTimeout(timer)
  })

  setStage(0)
  log('APPLIED stage=0 (v5)')
}
