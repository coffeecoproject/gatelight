// 整组（testpace full）的编排：底座跑、底座记录，跑什么由各模块交的各段决定（module.ts 的 fullPart）。
// 检查随插件一起装，没有在本机另外登记检查的入口：模块的顺序就是各段的顺序（src/modules.ts）。

import { appendFileSync, existsSync, statSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { countedIgnore, loadContract } from './contract.ts'
import { type Execution, execute, joined } from './execute.ts'
import { EXIT } from './exit.ts'
import { duration, short } from './format.ts'
import { changedPaths, currentBranch, headCommit, workTreeId } from './git.ts'
import { type FullPart, type FullStep, modules } from './module.ts'
import { busyText, coverageOf, describeCoverage, failureText, type Repo, runner, started } from './repo.ts'
import { newRunId, type RunMarker, type RunRecord, type RunStep } from './store.ts'
import { VERSION } from './version.ts'

/**
 * testpace full：依次跑各模块交的各段，便宜的在前，一段没过就停；都过了、跑的过程中内容没变，
 * 才留下这份内容的整组通过记录。同一份代码上一轮只在最后那个模块里没过的，只重跑没过的部分（rerunPart）。
 * sessionId 是起这次整组的 agent 会话（停止门只拦起它的会话和等着用它结果的会话）。
 */
export async function full(ctx: Repo, sessionId: string | undefined): Promise<number> {
  return (await fullOutcome(ctx, sessionId)).code
}

/** 一次整组的结论：批量合并（land.ts）据此决定落地、只重跑、拆开找分支还是停下。 */
export interface FullOutcome {
  code: number
  /** 这次跑了、写下的记录。没跑的（已有通过记录、工作区被占、配置有问题、被中断）没有。 */
  record?: RunRecord
  /** 没过，代码不改再跑一次就只重跑没过的部分（rerunPart）。 */
  rerun?: boolean
  /** 没过不算代码的问题时的原因（模块的 FullPart.excuse，比如大面积没过、机器忙时超时）。 */
  excuse?: string
  /** 最后说给 agent 的那段话。 */
  text: string
}

/** 整组说的话往哪里说：命令行里是标准输出和标准错误；批量合并时写进它的日志，不说给 agent（那些话是给手动跑整组的）。 */
interface Say {
  out: (text: string) => void
  err: (text: string) => void
}

/** 说出结论，连同退出码一起交回。 */
function told(code: number, text: string, print: (text: string) => void): FullOutcome {
  print(text)
  return { code, text }
}

/** print：整组说的话都交给它；不给时照命令行说。 */
export async function fullOutcome(ctx: Repo, sessionId: string | undefined, print?: (text: string) => void): Promise<FullOutcome> {
  const say: Say = { out: print ?? console.log, err: print ?? console.error }
  const collected = collect(ctx, false)
  if ('problem' in collected) return told(EXIT.usage, `没法跑整组：${collected.problem}`, say.err)
  let dispose = collected.dispose
  const recollect = (): Collected | { problem: string } => {
    dispose()
    const again = collect(ctx, false)
    dispose = 'problem' in again ? () => {} : again.dispose
    return again
  }
  try {
    return await run(ctx, sessionId, collected, recollect, say)
  } finally {
    dispose()
  }
}

interface Collected {
  parts: FullPart[]
  ignore: string[]
  dispose: () => void
}

/** 各模块这一轮的部分。约定有问题，或哪个模块现在跑不了（没接入、没有要跑的）：给出原因，不跑。 */
function collect(ctx: Repo, checksOnly: boolean): Collected | { problem: string } {
  const contract = loadContract(ctx.root)
  const parts: FullPart[] = []
  const dispose = (): void => parts.forEach(part => part.dispose?.())
  let problem = contract?.problems.length ? contract.problems.join('；') : undefined
  for (const module of modules()) {
    if (problem !== undefined) break
    const part = module.fullPart?.(ctx, checksOnly)
    if (!part) continue
    if ('problem' in part) problem = part.problem
    else parts.push(part)
  }
  if (problem === undefined && parts.length === 0) problem = '没有哪个模块有要跑的'
  if (problem !== undefined) {
    dispose()
    return { problem }
  }
  return { parts, ignore: countedIgnore(ctx.root, contract).rules, dispose }
}

/**
 * testpace checks：只跑整组里测试以外的检查（各模块的检查、项目 full 里的检查），一段没过就停。
 * 合并前在分支上先跑：这几段几秒到一分钟就有结论，不用等批量合并跑整组时才发现。不留运行记录，不算整组通过。
 */
export async function checks(ctx: Repo): Promise<number> {
  const collected = collect(ctx, true)
  if ('problem' in collected) {
    console.error(`没法跑检查：${collected.problem}`)
    return EXIT.usage
  }
  try {
    const steps = collected.parts.flatMap(part => part.steps)
    const env: Record<string, string> = Object.assign({}, ...collected.parts.map(part => part.env ?? {}))
    const log = ctx.store.logPath(newRunId(Date.now()))
    let execution: Execution | undefined
    for (const step of steps) {
      const excerptFrom = existsSync(log) ? statSync(log).size : 0
      appendFileSync(log, `===== testpace ${step.header}\n`)
      const part = await execute(step.command, step.args, ctx.root, log, undefined, env)
      execution = joined(execution, part)
      if (part.interrupted) {
        console.log(`检查被中断。日志：${log}`)
        return EXIT.interrupted
      }
      if (part.exitCode !== 0) {
        console.log(failureText(`检查没通过：${step.title}${step === steps.at(-1) ? '' : '，后面的没有跑'}`, log, execution, excerptFrom))
        return EXIT.fail
      }
    }
    console.log(`检查都过了：${steps.map(step => step.title).join('、')} · 用时 ${duration(execution?.durationMs ?? 0)}\n日志：${log}`)
    return EXIT.ok
  } finally {
    collected.dispose()
  }
}

/**
 * collected 是按现在的代码收的各模块的部分；排队时代码改了，轮到时用 recollect 按改后的代码重收（不然跑的是改前找到的测试、
 * 改前的命令，通过记录却记在改后的代码上）。
 */
async function run(ctx: Repo, sessionId: string | undefined, collected: Collected, recollect: () => Collected | { problem: string }, say: Say): Promise<FullOutcome> {
  const tree = workTreeId(ctx.root)
  const runs = ctx.store.readRuns()
  const coverage = coverageOf(ctx, collected.ignore, tree, runs)
  if (coverage.kind !== 'none') {
    return told(EXIT.ok, `这份代码${describeCoverage(coverage)}，不重跑。`, say.out)
  }

  // 只认已经在跑的：排着队的轮到时跑的是那时的代码，排队时改了的话这份代码不会有人跑。同一份代码排着的，这次也排上，轮到时它已经跑过就不重跑
  const elsewhere = ctx.store.running().find(marker => marker.kind === 'full' && !marker.queued && marker.tree === tree && marker.worktree !== ctx.root)
  if (elsewhere) {
    return told(EXIT.busy, `工作区 ${elsewhere.worktree} 正在跑同一份代码的整组（${started(elsewhere)}）。等它结束后用 testpace status 看结果。`, say.out)
  }

  const startedAt = Date.now()
  const id = newRunId(startedAt)
  const marker: RunMarker = { id, kind: 'full', pid: process.pid, worktree: ctx.root, tree, startedAt, ...(sessionId ? { session: sessionId } : {}), log: ctx.store.logPath(id) }
  // 前面没有整组的，先占住轮次再登记：登记一开始就是在跑，不经过排队
  const turn = aheadOf(ctx, marker).length === 0 && !ctx.store.takeTurn(marker)
  const busy = ctx.store.claim(turn ? marker : { ...marker, queued: true })
  if (busy) ctx.store.giveTurn(id)
  if (busy?.kind === 'full') {
    if (sessionId) ctx.store.waitOn(busy, sessionId)
    return told(EXIT.busy, `这个工作区已有整组在${busy.queued ? '排队' : '跑'}（${started(busy)}）。等它结束后用 testpace status 看结果。`, say.out)
  }
  if (busy) return told(EXIT.busy, busyText(busy, tree), say.out)

  let released = false
  const release = (): void => {
    released = true
    ctx.store.giveTurn(id)
    ctx.store.release(ctx.root, id)
  }
  try {
    if (turn) return await runTurn(ctx, marker, runs, collected.parts, release, say)
    const waited = await waitForTurn(ctx, { ...marker, queued: true }, say)
    // 排队的时候代码可能又改了，别的工作区也可能跑过了同一份代码：轮到了再算一遍
    const queue = `排了 ${duration(waited.ms)}，`
    const now = workTreeId(ctx.root)
    let current = collected
    if (now !== tree) {
      const again = recollect()
      if ('problem' in again) return told(EXIT.usage, `${queue}轮到时代码改过，没法跑整组：${again.problem}`, say.err)
      current = again
    }
    const latest = ctx.store.readRuns()
    const after = coverageOf(ctx, current.ignore, now, latest)
    if (after.kind !== 'none') return told(EXIT.ok, `${queue}轮到时这份代码${describeCoverage(after)}，不重跑。`, say.out)
    say.out(`${queue}轮到了，开始跑。`)
    if (now !== tree) ctx.store.update(ctx.root, id, { tree: now })
    return await runTurn(ctx, { ...marker, tree: now, startedAt: waited.startedAt }, latest, current.parts, release, say)
  } finally {
    if (!released) release()
  }
}

/** 轮询排队的间隔。 */
const QUEUE_POLL_MS = 2000

/**
 * 排在这个整组前面的：别的工作区在跑的整组（没有 queued 的登记是老版本 testpace 起的，也算在跑），
 * 和比它先来排队的。它自己还没排队时，别的工作区的整组都在它前面。
 */
function aheadOf(ctx: Repo, marker: RunMarker): RunMarker[] {
  const earlier = (other: RunMarker): boolean => other.startedAt < marker.startedAt || (other.startedAt === marker.startedAt && other.id < marker.id)
  return ctx.store.running().filter(other => other.kind === 'full' && other.worktree !== ctx.root && (!other.queued || !marker.queued || earlier(other)))
}

/**
 * 同一个仓库一次只跑一个整组：几个整组挤在一台机器上同时跑都会变慢，长测试就是这时超时的。
 * 排着队（marker 已登记成排队）等前面的跑完，先来先跑；轮到了把登记改成在跑。返回排了多久、开始跑的时间。
 */
async function waitForTurn(ctx: Repo, marker: RunMarker, say: Say): Promise<{ ms: number; startedAt: number }> {
  const since = Date.now()
  let said = false
  for (;;) {
    const ahead = aheadOf(ctx, marker)
    // 轮到谁由 takeTurn 原子地定：两个几乎同时来、谁都没看见谁排在前面时，也只有一个能跑
    if (ahead.length === 0 && !ctx.store.takeTurn(marker)) {
      const startedAt = Date.now()
      ctx.store.update(ctx.root, marker.id, { queued: false, startedAt })
      return { ms: startedAt - since, startedAt }
    }
    if (!said) {
      said = true
      const first = ahead.find(other => !other.queued) ?? ahead[0]
      const now = first ? `工作区 ${first.worktree} 的整组${first.queued ? '在排队' : '正在跑'}（${started(first)}）` : '别的工作区有整组正在跑'
      const more = ahead.length > 1 ? `，前面一共 ${ahead.length} 个` : ''
      say.out(`同一个仓库一次只跑一个整组：${now}${more}，排队等${ahead.length > 1 ? '它们' : '它'}跑完再跑。`)
    }
    await sleep(QUEUE_POLL_MS)
  }
}

async function runTurn(ctx: Repo, marker: RunMarker, runs: RunRecord[], parts: FullPart[], release: () => void, { out }: Say): Promise<FullOutcome> {
  const { id, log, tree, startedAt } = marker
  const session = marker.session ? { session: marker.session } : {}

  const rerun = rerunPart(runs, tree, parts)
  const running = rerun ? [rerun.part] : parts
  // 依次跑各模块交的各段，便宜的在前，一段没过就停。都过了才算整组通过。
  const steps: FullStep[] = running.flatMap(part => part.steps)
  // 各模块给命令的环境变量（比如交每个测试结果的位置），每一段都带着
  const partsEnv: Record<string, string> = Object.assign({}, ...running.map(part => part.env ?? {}))
  // 每段各用了多久：report 据此说整组的时间花在哪一段
  const timings: RunStep[] = []
  const onStart = (group: number) => ctx.store.update(ctx.root, id, { group, groupAt: Date.now() })
  const sizeOf = (path: string) => (existsSync(path) ? statSync(path).size : 0)
  let failed: (typeof steps)[number] | undefined
  // 失败节选从没通过的那一段的输出开始
  let excerptFrom = 0
  let execution: Execution | undefined
  for (const step of steps) {
    excerptFrom = sizeOf(log)
    appendFileSync(log, `===== testpace ${step.header}\n`)
    const part = await execute(step.command, step.args, ctx.root, log, onStart, partsEnv)
    execution = joined(execution, part)
    if (!part.interrupted) timings.push({ kind: step.kind, name: step.name, durationMs: part.durationMs })
    if (part.interrupted || part.exitCode !== 0) {
      failed = step
      break
    }
  }
  if (!execution) throw new Error('整组没有运行')

  if (execution.interrupted) return told(EXIT.interrupted, `整组被中断，没有记录结果。日志：${log}`, out)

  // 各模块往记录里加自己的字段，记录写下之后再说它们要说的话
  const finished = running.map(part => part.finish?.(failed?.name) ?? {})
  // 各段都过了，再按交回来的东西核对：该跑到的没跑到，整组也算没过。有一段没过时只记下：下一轮只重跑没过的部分时要看它
  const checked = finished.flatMap(done => done.problems ?? [])
  const problems = execution.exitCode === 0 ? checked : []
  if (problems.length) appendFileSync(log, `===== testpace 跑完核对没通过\n${problems.join('\n')}\n`)
  const treeAtEnd = workTreeId(ctx.root)
  const result = execution.exitCode === 0 && problems.length === 0 ? 'pass' : 'fail'
  const before = ctx.store.readRuns()
  // 记录写下之后才放开工作区、让出轮次：排着队的整组轮到时要看得到这次的记录（同一份代码通过了就不用再跑）
  const waiting = ctx.store.takeWaiting(ctx.root, id)
  const record: RunRecord = {
    id,
    kind: 'full',
    worktree: ctx.root,
    branch: currentBranch(ctx.root),
    head: headCommit(ctx.root),
    tree,
    treeAtEnd,
    startedAt,
    durationMs: execution.durationMs,
    load: execution.load,
    exitCode: execution.exitCode,
    result,
    ...session,
    ...(waiting.length ? { waiting } : {}),
    steps: timings,
    ...(checked.length ? { problems: checked } : {}),
    ...(rerun ? { rerunOf: rerun.previous.id } : {}),
    ...Object.assign({}, ...finished.map(done => done.fields ?? {})),
    ...runner(),
    log,
  }
  ctx.store.appendRun(record)
  release()
  const notes = finished.flatMap(done => done.notes?.(record, before) ?? [])
  const say = (code: number, text: string, more: Partial<FullOutcome> = {}): FullOutcome => ({ ...told(code, [text, ...notes].join('\n'), out), record, ...more })

  const took = duration(execution.durationMs)
  if (result === 'pass' && tree === treeAtEnd) {
    return say(EXIT.ok, `${['整组通过', ...running.flatMap(part => part.summary ?? []), `用时 ${took}`, `代码 ${short(tree)}`].join(' · ')}\n日志：${log}`)
  }
  if (result === 'pass') {
    const changed = changedPaths(ctx.root, tree, treeAtEnd)
    const more = changed.length > 5 ? ` 等 ${changed.length} 个` : ''
    return say(
      EXIT.fail,
      [
        `整组通过，但跑的过程中代码改过，这次不算通过记录。变了的文件：${changed.slice(0, 5).join('、')}${more}`,
        '是整组自己生成的文件，就加进 .gitignore 或让它写到仓库外；是别处改的，代码不再改动时重跑 testpace full。',
        `用时 ${took} · 日志：${log}`,
      ].join('\n'),
    )
  }
  if (problems.length) {
    return say(EXIT.fail, [`整组失败：各段都过了，跑完核对没通过（该跑到的没跑到）`, ...problems.map(problem => `- ${problem}`), `用时 ${took} · 日志：${log}`].join('\n'))
  }
  const what = failed?.title ?? '整组'
  const gap = /[A-Za-z0-9]$/.test(what) ? ' ' : ''
  const next = rerunPart([...before, record], tree, parts)
  const again = next ? `\n代码不改再跑一次 testpace full，只跑：${next.part.steps.map(step => step.title).join('、')}；别的在这份代码上已经过了。` : ''
  const excuse = running.map(part => part.excuse?.(record)).find(text => text !== undefined)
  const text = failureText(`整组失败：${what}${gap}没通过${failed === steps.at(-1) ? '' : '，后面的没有跑'}`, log, execution, excerptFrom) + again
  return say(EXIT.fail, text, { rerun: next !== undefined, ...(excuse === undefined ? {} : { excuse }) })
}

/**
 * 同一份代码上最近一次整组只在最后那个模块里没过（前面各模块的段都过了，跑完核对也没问题，同一版 testpace 跑的），那个模块说得清
 * 哪些没过时，这一轮只跑模块交回的重跑部分：别的段、那一段里别的，在这份代码上已经过了。
 * 那次本身是只重跑的：它只跑了那个模块的部分（前面各段在它接着的那一轮里过了），能不能再接着由模块认。
 */
function rerunPart(runs: RunRecord[], tree: string, parts: FullPart[]): { previous: RunRecord; part: FullPart } | undefined {
  const previous = runs.filter(run => run.kind === 'full' && run.tree === tree).sort((a, b) => b.startedAt - a.startedAt)[0]
  if (!previous || previous.result !== 'fail' || previous.treeAtEnd !== tree) return undefined
  if (previous.version !== VERSION || previous.problems?.length) return undefined
  const last = parts.findLast(part => part.steps.length > 0)
  if (!last) return undefined
  // 最后那个模块自己的段每轮可以分得不一样（比如先跑哪些测试），跑到了哪、在哪没过由它的 rerun 认
  const earlier = parts.slice(0, parts.indexOf(last)).flatMap(part => part.steps.map(step => step.name))
  const ran = (previous.steps ?? []).map(step => step.name)
  if (!previous.rerunOf && (ran.length <= earlier.length || earlier.some((name, index) => ran[index] !== name))) return undefined
  const part = last.rerun?.(previous)
  return part ? { previous, part } : undefined
}
