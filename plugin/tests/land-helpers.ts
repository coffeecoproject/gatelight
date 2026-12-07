// testpace land（批量合并）的测试共用：在示例项目的副本上真的跑命令。一个仓库开几个工作区（git worktree），各在自己的分支上提交，
// 起 testpace land，看默认分支动没动、哪些分支落地、各自的结果和退出码、工作区恢复成什么样。
// 每个分支都加一个 src/<分支名>.mjs：整组的命令每次从头跑时把 src 下有哪些分支记进共用的文件（看出每次合了哪些分支），
// 第 n 次从头跑等放行文件 go/n（或 go/all）出现再往下跑。要几个分支进同一批时，测试自己先占住"轮到谁合"（假装有一批在合），
// 让它们登记、等着，再放开。

import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../src/base/store.ts'
import { BIN, commit, sampleRepo, setConfig, sh, tempDir, withoutLayermap } from './helpers.ts'

// 没有 layermap：整组的段固定，结果不随本机装没装 layermap 变
export const ENV = withoutLayermap()

/** 按条件轮询，等不到就失败（只防挂死，条件满足立刻往下走）。 */
export async function until(what: string, condition: () => boolean, limitMs = 45_000): Promise<void> {
  const deadline = Date.now() + limitMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

export const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const FAILING = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\n\ntest('坏了', () => {\n  assert.equal(1, 2)\n})\n"

export interface Land {
  name: string
  child: ChildProcess
  out: () => string
  done: Promise<number | null>
}

interface Options {
  /** 起点仓库（比如合并门在把关的）。 */
  repo?: string
  /** 和配置一起提交在默认分支上的文件。 */
  main?: Record<string, string>
  /** 分支在 src/<分支名>.mjs 之外另改的文件（路径 → 内容）。 */
  extra?: Record<string, Record<string, string>>
}

/** 示例项目的原文件，分支往它末尾加一行时用。 */
export const original = (repo: string, file: string): string => readFileSync(join(repo, file), 'utf8')

export function workspaces(names: string[], options: Options = {}) {
  const repo = options.repo ?? sampleRepo()
  const base = tempDir('testpace-land-')
  const order = join(base, 'order.log')
  const gates = join(base, 'go')
  mkdirSync(gates)
  setConfig(repo, {
    files: 'testpace run node-test',
    full: [
      `n=$(($(cat '${order}' 2>/dev/null | wc -l) + 1))`,
      `echo "start $(ls src | tr '\\n' ' ')" >> '${order}'`,
      `while [ ! -f '${gates}'/$n ] && [ ! -f '${gates}'/all ]; do sleep 0.1; done`,
      'node scripts/full.mjs',
    ].join('; '),
  })
  for (const [file, text] of Object.entries(options.main ?? {})) writeFileSync(join(repo, file), text)
  commit(repo, '配置')
  const dirs: Record<string, string> = {}
  const roots: Record<string, string> = {}
  for (const name of names) {
    const dir = join(base, name)
    sh(repo, `git worktree add -q -b ${name} '${dir}'`)
    writeFileSync(join(dir, 'src', `${name}.mjs`), `export const ${name} = 1\n`)
    for (const [file, text] of Object.entries(options.extra?.[name] ?? {})) writeFileSync(join(dir, file), text)
    commit(dir, name)
    dirs[name] = dir
    // testpace 按 git 给的根目录记工作区（macOS 上临时目录的真实路径在 /private 下）
    roots[name] = sh(dir, 'git rev-parse --show-toplevel').trim()
  }
  const root = sh(repo, 'git rev-parse --show-toplevel').trim()
  const store = new Store(join(repo, '.git'))
  const started: Land[] = []
  let held = false
  const w = {
    repo,
    root,
    dirs,
    roots,
    store,
    /** 每次从头跑整组时合了哪些分支（src 下示例项目自己的文件之外的，排好序、空格隔开），按跑的先后。 */
    order: (): string[] =>
      (existsSync(order) ? readFileSync(order, 'utf8').trim().split('\n').filter(Boolean) : []).map(line =>
        line
          .split(' ')
          .slice(1)
          .filter(file => file.endsWith('.mjs') && !['format.mjs', 'price.mjs'].includes(file))
          .map(file => file.replace(/\.mjs$/, ''))
          .sort()
          .join(' '),
      ),
    /** 放行第 n 次从头跑的整组。 */
    go: (n: number): void => writeFileSync(join(gates, String(n)), ''),
    goAll: (): void => writeFileSync(join(gates, 'all'), ''),
    land(name: string, env: NodeJS.ProcessEnv = ENV): Land {
      const child = spawn(BIN, ['land'], { cwd: dirs[name], env })
      let out = ''
      child.stdout?.on('data', chunk => (out += chunk))
      child.stderr?.on('data', chunk => (out += chunk))
      const done = new Promise<number | null>(resolve => child.on('close', resolve))
      const run = { name, child, out: () => out, done }
      started.push(run)
      return run
    },
    /** 假装别处有一批在合：先占住轮次，这时登记的分支都等着，放开后一起进下一批。 */
    hold(): void {
      assert.equal(store.takeLandTurn({ id: 'hold', kind: 'land', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), log: '/dev/null' }), undefined)
      held = true
    },
    release(): void {
      store.giveLandTurn('hold')
      held = false
    },
    /** 一个个登记（等它说归下一批再起下一个），登记的先后就是给的先后。 */
    async queue(...which: string[]): Promise<Land[]> {
      const lands: Land[] = []
      for (const name of which) {
        const land = w.land(name)
        await until(`${name} 登记、等着`, () => land.out().includes('归下一批'))
        lands.push(land)
      }
      return lands
    },
    /** 合这一批的进程（说了"轮到这个工作区来合"的）。 */
    async leader(lands: Land[]): Promise<Land> {
      await until('有一个来合', () => lands.some(land => land.out().includes('轮到这个工作区来合')))
      return lands.find(land => land.out().includes('轮到这个工作区来合'))!
    },
    /** 第 n 次从头跑的整组停在放行文件前：记下了这次合了哪些分支，登记里有了测试的进程组（中断处理已经挂好）。 */
    async suiteWaiting(n: number): Promise<void> {
      await until(`第 ${n} 次整组跑起来`, () => w.order().length === n && store.running().some(marker => marker.kind === 'full' && marker.group !== undefined))
    },
    /** 默认分支上 src 里有哪些分支加的文件。 */
    landed: (): string[] =>
      sh(repo, 'git ls-tree --name-only main src/')
        .trim()
        .split('\n')
        .map(path => path.replace(/^src\//, '').replace(/\.mjs$/, ''))
        .filter(name => !['format', 'price'].includes(name))
        .sort(),
    mainCommit: (): string => sh(repo, 'git rev-parse main').trim(),
    /** 合完的样子：各工作区回到自己的分支、没有改动，临时的合并分支删掉了，没有登记和轮次留下。 */
    restored(): void {
      for (const name of names) {
        assert.equal(sh(dirs[name]!, 'git rev-parse --abbrev-ref HEAD').trim(), name, `${name} 的工作区回到自己的分支`)
        assert.equal(sh(dirs[name]!, 'git status --porcelain'), '', `${name} 的工作区没有改动`)
      }
      assert.equal(sh(repo, 'git for-each-ref refs/heads/merge/'), '', '临时的合并分支删掉了')
      assert.deepEqual(store.running(), [], '没有登记留下')
      assert.equal(store.landing(), undefined, '没有在合的')
    },
    /** 测试结束（包括断言没过）时放行所有整组、放开轮次、中断还在等的，等起过的进程都退出。 */
    async cleanup(): Promise<void> {
      w.goAll()
      if (held) w.release()
      for (const run of started) if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGINT')
      await Promise.all(started.map(run => run.done))
    },
  }
  return w
}

export type Workspaces = ReturnType<typeof workspaces>

/** 落地的那句：分支、和谁一起、默认分支到了哪个提交（返回它）。 */
export function landedTip(land: Land, together: string[]): string {
  const joined = together.length > 0 ? `，和 ${together.map(escape).join('、')} 一起` : ''
  const match = land.out().match(new RegExp(`^已落地：分支 ${land.name}（[0-9a-f]{10}）${joined}合进了 main（([0-9a-f]{10})），整组用时 \\d+秒\\n日志：.+\\.log$`, 'm'))
  assert.ok(match, land.out())
  assert.match(land.out(), /^要推送的先问用户/m)
  return match[1]!
}
