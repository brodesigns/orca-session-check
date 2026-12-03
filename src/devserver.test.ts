import { assert, test } from 'orca/testing'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidates, ensureDev, inside, planFor, type DevDeps } from './devserver'

const dirWith = async (files: Record<string, string>) => {
  const d = await mkdtemp(join(tmpdir(), 'dev-'))
  for (const [n, c] of Object.entries(files)) await writeFile(join(d, n), c)
  return d
}

test('plan: command and usual port from the script, .env or the tool default', async () => {
  const a = await planFor(await dirWith({ 'package.json': JSON.stringify({ scripts: { dev: 'vite --port 4000' } }) }))
  assert.deepEqual([a?.hint, a?.fixed, a?.run(4000)], [4000, true, 'PORT=4000 npm run dev -- --port 4000'])
  const b = await planFor(await dirWith({ 'package.json': JSON.stringify({ scripts: { dev: 'next dev' } }), '.env': 'PORT=3100\n', 'pnpm-lock.yaml': 'x' }))
  assert.deepEqual([b?.hint, b?.fixed, b?.run(3101)], [3100, false, 'PORT=3101 pnpm dev -- --port 3101'])
  const c = await planFor(await dirWith({ 'package.json': JSON.stringify({ scripts: { start: 'react-scripts start' } }) }))
  assert.deepEqual([c?.hint, c?.run(3200)], [3000, 'PORT=3200 npm start'.replace('npm start', 'npm run start')])
})

test('plan: a folder with only an index.html is served statically, nothing else means no plan', async () => {
  const p = await planFor(await dirWith({ 'index.html': '<p>hi</p>' }))
  assert.equal(p?.run(3300), 'python3 -m http.server 3300 --bind 127.0.0.1')
  assert.equal(await planFor(await dirWith({ 'package.json': JSON.stringify({ scripts: { build: 'x' } }) })), null)
  assert.equal(await planFor(await dirWith({})), null)
})

test('candidates: the usual port first, then the same few ports on every run', () => {
  const plan = { run: () => '', hint: 3000, fixed: false }
  const a = candidates('w1', plan)
  assert.equal(a[0], 3000)
  assert.deepEqual(a, candidates('w1', plan))
  assert.notDeepEqual(a, candidates('w2', plan))
  assert.ok(a.slice(1).every((p) => p >= 3100 && p < 3900))
  assert.deepEqual(candidates('w1', { ...plan, fixed: true }), [3000])
})

test('inside: only the folder itself and what is below it', () => {
  assert.ok(inside('/a/b', '/a/b'))
  assert.ok(inside('/a/b', '/a/b/c'))
  assert.equal(inside('/a/b', '/a/bc'), false)
})

/** Fake ports: `up` are listening, `answering` answer HTTP, `holders` say who listens */
function fake(initial: { up?: number[]; answering?: number[]; holders?: Record<number, { pid: number; cwd: string }[]> }) {
  const up = new Set(initial.up ?? [])
  const answering = new Set(initial.answering ?? [])
  const s = { started: [] as string[], killed: [] as number[] }
  const deps: DevDeps = {
    start: async (command) => {
      s.started.push(command)
      const port = Number(/--port (\d+)/.exec(command)?.[1])
      up.add(port)
      answering.add(port)
    },
    wait: async () => undefined,
    probe: async (p) => up.has(p),
    alive: async (p) => answering.has(p),
    who: async (p) => initial.holders?.[p] ?? [],
    kill: (pid) => {
      s.killed.push(pid)
      for (const [p, hs] of Object.entries(initial.holders ?? {})) if (hs.some((h) => h.pid === pid)) up.delete(Number(p))
    }
  }
  return { s, deps }
}
const plan = { run: (p: number) => `npm run dev -- --port ${p}`, hint: 3000, fixed: false }
const own = (pid: number, dir = '/w/a') => [{ pid, cwd: dir }]

test('own server answers: nothing is started, its address is returned', async () => {
  const { s, deps } = fake({ up: [3000], answering: [3000], holders: { 3000: own(5) } })
  assert.deepEqual(await ensureDev('/w/a', 'w1', plan, deps), { url: 'http://localhost:3000' })
  assert.deepEqual(s.started, [])
})

test('server ended: it is started again on the usual port', async () => {
  const { s, deps } = fake({})
  assert.deepEqual(await ensureDev('/w/a', 'w1', plan, deps), { url: 'http://localhost:3000' })
  assert.deepEqual(s.started, ['npm run dev -- --port 3000'])
})

test('usual port used by another project: the next free one is taken, the other is never touched', async () => {
  const { s, deps } = fake({ up: [3000], answering: [3000], holders: { 3000: own(9, '/w/other') } })
  const r = await ensureDev('/w/a', 'w1', plan, deps)
  const second = candidates('w1', plan)[1]
  assert.deepEqual(r, { url: `http://localhost:${second}` })
  assert.deepEqual(s.killed, [])
})

test('own server on a later port is found again, not started a second time', async () => {
  const later = candidates('w1', plan)[2]
  const { s, deps } = fake({ up: [3000, later], answering: [3000, later], holders: { 3000: own(9, '/w/other'), [later]: own(4) } })
  assert.deepEqual(await ensureDev('/w/a', 'w1', plan, deps), { url: `http://localhost:${later}` })
  assert.deepEqual(s.started, [])
})

test('own hung process is ended and the server restarted on the same port', async () => {
  const { s, deps } = fake({ up: [3000], holders: { 3000: own(7, '/w/a/app') } })
  assert.deepEqual(await ensureDev('/w/a', 'w1', plan, deps), { url: 'http://localhost:3000' })
  assert.deepEqual(s.killed, [7])
  assert.equal(s.started.length, 1)
})

test('a fixed port held by another project: busy, nothing ended', async () => {
  const { s, deps } = fake({ up: [3000], answering: [3000], holders: { 3000: own(9, '/w/other') } })
  assert.equal(await ensureDev('/w/a', 'w1', { ...plan, fixed: true }, deps), 'busy')
  assert.deepEqual(s.killed, [])
  assert.deepEqual(s.started, [])
})

test('a server that never listens ends in a timeout', async () => {
  const { deps } = fake({})
  deps.start = async () => undefined
  assert.equal(await ensureDev('/w/a', 'w1', plan, deps, 2000), 'timeout')
})
