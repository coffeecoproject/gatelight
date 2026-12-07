// 同一个仓库一次只跑一个整组：别的工作区（同一仓库的别的 worktree）的整组在跑时，再起的排队，先来先跑。
// 在示例项目的副本上起真实的 testpace full。各工作区提交不同的代码（同一份代码另有规则挡回，见 cli.test.ts）。
// 整组的命令往一个共用的文件里写开始、结束标记，按标记的先后看是不是一个跑完另一个才开始。

import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { handle } from '../src/base/hook.ts'
import { Store } from '../src/base/store.ts'
import { BIN, commit, runs, sampleRepo, setConfig, sh, tempDir, testpace, withoutLayermap } from './helpers.ts'

// 停止门的会话记录写进临时的插件数据目录
process.env.CLAUDE_PLUGIN_DATA = tempDir('testpace-data-')

// 没有 layermap：整组里没有按改动先跑的测试，各段固定
const ENV = withoutLayermap()

/** 按条件轮询，等不到就失败（只防挂死，条件满足立刻往下走）。 */
async function until(what: string, condition: () => boolean, limitMs = 30_000): Promise<void> {
  const deadline = Date.now() + limitMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

interface Full {
  child: ChildProcess
  out: () => string
  done: Promise<number | null>
}

/**
 * 一个仓库和它的几个工作区（同一仓库的 worktree，目录名就是给的名字），各自提交了不同的代码。
 * 整组的命令：先记下"start 工作区"，等测试放行（go）这个工作区，再跑示例项目的检查，记下"full-end 工作区"；
 * files 跑完（整组里是跑全部测试那一段）记下"end 工作区"。
 */
function workspaces(names: string[]) {
  const repo = sampleRepo()
  const base = tempDir('testpace-queue-')
  const order = join(base, 'order.log')
  const gates = join(base, 'go')
  mkdirSync(gates)
  setConfig(repo, {
    full: `n=$(basename "$PWD"); echo "start $n" >> '${order}'; while [ ! -f '${gates}'/"$n" ]; do sleep 0.1; done; node scripts/full.mjs; s=$?; echo "full-end $n" >> '${order}'; exit $s`,
    // testpace 把测试文件接在命令后面（"$@"），结束标记用 trap 在 shell 退出时写，退出码不变
    files: `trap 'echo "end $(basename "$PWD")" >> '"'${order}'"'' EXIT; node scripts/test-files.mjs`,
  })
  commit(repo, 'queue')
  const dirs: Record<string, string> = {}
  const roots: Record<string, string> = {}
  for (const name of names) {
    const dir = join(base, name)
    sh(repo, `git worktree add -q --detach '${dir}'`)
    writeFileSync(join(dir, 'src', `${name}.mjs`), `export const ${name} = 1\n`)
    commit(dir, name)
    dirs[name] = dir
    // testpace 按 git 给的根目录记工作区（macOS 上临时目录的真实路径在 /private 下）
    roots[name] = sh(dir, 'git rev-parse --show-toplevel').trim()
  }
  const started: Full[] = []
  return {
    repo,
    dirs,
    roots,
    /** 共用文件里的标记，按写下的先后。 */
    order: (): string[] => (existsSync(order) ? readFileSync(order, 'utf8').trim().split('\n').filter(Boolean) : []),
    go: (...which: string[]): void => which.forEach(name => writeFileSync(join(gates, name), '')),
    full(name: string, env: NodeJS.ProcessEnv = ENV): Full {
      const child = spawn(BIN, ['full'], { cwd: dirs[name], env })
      let out = ''
      child.stdout?.on('data', chunk => (out += chunk))
      child.stderr?.on('data', chunk => (out += chunk))
      const done = new Promise<number | null>(resolve => child.on('close', resolve))
      const run = { child, out: () => out, done }
      started.push(run)
      return run
    },
    /** 测试结束（包括断言没过）时放行所有工作区，等起过的整组都退出，不留下还在跑的进程。 */
    async cleanup(): Promise<void> {
      for (const name of names) writeFileSync(join(gates, name), '')
      await Promise.all(started.map(run => run.done))
    },
  }
}

const QUEUED = '同一个仓库一次只跑一个整组'

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 记录里各工作区通过的整组。 */
const passedIn = (repo: string): string[] =>
  runs(repo)
    .filter(run => run.kind === 'full' && run.result === 'pass')
    .map(run => String(run.worktree))
    .sort()

describe('同一个仓库一次只跑一个整组', () => {
  test('别的工作区有整组在跑时，再起的排队：说明哪个工作区在跑，等它跑完才开始，说排了多久；两个都留下通过记录', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const a = w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      assert.match(b.out(), new RegExp(`^同一个仓库一次只跑一个整组：工作区 ${escape(w.roots.a)} 的整组正在跑（开始于 .+，进程 ${a.child.pid}），排队等它跑完再跑。$`, 'm'))
      assert.deepEqual(w.order(), ['start a'], 'b 排着队，它的命令没有开始')

      // 两个都放行：b 的命令不再被放行文件挡着，能挡住它的只有排队
      w.go('a', 'b')
      assert.equal(await a.done, 0, a.out())
      assert.equal(await b.done, 0, b.out())
      assert.deepEqual(w.order(), ['start a', 'full-end a', 'end a', 'start b', 'full-end b', 'end b'])
      assert.match(b.out(), /^排了 \d+秒，轮到了，开始跑。$/m)
      assert.deepEqual(passedIn(w.repo), [w.roots.a, w.roots.b].sort())
    } finally {
      await w.cleanup()
    }
  })

  test('先来先跑：三个工作区先后起整组，按起的先后依次跑', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b', 'c'])
    try {
      const a = w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      const c = w.full('c')
      await until('c 排队', () => c.out().includes(QUEUED))
      assert.match(c.out(), /前面一共 2 个，排队等它们跑完再跑。/)

      w.go('a', 'b', 'c')
      assert.deepEqual(await Promise.all([a.done, b.done, c.done]), [0, 0, 0], `${a.out()}\n${b.out()}\n${c.out()}`)
      assert.deepEqual(w.order(), ['start a', 'full-end a', 'end a', 'start b', 'full-end b', 'end b', 'start c', 'full-end c', 'end c'])
    } finally {
      await w.cleanup()
    }
  })

  test('排着队的整组：status 显示在排队、不是正在跑；停止门说整组在排队，等同一个仓库里别的整组跑完', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      handle({ hook_event_name: 'SessionStart', session_id: 'q', cwd: w.dirs.b }, Date.now(), 'claude')
      const b = w.full('b', { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'q' })
      await until('b 排队', () => b.out().includes(QUEUED))

      const status = testpace(w.dirs.b, ['status'], ENV).out
      assert.match(status, /在排队：整组，等同一个仓库里别的整组跑完再跑，开始排队于 .+（已排 \d+秒）/)
      assert.doesNotMatch(status, /正在跑：/)

      const stop = handle({ hook_event_name: 'Stop', session_id: 'q', cwd: w.dirs.b }, Date.now(), 'claude') as { reason?: string } | undefined
      assert.match(stop?.reason ?? '', /^这个工作区的整组在排队，等同一个仓库里别的整组跑完再跑（开始排队于 .+，已排 \d+秒）。/)
    } finally {
      await w.cleanup()
    }
  })

  test('排队时这份代码在别的工作区有了整组通过记录：轮到时不重跑，说有通过记录，退出码 0', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const a = w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      // 排队时把 b 的代码换成和 a 一样
      sh(w.dirs.b, `git checkout -q --detach ${sh(w.dirs.a, 'git rev-parse HEAD').trim()}`)

      w.go('a', 'b')
      assert.equal(await a.done, 0, a.out())
      assert.equal(await b.done, 0, b.out())
      assert.match(b.out(), /^排了 \d+秒，轮到时这份代码有整组通过记录（.+），不重跑。$/m)
      assert.deepEqual(w.order(), ['start a', 'full-end a', 'end a'], 'b 没有跑')
      assert.deepEqual(passedIn(w.repo), [w.roots.a])
    } finally {
      await w.cleanup()
    }
  })

  test('排队时代码改了：轮到时按改后的代码找测试，排队时加的测试也跑到，没过就不留通过记录', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const a = w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      // 排队时在 b 加一个没过的测试并提交
      writeFileSync(join(w.dirs.b, 'tests', 'added.test.mjs'), "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\n\ntest('added while queued', () => {\n  assert.equal(1, 2)\n})\n")
      commit(w.dirs.b, 'added')

      w.go('a', 'b')
      assert.equal(await a.done, 0, a.out())
      assert.equal(await b.done, 1, b.out())
      assert.match(b.out(), /^整组失败：全部测试（3 个文件）没通过/m)
      assert.deepEqual(passedIn(w.repo), [w.roots.a], 'b 改后的代码没有通过记录')
    } finally {
      await w.cleanup()
    }
  })

  test('前面整组的 testpace 被强杀、测试进程组还在跑：排着的继续等，进程组结束后才开始', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const a = w.full('a')
      const running = join(w.repo, '.git', 'testpace', 'running')
      await until('a 的测试进程组登记上', () => w.order().includes('start a') && /"group"/.test(sh(running, 'cat *.json 2>/dev/null || true')))
      a.child.kill('SIGKILL')
      await a.done

      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      assert.match(b.out(), new RegExp(`工作区 ${escape(w.roots.a)} 的整组正在跑（开始于 .+，起它的 testpace 已经退出，测试进程组 \\d+ 还在跑`))

      w.go('a', 'b')
      assert.equal(await b.done, 0, b.out())
      // a 只剩下检查那一段的进程组（testpace 没了，不会再起跑测试的那段）：它写完结束标记，b 才开始
      assert.deepEqual(w.order(), ['start a', 'full-end a', 'start b', 'full-end b', 'end b'])
      assert.match(b.out(), /^排了 \d+秒，轮到了，开始跑。$/m)
    } finally {
      await w.cleanup()
    }
  })

  test('两个工作区几乎同时起整组，也是一个跑完另一个才跑', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const both = [w.full('a'), w.full('b')]
      await until('一个开始、另一个排队', () => w.order().length === 1 && both.some(run => run.out().includes(QUEUED)))
      const first = w.order()[0]?.replace('start ', '') ?? ''
      const second = first === 'a' ? 'b' : 'a'

      w.go('a', 'b')
      assert.deepEqual(await Promise.all(both.map(run => run.done)), [0, 0], both.map(run => run.out()).join('\n'))
      assert.deepEqual(w.order(), [`start ${first}`, `full-end ${first}`, `end ${first}`, `start ${second}`, `full-end ${second}`, `end ${second}`])
      assert.deepEqual(passedIn(w.repo), [w.roots.a, w.roots.b].sort())
    } finally {
      await w.cleanup()
    }
  })

  test('只排整组：别的工作区有整组在跑时，files 照常跑，不排队', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      // 排了队的话会一直等到超时被杀掉（a 还没放行）
      const files = spawnSync(BIN, ['files', 'tests/format.test.mjs'], { cwd: w.dirs.b, env: ENV, encoding: 'utf8', timeout: 30_000 })
      const out = files.stdout + files.stderr
      assert.equal(files.status, 0, out)
      assert.doesNotMatch(out, /排队/)
      assert.deepEqual(w.order(), ['start a', 'end b'], 'a 的整组还卡着时 b 的 files 已经跑完')
    } finally {
      await w.cleanup()
    }
  })

  test('没有排队标记的整组登记（老版本 testpace 起的）也当在跑：后起的整组排队，等它结束才跑', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    // 老版本在 a 跑着整组：登记里没有 queued，进程是一个等放行、结束时记下标记的 sh
    const order = join(w.dirs.a, '..', 'order.log')
    const gate = join(w.dirs.a, '..', 'go', 'legacy')
    const legacy = spawn('/bin/sh', ['-c', `while [ ! -f '${gate}' ]; do sleep 0.1; done; echo 'end legacy' >> '${order}'`])
    const legacyDone = new Promise(resolve => legacy.on('exit', resolve))
    const store = new Store(join(w.repo, '.git'))
    try {
      assert.equal(store.claim({ id: 'old', kind: 'full', pid: legacy.pid ?? 0, worktree: w.roots.a, tree: 't', startedAt: Date.now(), log: '/dev/null' }), undefined)
      assert.doesNotMatch(sh(join(w.repo, '.git', 'testpace', 'running'), 'cat *.json'), /queued/)

      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      assert.match(b.out(), new RegExp(`工作区 ${escape(w.roots.a)} 的整组正在跑（开始于 .+，进程 ${legacy.pid}）`))

      w.go('b', 'legacy')
      assert.equal(await b.done, 0, b.out())
      assert.deepEqual(w.order(), ['end legacy', 'start b', 'full-end b', 'end b'])
      assert.match(b.out(), /^排了 \d+秒，轮到了，开始跑。$/m)
    } finally {
      writeFileSync(gate, '')
      await legacyDone
      await w.cleanup()
    }
  })

  test('留下的整组登记的进程号被后起的别的进程用上了：不当在跑，后起的整组不排队', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    // a 的整组早被杀掉，登记留着；进程号绕了一圈，现在属于一个后起的进程（用一个等放行的 sh 代替）
    const gate = join(w.dirs.a, '..', 'go', 'other')
    const other = spawn('/bin/sh', ['-c', `while [ ! -f '${gate}' ]; do sleep 0.1; done`])
    const otherDone = new Promise(resolve => other.on('exit', resolve))
    const store = new Store(join(w.repo, '.git'))
    try {
      assert.equal(store.claim({ id: 'gone', kind: 'full', pid: other.pid ?? 0, worktree: w.roots.a, tree: 't', startedAt: Date.now() - 3_600_000, log: '/dev/null' }), undefined)
      w.go('b')
      const b = w.full('b')
      let exited = false
      void b.done.then(() => (exited = true))
      await until('b 跑完或排队', () => exited || b.out().includes(QUEUED))
      // 排了队就会一直等那个进程：先断言，没过时 finally 放行它，b 才结束
      assert.doesNotMatch(b.out(), /排队/)
      assert.equal(await b.done, 0, b.out())
    } finally {
      writeFileSync(gate, '')
      await otherDone
      await w.cleanup()
    }
  })

  test('排着队的整组代码改了：用它原来那份代码起的整组不当作"别处在跑同一份代码"挡回，照样排队、轮到了跑', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b', 'c'])
    try {
      const a = w.full('a')
      await until('a 的整组开始', () => w.order().includes('start a'))
      const b = w.full('b')
      await until('b 排队', () => b.out().includes(QUEUED))
      const before = sh(w.dirs.b, 'git rev-parse HEAD').trim()
      // b 排队时代码改了；c 换成 b 原来那份代码：b 轮到时跑的是改后的，原来那份要靠 c 自己跑
      writeFileSync(join(w.dirs.b, 'src', 'later.mjs'), 'export const later = 1\n')
      commit(w.dirs.b, 'later')
      sh(w.dirs.c, `git checkout -q --detach ${before}`)
      const c = w.full('c')
      let exited = false
      void c.done.then(() => (exited = true))
      await until('c 排队或退出', () => exited || c.out().includes(QUEUED))
      assert.equal(exited, false, c.out())

      w.go('a', 'b', 'c')
      assert.deepEqual(await Promise.all([a.done, b.done, c.done]), [0, 0, 0], [a.out(), b.out(), c.out()].join('\n'))
      assert.deepEqual(passedIn(w.repo), [w.roots.a, w.roots.b, w.roots.c].sort())
    } finally {
      await w.cleanup()
    }
  })
})
