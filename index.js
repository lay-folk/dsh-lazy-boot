// dsh-lazy-boot v2 — 分阶段挂载被延迟加载的重插件。
//
// 为什么不再用 v1 的 ctx.hmr.reconcileProfile()：HMR 会把插件热重载放在
// runExclusive 事务里执行，事务的 AsyncLocalStorage 会泄漏进 apply() 里注册的
// setTimeout 回调，之后每次 runExclusive 都抛
// "HMR transactions cannot be nested"，于是全部 stage 失败、插件永远挂不上。
//
// v2 改为直接操作 loader entry：把 patch 里
// `disabled: !!js (globalThis.__DSH_LAZY_STAGE__ ?? 0) < N` 解析出的 disabled
// 就地改成 false（只改内存里的 entry.options，不写回 patch 文件），
// 再 entry.init() 挂载。patch 文件保持不变，下次启动仍按 stage 延迟。
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'lazy-boot'
export const inject = ['hmr', 'loader']

const LOG = join(process.env.DSH_HOME || '.', 'storages', 'lazy-boot.log')

const PLAN = [
  { stage: 1, wait: 0, ids: ['cost-meter'] },
  { stage: 2, wait: 2500, ids: ['windows-mcp-bridge'] },
  { stage: 3, wait: 3000, ids: ['mnemon'] },
  {
    stage: 4,
    wait: 2000,
    ids: [
      'dsh-ops',
      'dsh-market',
      'superpowers-dsh',
      'brooks-lint-skills',
      'dsh-qa-skills',
      'better-dsh-session-deletetool',
      'dsh-rewind-plugin',
      'windows-mcp-plugin',
    ],
  },
]

const ALL_IDS = PLAN.flatMap((step) => step.ids)

function log(line) {
  try {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, `[${new Date().toISOString()}] up=${process.uptime().toFixed(2)} ${line}\n`)
  } catch {
    // 日志失败不能影响挂载
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function apply(ctx) {
  let started = false
  let timer

  function setStage(stage) {
    globalThis[Symbol.for('dsh.lazy-boot.stage')] = stage
    globalThis.__DSH_LAZY_STAGE__ = stage
  }

  // 单实例 profile 里 entry id 形如 "cost-meter"，嵌套 include 里形如
  // "include:cost-meter"；只比较最后一段。
  function pick(id) {
    const found = []
    for (const entry of ctx.loader.entries()) {
      const own = String(entry.options?.id ?? '')
      const base = own.slice(own.lastIndexOf(':') + 1)
      if (base === id) found.push(entry)
    }
    return found
  }

  async function mount(id) {
    const entries = pick(id)
    if (!entries.length) {
      log(`MOUNT ${id} MISSING`)
      return
    }
    for (const entry of entries) {
      try {
        entry.options.disabled = false
        if (!entry.fiber) await entry.init()
      } catch (error) {
        log(`MOUNT ${id} THROW ${error?.message ?? error}`)
      }
    }
  }

  function report() {
    return ALL_IDS.map((id) => {
      const entries = pick(id)
      const on = entries.length > 0 && entries.some((entry) => Boolean(entry.fiber))
      return `${id}:${on ? 'ON' : 'off'}`
    }).join(' ')
  }

  async function pass() {
    for (const step of PLAN) {
      if (step.wait) await sleep(step.wait)
      setStage(step.stage)
      for (const id of step.ids) await mount(id)
      log(`stage=${step.stage} done :: ${report()}`)
    }
    setStage(4)
  }

  async function run(reason) {
    if (started) return
    started = true
    log(`TRIGGER via ${reason} (v2)`)
    await sleep(1500)
    await pass()
    // 启动早期个别 entry 可能还没建好：留一次补挂机会，避免整段延迟失效。
    if (report().includes(':off')) {
      log(`RETRY pending :: ${report()}`)
      await sleep(15000)
      await pass()
    }
    log(`DONE :: ${report()}`)
  }

  ctx.on('webserver/index-inject', () => void run('index-inject'))
  timer = setTimeout(() => void run('fallback'), 20000)
  ctx.effect(() => () => clearTimeout(timer))

  log('APPLIED stage=0 (v2)')
}
