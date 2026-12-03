// Dev server of a worktree: find its port, see whether it answers, restart it when it does not
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'

export type DevPlan = {
  /** The command that starts the server on exactly this port */
  run(port: number): string
  /** The port the project usually uses (script, .env, config, tool default), null when unknown */
  hint: number | null
  /** The project names its port itself: no other one is tried */
  fixed: boolean
}

/** Default port of the common tools, used when neither the script, .env nor the config names one */
const TOOL_PORTS: [RegExp, number][] = [
  [/\bvite\b|\bsvelte-kit\b|\bremix\b/, 5173],
  [/\bastro\b/, 4321],
  [/\bnext\b|\bnuxt\b|react-scripts|\bgatsby\b/, 3000],
  [/\bwebpack|vue-cli-service/, 8080]
]
/** Tools that take the port as an argument (the others read PORT) */
const PORT_ARG = /\bnext\b|\bvite\b|\bastro\b|\bnuxt\b|\bsvelte-kit\b/
const PORT_FLAG = /(?:--port|-p)[ =]+(\d{2,5})\b|\bPORT=(\d{2,5})\b/
const validPort = (n: number) => Number.isInteger(n) && n >= 1024 && n <= 65535

async function text(path: string): Promise<string> {
  return readFile(path, 'utf8').catch(() => '')
}

/** How to show the worktree locally: its dev server from package.json, else a plain static folder; null when it has neither */
export async function planFor(dir: string): Promise<DevPlan | null> {
  const pkg = await text(join(dir, 'package.json'))
  if (!pkg) {
    const html = await readFile(join(dir, 'index.html')).then(() => true, () => false)
    return html ? { run: (port) => `python3 -m http.server ${port} --bind 127.0.0.1`, hint: null, fixed: false } : null
  }
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (JSON.parse(pkg) as { scripts?: Record<string, unknown> }).scripts ?? {}
  } catch {
    return null
  }
  const name = typeof scripts.dev === 'string' ? 'dev' : typeof scripts.start === 'string' ? 'start' : null
  if (!name) return null
  const script = scripts[name] as string
  const fromScript = PORT_FLAG.exec(script)
  const named = Number(fromScript?.[1] ?? fromScript?.[2])
  let port = named
  if (!validPort(port)) {
    for (const f of ['.env.local', '.env.development', '.env']) {
      port = Number(/^\s*PORT\s*=\s*"?(\d{2,5})/m.exec(await text(join(dir, f)))?.[1])
      if (validPort(port)) break
    }
  }
  if (!validPort(port)) {
    for (const f of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'nuxt.config.ts', 'astro.config.mjs']) {
      port = Number(/\bport\s*:\s*(\d{4,5})/.exec(await text(join(dir, f)))?.[1])
      if (validPort(port)) break
    }
  }
  if (!validPort(port)) port = TOOL_PORTS.find(([re]) => re.test(script))?.[1] ?? 0
  const manager = (await text(join(dir, 'pnpm-lock.yaml'))) ? 'pnpm' : (await text(join(dir, 'yarn.lock'))) ? 'yarn' : (await text(join(dir, 'bun.lock'))) ? 'bun' : 'npm'
  const base = manager === 'npm' ? `npm run ${name}` : `${manager} ${name}`
  const withArg = PORT_ARG.test(script)
  return {
    run: (p) => (withArg ? `PORT=${p} ${base} -- --port ${p}` : `PORT=${p} ${base}`),
    hint: validPort(port) ? port : null,
    fixed: validPort(named)
  }
}

/** Something accepts connections on the port (IPv4 or IPv6, dev servers use either) */
export function listening(port: number, timeoutMs = 500): Promise<boolean> {
  const one = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = connect({ port, host })
      const done = (ok: boolean) => {
        s.destroy()
        resolve(ok)
      }
      s.setTimeout(timeoutMs, () => done(false))
      s.once('connect', () => done(true))
      s.once('error', () => done(false))
    })
  return Promise.all([one('127.0.0.1'), one('::1')]).then(([a, b]) => a || b)
}

/** The server answers HTTP at all (any status): a hung or half dead process does not */
export function answers(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ host: 'localhost', port, path: '/', method: 'HEAD', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(true)
    })
    req.once('timeout', () => req.destroy())
    req.once('error', () => resolve(false))
    req.end()
  })
}

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(file, args, { timeout: 4000, maxBuffer: 1 << 20 }, (_e, out) => resolve(typeof out === 'string' ? out : '')))

/** Processes that listen on the port, with the folder they run in (lsof); fixed arguments, no shell */
export async function owners(port: number): Promise<{ pid: number; cwd: string }[]> {
  const pids = [...new Set((await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])).split('\n').filter((l) => l.startsWith('p')).map((l) => Number(l.slice(1))))].filter((p) => Number.isInteger(p) && p > 1)
  const out: { pid: number; cwd: string }[] = []
  for (const pid of pids) {
    const cwd = (await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).split('\n').find((l) => l.startsWith('n'))?.slice(1) ?? ''
    out.push({ pid, cwd })
  }
  return out
}

export const inside = (dir: string, cwd: string) => cwd === dir || cwd.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

export type DevDeps = {
  /** Opens a terminal in the workspace that runs the command; the old one of this workspace is closed first */
  start(command: string): Promise<void>
  wait(ms: number): Promise<void>
  probe(port: number): Promise<boolean>
  alive(port: number): Promise<boolean>
  who(port: number): Promise<{ pid: number; cwd: string }[]>
  kill(pid: number): void
}

export const defaultDeps = (start: DevDeps['start']): DevDeps => ({
  start,
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  probe: listening,
  alive: answers,
  who: owners,
  kill: (pid) => {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
})

export const START_WAIT_MS = 45000
const FIRST_PORT = 3100
const PORT_SPAN = 800
const TRIES = 12

/** The ports to try for a worktree: its usual one, then a few that are the same on every run (hash of the id) */
export function candidates(id: string, plan: DevPlan): number[] {
  if (plan.fixed && plan.hint) return [plan.hint]
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const spread = Array.from({ length: TRIES }, (_, i) => FIRST_PORT + ((h + i) % PORT_SPAN))
  return plan.hint ? [plan.hint, ...spread] : spread
}

/**
 * Makes sure the worktree's page can be shown and returns its address.
 * Its own server answers: nothing to do. Its own server hangs: end it, start again. Dead: start it on the first free port.
 * A port held by another project is never touched, the next one is tried.
 */
export async function ensureDev(dir: string, id: string, plan: DevPlan, deps: DevDeps, waitMs = START_WAIT_MS): Promise<{ url: string } | 'busy' | 'timeout'> {
  const ports = candidates(id, plan)
  const url = (p: number) => `http://localhost:${p}`
  let free: number | null = null
  let hung: { port: number; pids: number[] } | null = null
  for (const port of ports) {
    if (!(await deps.probe(port))) {
      free ??= port
      continue
    }
    const holders = await deps.who(port)
    if (holders.length === 0 || holders.some((h) => !inside(dir, h.cwd))) continue
    if (await deps.alive(port)) return { url: url(port) }
    hung ??= { port, pids: holders.map((h) => h.pid) }
  }
  let port = free
  if (hung) {
    for (const pid of hung.pids) deps.kill(pid)
    for (let i = 0; i < 20 && (await deps.probe(hung.port)); i++) await deps.wait(250)
    if (!(await deps.probe(hung.port))) port = hung.port
  }
  if (port === null) return 'busy'
  await deps.start(plan.run(port))
  for (let waited = 0; waited < waitMs; waited += 500) {
    await deps.wait(500)
    if (await deps.probe(port)) return { url: url(port) }
  }
  return 'timeout'
}
