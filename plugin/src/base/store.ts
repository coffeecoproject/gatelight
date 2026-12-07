// 结果记录：放在仓库共用的 .git/testpace/ 下，不进版本库，也不影响工作区内容哈希。
//   runs.jsonl   每次运行一行，只追加
//   running/     每个工作区正在跑的命令一份，结束时删掉；等着用整组结果的会话另记一份；整组轮到谁跑（full.turn）；
//                批量合并轮到谁合（land.turn），等着合的分支登记成 kind 为 land 的一份（land.ts）
//   landing/     批量合并给每个登记的结果，等着的 testpace land 读到后删掉
//   logs/        每次运行的完整输出
//   flaky/       时好时坏的测试的名单，一个测试一份（所有工作区共用）
//   rounds/      每个工作区里各测试连着几轮没过
//   durations.json  每个测试平时跑多久（所有工作区共用）

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentKind } from './agent.ts'

export type RunResult = 'pass' | 'fail'

/**
 * 一次运行的记录。这里是底座认的字段；模块跑的命令可以带自己的字段（见各模块自己的记录类型），底座原样存取。
 * kind 是跑的什么：整组是 full，别的由模块定。
 */
export interface RunRecord {
  id: string
  kind: string
  worktree: string
  branch?: string
  head?: string
  /** 开始跑时工作区完整内容的哈希（git 树 id）。 */
  tree: string
  /** 跑完时的哈希；和 tree 不同说明跑的过程中代码改过，这次结果不能当通过记录。 */
  treeAtEnd: string
  startedAt: number
  durationMs: number
  /** 跑的时候机器的负载（execute.ts 的 Execution.load）。旧版本写的记录没有。 */
  load?: number
  exitCode: number | null
  result: RunResult
  /** 起这次整组的 agent 会话；用户在终端里起的、或 agent 没给会话号的没有。 */
  session?: string
  /** 跑这次的 agent；用户在终端里跑的没有。旧版本写的记录也没有。 */
  agent?: AgentKind
  /** 跑这次的 testpace 版本。旧版本写的记录没有。 */
  version?: string
  /** 想跑整组时发现它已经在跑、等着用它结果的其他会话。 */
  waiting?: string[]
  /** 整组各段的耗时，按跑的顺序；一段没过，后面的没有跑，就没有。旧版本写的记录没有。 */
  steps?: RunStep[]
  /** 整组跑完按各模块交回的东西核对出的问题（module.ts 的 FullPart.finish）。有一段没过时也记，那时不算进结果。 */
  problems?: string[]
  /** 整组只重跑了同一份代码上这一次整组没过（和停下没跑到）的部分（full.ts 的 rerunPart）：那次别的段、那一段里别的都过了。 */
  rerunOf?: string
  log: string
}

/** 整组的一段：模块交的（kind、name 由模块定，见 module.ts 的 FullStep）。name 是耗时报告里的名字，旧版本写的记录没有。 */
export interface RunStep {
  kind: string
  name?: string
  durationMs: number
}

/** testpace 跑项目命令时占着工作区的登记。 */
export interface RunMarker {
  id: string
  /** 跑的什么：整组是 full，别的由模块定。 */
  kind: string
  /** testpace 进程。 */
  pid: number
  /** 测试命令的进程组：testpace 被强杀后测试可能还在跑，看它才知道这个工作区是不是真的空出来了。 */
  group?: number
  /** 记下进程组的时间：组长得是这之前起的，之后才起、用上同一个号的是别的进程（markerAlive）。 */
  groupAt?: number
  worktree: string
  tree: string
  /** 开始跑的时间；还在排队的整组是开始排队的时间。 */
  startedAt: number
  /** 整组还在排队：同一个仓库里别的工作区的整组跑完、轮到它才跑（full.ts）。 */
  queued?: boolean
  /** 同 RunRecord.session。 */
  session?: string
  /** 批量合并登记的分支和提交（kind 为 land）：只合登记时的这个提交，之后再提交的要重新登记。 */
  branch?: string
  commit?: string
  log: string
}

/** 批量合并给一个登记的结果（land.ts）。text 是交给等着的会话的话。 */
export interface LandResult {
  status: 'landed' | 'failed' | 'conflict' | 'stopped'
  text: string
}

export interface SessionState {
  startedAt: number
  /** 会话开始时本地和远程默认分支（引用 → 提交）：之后变了才检查落地的代码有没有整组通过记录。 */
  tipsAtStart: Record<string, string>
  /** 已经提示过的、没有整组通过记录的默认分支提交。 */
  warned: string[]
  /** 已经给这个会话说过这个仓库的测试节奏。 */
  rhythm?: boolean
  /** 这个会话在各工作区最近一次看到整组结果的时间（跑了 testpace status，或在前台等到了 testpace full）。 */
  read?: Record<string, number>
  /** 这个会话在各工作区最近一次起 testpace full 或 testpace land 是不是放到了 Claude Code 的后台：是的话那条后台命令结束时 Claude Code 会叫醒会话（stop.ts）。 */
  background?: Record<string, boolean>
  /**
   * 这个会话在哪些工作区干活：会话所在目录的工作区，和用改文件的工具（Claude Code 的 Edit、Write、MultiEdit，Codex 的 apply_patch）改过文件的工作区。停止门只为这些工作区问各模块还有什么没处理完（stop.ts）；
   * 只在命令里 cd 进去看过的工作区不算，那里后来的改动是别的会话的。
   */
  worked?: string[]
  /** 这个会话在各工作区动过几次手：用改文件的工具改了那里的文件，或在那里跑了不只是 gatelight 检查的命令（hook.ts 的 noteActing）。 */
  acted?: Record<string, number>
  /** 停止门上次为各项拦下时（工作区 + 项，见 stop.ts）这个会话在那个工作区动过几次手：之后没再动手，同一项不再拦。 */
  blockedActs?: Record<string, number>
  /** 停止门拦过的：running:<运行 id>（还在跑时拦过）、unread:<运行 id>（跑完没看结果时拦过）、flaky:<testKey>（认出的时好时坏测试）。每种只拦一次。 */
  blocked?: string[]
  /** 执行命令之前只能拒绝、不能只加一句话的 agent（Antigravity）：为了说这几段提示已经拦过一次命令，同样的不再拦（hook.ts）。 */
  refused?: string[]
}

/** 占了轮次、还没登记工作区的整组，这么久之内算在跑（占轮次和登记之间只隔几毫秒；进程号会被别的进程重用，不能一直认）。 */
const TURN_CLAIM_MS = 60_000

/** 会话记录留多久。 */
export const SESSION_KEEP_MS = 7 * 24 * 3600 * 1000

/** 按工作区存的文件用它当文件名。 */
export function worktreeKey(worktree: string): string {
  return createHash('sha1').update(worktree).digest('hex').slice(0, 16)
}

/** 日志文件名以开始时间开头，按名字排序就是按时间排序。 */
export const KEEP_LOGS = 200

export class Store {
  readonly dir: string

  constructor(gitCommonDir: string) {
    this.dir = join(gitCommonDir, 'testpace')
  }

  private get runsFile(): string {
    return join(this.dir, 'runs.jsonl')
  }

  private get runningDir(): string {
    return join(this.dir, 'running')
  }

  /** 新一次运行的日志路径。只留最近 KEEP_LOGS 份，更早的删掉；runs.jsonl 里的记录不删。 */
  logPath(id: string): string {
    const dir = join(this.dir, 'logs')
    mkdirSync(dir, { recursive: true })
    const logs = readdirSync(dir).filter(name => name.endsWith('.log')).sort()
    for (const name of logs.slice(0, Math.max(0, logs.length - (KEEP_LOGS - 1)))) rmSync(join(dir, name), { force: true })
    return join(dir, `${id}.log`)
  }

  appendRun(record: RunRecord): void {
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(this.runsFile, `${JSON.stringify(record)}\n`)
  }

  readRuns(): RunRecord[] {
    if (!existsSync(this.runsFile)) return []
    const runs: RunRecord[] = []
    for (const line of readFileSync(this.runsFile, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        runs.push(JSON.parse(line) as RunRecord)
      } catch {
        // 写到一半的行（进程被杀）跳过
      }
    }
    return runs
  }

  private markerPath(worktree: string): string {
    return join(this.runningDir, `${worktreeKey(worktree)}.json`)
  }

  /**
   * 占住这个工作区来跑 marker 这次命令：原子地创建这个工作区唯一的一份登记。
   * 已经有在跑的，返回它，不占；登记的进程都不在了的（被强杀、机器重启）清掉再占。
   */
  claim(marker: RunMarker): RunMarker | undefined {
    return this.take(this.markerPath(marker.worktree), marker, markerAlive)
  }

  private get turnPath(): string {
    return join(this.runningDir, 'full.turn')
  }

  /**
   * 轮到 marker 这次整组跑：同一个仓库同一时间只有一个整组在跑。已经轮到别的、它还在跑的，返回它，不占；
   * 占着的整组已经结束（工作区的登记没了、换成了别的、进程都不在了）的，清掉再占。
   * 前面没有整组时先占轮次再登记工作区（full.ts），中间那一会儿还没有登记：占的进程还在、刚占不久的也算在跑。
   */
  takeTurn(marker: RunMarker): RunMarker | undefined {
    return this.take(this.turnPath, marker, turn => {
      const holder = readMarker(this.markerPath(turn.worktree))
      if (holder?.id === turn.id) return markerAlive(holder)
      return Date.now() - turn.startedAt < TURN_CLAIM_MS && testpaceAlive(turn)
    })
  }

  /** 这次整组跑完，让出来。 */
  giveTurn(id: string): void {
    if (readMarker(this.turnPath)?.id === id) rmSync(this.turnPath, { force: true })
  }

  private get landTurnPath(): string {
    return join(this.runningDir, 'land.turn')
  }

  /** 轮到 marker 这个登记来合一批：同一个仓库同一时间只合一批。别的 testpace land 进程正在合的，返回它，不占。 */
  takeLandTurn(marker: RunMarker): RunMarker | undefined {
    return this.take(this.landTurnPath, marker, testpaceAlive)
  }

  giveLandTurn(id: string): void {
    if (readMarker(this.landTurnPath)?.id === id) rmSync(this.landTurnPath, { force: true })
  }

  /** 正在合一批的 testpace land。 */
  landing(): RunMarker | undefined {
    const turn = readMarker(this.landTurnPath)
    return turn && testpaceAlive(turn) ? turn : undefined
  }

  private landResultPath(id: string): string {
    return join(this.dir, 'landing', `${id}.json`)
  }

  landResult(id: string): LandResult | undefined {
    try {
      return JSON.parse(readFileSync(this.landResultPath(id), 'utf8')) as LandResult
    } catch {
      return undefined
    }
  }

  setLandResult(id: string, result: LandResult): void {
    mkdirSync(join(this.dir, 'landing'), { recursive: true })
    writeWhole(this.landResultPath(id), JSON.stringify(result))
  }

  clearLandResult(id: string): void {
    rmSync(this.landResultPath(id), { force: true })
  }

  /**
   * 原子地在 path 放下 marker。那里已经有、alive 认它还在用的，返回它，不放；不在用的（被强杀、机器重启）清掉再放。
   */
  private take(path: string, marker: RunMarker, alive: (existing: RunMarker) => boolean): RunMarker | undefined {
    mkdirSync(this.runningDir, { recursive: true })
    // 先写好一份完整的，再用 link 原子地放到位：别人看到的登记总是完整的，不会把写了一半的当成坏了清掉
    const ready = tempPath(path)
    writeFileSync(ready, JSON.stringify(marker))
    try {
      for (;;) {
        try {
          linkSync(ready, path)
          return undefined
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const existing = readMarker(path)
        if (existing && alive(existing)) return existing
        // 清掉过期的登记：先改名挪开再核对，挪走的要是别人刚占上的，放回去
        const moved = tempPath(path)
        try {
          renameSync(path, moved)
        } catch {
          continue
        }
        const taken = readMarker(moved)
        if (taken && alive(taken)) {
          try {
            linkSync(moved, path)
          } catch {
            // 又有别人占上了，下一轮看它
          }
        }
        rmSync(moved, { force: true })
      }
    } finally {
      rmSync(ready, { force: true })
    }
  }

  /** 更新自己占着的登记（比如记下测试的进程组）。整份换掉，别人读不到写了一半的。 */
  update(worktree: string, id: string, change: Partial<RunMarker>): void {
    const path = this.markerPath(worktree)
    const marker = readMarker(path)
    if (marker?.id !== id) return
    writeWhole(path, JSON.stringify({ ...marker, ...change }))
  }

  /** 放开这个工作区，返回等着用这次结果的会话（还没被 takeWaiting 拿走的）。 */
  release(worktree: string, id: string): string[] {
    // 先把等待名单整个挪走再放开工作区：放开之后下一次运行的等待记录写进新的名单，不会被这里删掉
    const sessions = this.takeWaiting(worktree, id)
    const path = this.markerPath(worktree)
    if (readMarker(path)?.id === id) rmSync(path, { force: true })
    return sessions
  }

  /** 拿走等着用这次结果的会话（整个名单挪开），工作区还占着：整组先写下记录再放开（full.ts）。 */
  takeWaiting(worktree: string, id: string): string[] {
    const waitingPath = this.waitingPath(worktree)
    const taken = tempPath(waitingPath)
    let lines: string[] = []
    try {
      renameSync(waitingPath, taken)
      lines = readFileSync(taken, 'utf8').split('\n')
      rmSync(taken, { force: true })
    } catch {
      // 没有人等
    }
    const sessions = lines.filter(line => line.startsWith(`${id} `)).map(line => line.slice(id.length + 1))
    return [...new Set(sessions)]
  }

  /** 记下这个会话在等这个工作区正在跑的那次结果（只追加一行，不改登记）。 */
  waitOn(marker: RunMarker, session: string): void {
    if (marker.session === session) return
    appendFileSync(this.waitingPath(marker.worktree), `${marker.id} ${session}\n`)
  }

  private waitingPath(worktree: string): string {
    return join(this.runningDir, `${worktreeKey(worktree)}.waiting`)
  }

  /** 正在等这次运行结果的会话。 */
  waiting(marker: RunMarker): string[] {
    const path = this.waitingPath(marker.worktree)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => line.startsWith(`${marker.id} `))
      .map(line => line.slice(marker.id.length + 1))
  }

  /** 这个会话看到了这个工作区的整组结果。 */
  markRead(id: string, worktree: string, at: number, tips: () => Record<string, string>): void {
    const state = this.session(id, at, tips)
    this.saveSession(id, { ...state, read: { ...state.read, [worktree]: at } })
  }

  /** 会话第一次被 testpace 看到时的状态。第一次读时记下现在和 tips() 给的默认分支最新提交。 */
  session(id: string, now: number, tips: () => Record<string, string> = () => ({})): SessionState {
    const dir = join(this.dir, 'sessions')
    const path = join(dir, `${id.replace(/[^\w.-]/g, '_')}.json`)
    if (existsSync(path)) {
      try {
        const state = JSON.parse(readFileSync(path, 'utf8')) as SessionState
        // 写坏了、或是旧版本的格式，就重新开始
        if (typeof state.tipsAtStart === 'object' && state.tipsAtStart !== null && Array.isArray(state.warned)) return state
      } catch {
        // 同上
      }
    }
    mkdirSync(dir, { recursive: true })
    // 只看 .json：别的进程正在写的临时文件不碰
    for (const name of readdirSync(dir).filter(name => name.endsWith('.json'))) {
      const file = join(dir, name)
      try {
        if (now - (JSON.parse(readFileSync(file, 'utf8')) as SessionState).startedAt > SESSION_KEEP_MS) rmSync(file, { force: true })
      } catch {
        rmSync(file, { force: true })
      }
    }
    const state: SessionState = { startedAt: now, tipsAtStart: tips(), warned: [] }
    writeWhole(path, JSON.stringify(state))
    return state
  }

  saveSession(id: string, state: SessionState): void {
    const dir = join(this.dir, 'sessions')
    mkdirSync(dir, { recursive: true })
    writeWhole(join(dir, `${id.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify(state))
  }

  /** 各工作区正在跑的命令。进程都不在了的登记不算，留给下一次 claim 清掉。 */
  running(): RunMarker[] {
    if (!existsSync(this.runningDir)) return []
    return readdirSync(this.runningDir)
      .filter(name => name.endsWith('.json'))
      .map(name => readMarker(join(this.runningDir, name)))
      .filter((marker): marker is RunMarker => marker !== undefined && markerAlive(marker))
  }
}

/** 和 path 同目录、不会撞名的临时文件名（同目录才能原子地 rename、link）。 */
function tempPath(path: string): string {
  return `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
}

/**
 * 整份换掉一个文件：先写到同目录的临时文件再改名。同一会话的几个 hook 会同时读写这些状态文件，
 * 直接覆盖写时别人可能读到写了一半的，当成坏了重新开始。
 */
export function writeWhole(path: string, text: string): void {
  const next = tempPath(path)
  writeFileSync(next, text)
  renameSync(next, path)
}

function readMarker(path: string): RunMarker | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as RunMarker
  } catch {
    return undefined
  }
}

/**
 * 登记的 testpace 进程或测试的进程组还有一个在。进程号会被重用（忙的机器上一两个小时就绕一圈）：被杀掉的运行留下的登记，
 * 进程号被后起的长期进程用上了，不能一直当它在跑，否则整个仓库的整组都排在它后面（full.ts）。
 */
function markerAlive(marker: RunMarker): boolean {
  return testpaceAlive(marker) || (marker.group !== undefined && groupAlive(marker.group, marker.groupAt))
}

/** 登记的 testpace 进程还在：同一个进程号上、登记之后才起的进程不算。 */
export function testpaceAlive(marker: RunMarker): boolean {
  if (!processAlive(marker.pid)) return false
  const start = processInfo(marker.pid)?.start
  return start === undefined || start <= marker.startedAt
}

/** 测试的进程组还在。组长还在的，得是 at（记下进程组时）之前起的；组长已经退出、组里还有进程的，照旧算在。 */
function groupAlive(group: number, at: number | undefined): boolean {
  if (!processAlive(-group)) return false
  if (at === undefined) return true
  const leader = processInfo(group)
  return leader === undefined || leader.group !== group || leader.start <= at
}

/** 进程什么时候起的（ps 的 lstart 只到秒，舍掉的零头只会让它显得早一点）、在哪个进程组。查不到给 undefined，按查不到的照旧算。 */
function processInfo(pid: number): { start: number; group: number } | undefined {
  const ps = spawnSync('ps', ['-o', 'pgid=,lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  const match = ps.status === 0 ? /^\s*(\d+)\s+(.+?)\s*$/.exec(ps.stdout) : null
  const start = match ? Date.parse(match[2] as string) : Number.NaN
  return match && !Number.isNaN(start) ? { start, group: Number(match[1]) } : undefined
}

/** 进程（pid 为负时是进程组）还在。 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function newRunId(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return `${stamp}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
}
