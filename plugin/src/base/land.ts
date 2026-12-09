// testpace land：批量合并。会话在要合的分支所在的工作区里跑它（放后台）：登记这个分支和当时的提交，等结果；没有在合的，就由它来合一批。
// 合在这个进程自己的工作区里：依赖、.env、服务是做这个分支的会话准备好的，testpace 不会准备，换到新开的工作区里整组会跑不起来。
// 被强杀的，工作区会停在临时的合并分支上。

import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { EXIT } from './exit.ts'
import { duration, short, when } from './format.ts'
import { type FullOutcome, fullOutcome } from './full.ts'
import { checkedOutAt, currentBranch, findDefaultBranch, git, gitOr, headCommit, isAncestor, refTip, treeOf, workTreeId } from './git.ts'
import { busyText, type Repo } from './repo.ts'
import { type LandResult, newRunId, type RunMarker } from './store.ts'

const POLL_MS = 2000

const EXITS: Record<LandResult['status'], number> = { landed: EXIT.ok, failed: EXIT.fail, conflict: EXIT.fail, stopped: EXIT.fail }

/** 登记的分支和提交：kind 为 land 的登记都有。 */
type Entry = RunMarker & { branch: string; commit: string }

export async function land(ctx: Repo, sessionId: string | undefined): Promise<number> {
  const found = findDefaultBranch(ctx.root)
  if (found.branch === undefined) return refuse(`认不出默认分支：${found.problem}`)
  const main = found.branch
  if (!refTip(ctx.root, `refs/heads/${main}`)) return refuse(`本地没有 ${main} 分支：批量合并要快进本地的 ${main}`)
  const branch = currentBranch(ctx.root)
  if (!branch || branch === main || branch.startsWith('merge/')) {
    return refuse(`这个工作区${branch ? `在 ${branch} 上` : '不在分支上'}，没有要合的：在要合的分支所在的工作区里跑 testpace land`)
  }
  const commit = headCommit(ctx.root)
  const tree = commit === undefined ? undefined : treeOf(ctx.root, commit)
  if (commit === undefined || tree === undefined) return refuse(`分支 ${branch} 还没有提交`)
  if (workTreeId(ctx.root) !== tree) return refuse('工作区有没提交的改动（没跟踪的文件也算）：批量合并只合提交了的，先提交再跑 testpace land')
  if (isAncestor(ctx.root, commit, `refs/heads/${main}`)) {
    console.log(`分支 ${branch} 的提交都已经在 ${main} 上了，不用合。`)
    return EXIT.ok
  }

  const startedAt = Date.now()
  const id = newRunId(startedAt)
  const me: Entry = { id, kind: 'land', pid: process.pid, worktree: ctx.root, tree, startedAt, branch, commit, ...(sessionId ? { session: sessionId } : {}), log: ctx.store.logPath(id) }
  const busy = ctx.store.claim(me)
  if (busy) {
    console.log(busyText(busy, tree))
    return EXIT.busy
  }
  let interrupted = false
  const stop = (): void => {
    interrupted = true
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const signal of signals) process.on(signal, stop)
  try {
    console.log(`登记了：分支 ${branch}（${short(commit)}）等批量合并进 ${main}。`)
    let said = false
    for (;;) {
      const result = ctx.store.landResult(id)
      if (result) {
        console.log(result.text)
        return EXITS[result.status]
      }
      if (interrupted) {
        console.log('被中断：登记取消了，这个分支没合。')
        return EXIT.interrupted
      }
      const landing = ctx.store.takeLandTurn({ ...me, startedAt: Date.now() })
      if (!landing) {
        try {
          await lead(ctx, me, main, () => interrupted)
        } finally {
          ctx.store.giveLandTurn(id)
        }
        continue
      }
      if (!said) {
        said = true
        console.log(`工作区 ${landing.worktree} 正在合一批（${when(landing.startedAt)} 开始），这个分支等它合完，归下一批。`)
      }
      await sleep(POLL_MS)
    }
  } finally {
    for (const signal of signals) process.off(signal, stop)
    ctx.store.clearLandResult(id)
    ctx.store.release(ctx.root, id)
  }
}

function refuse(text: string): number {
  console.error(text)
  return EXIT.usage
}

/** 这一步合完的结果：这一组处理完了，要拆成几组再合，或者这一批停下（原因）。 */
type Step = { done: true } | { split: Entry[][] } | { stopped: string }

/** 合一批：登记了、还在等的全部分支（含自己），按登记的先后。结束时每个分支都有结果，停下时只有自己的。 */
async function lead(ctx: Repo, me: Entry, main: string, interrupted: () => boolean): Promise<void> {
  const batch = ctx.store
    .running()
    .filter((marker): marker is Entry => marker.kind === 'land' && marker.branch !== undefined && marker.commit !== undefined && !ctx.store.landResult(marker.id))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
  const write = (text: string): void => appendFileSync(me.log, `${text}\n`)
  const log = (text: string): void => {
    console.log(text)
    write(`${new Date().toISOString()} ${text}`)
  }
  log(`轮到这个工作区来合：这一批 ${batch.length} 个分支（${batch.map(entry => `${entry.branch}@${short(entry.commit)}`).join('、')}）。日志：${me.log}`)
  const temp = `merge/${stamp(new Date())}-land`
  const batching: Batching = { ctx, me, main, temp, batch, split: false, conflicts: new Map(), failed: new Map(), interrupted, log, write }
  let stopped: string | undefined
  let finished = false
  try {
    const groups: Entry[][] = [batch]
    let retried = false
    while (!interrupted()) {
      if (groups.length === 0) {
        if (retried || batching.conflicts.size === 0) {
          finished = true
          break
        }
        // 冲突的再试一次：和它冲突的分支可能没过、没落地，合上现在的默认分支也许就不冲突了
        retried = true
        groups.push([...batching.conflicts.values()].map(conflict => conflict.entry))
        batching.conflicts.clear()
        log(`冲突的合上现在的 ${main} 再试一次：${groups[0]!.map(entry => entry.branch).join('、')}`)
      }
      const step = await attempt(batching, groups.shift()!)
      if ('split' in step) groups.unshift(...step.split)
      if ('stopped' in step) {
        stopped = step.stopped
        break
      }
    }
  } catch (error) {
    stopped = `合的时候出错：${(error as Error).message.trim()}`
    log(stopped)
  } finally {
    const stuck = restore(ctx.root, me.branch, temp)
    // 冲突的合完这一批才交回：那时默认分支有了这一批，它合上就能一起解决。没合完（停下、被中断）的留着登记，下一个来合的再试
    if (finished) for (const { entry, text } of batching.conflicts.values()) ctx.store.setLandResult(entry.id, { status: 'conflict', text })
    // 取消了登记的（进程退了）没人来取结果
    for (const entry of batch) if (entry.id !== me.id && !registered(ctx, entry)) ctx.store.clearLandResult(entry.id)
    const extra = [stopped && stoppedText(stopped), stuck].filter((text): text is string => Boolean(text))
    if (extra.length > 0) {
      const mine = ctx.store.landResult(me.id)
      ctx.store.setLandResult(me.id, mine ? { ...mine, text: [mine.text, ...extra].join('\n\n') } : { status: 'stopped', text: extra.join('\n\n') })
    }
  }
}

interface Batching {
  ctx: Repo
  me: Entry
  main: string
  /** 临时的合并分支，建在合这一批的工作区里。 */
  temp: string
  /** 这一批的全部分支。 */
  batch: Entry[]
  /** 拆开过：没过的分支是拆开重跑找出来的。 */
  split: boolean
  /** 冲突了的登记（按 id）和交给它的话，这一批合完再交。 */
  conflicts: Map<string, { entry: Entry; text: string }>
  /** 这一批里跑过整组、重跑也没过的代码（tree）：拆开后合出同一份代码的（比如前一半落地后的后一半）不再跑。 */
  failed: Map<string, Suite>
  interrupted: () => boolean
  /** 合了什么、过没过：说给合这一批的 agent，也写进日志。 */
  log: (text: string) => void
  /** 只写进日志。 */
  write: (text: string) => void
}

interface Suite {
  outcome: FullOutcome
  /** 先没过、重跑才过（或重跑也没过）的那几次的日志。 */
  retried: string[]
}

/** 把这一组合上最新的默认分支、跑整组：过了就落地；没过的拆开或交回；不算代码问题的停下。 */
async function attempt(batching: Batching, group: Entry[]): Promise<Step> {
  const { ctx, main, temp, conflicts, log } = batching
  const root = ctx.root
  for (;;) {
    const base = refTip(root, `refs/heads/${main}`)!.commit
    git(root, ['checkout', '-q', '-B', temp, base])
    const merged: Entry[] = []
    for (const entry of group) {
      if (conflicts.has(entry.id) || ctx.store.landResult(entry.id) || !registered(ctx, entry)) continue
      if (isAncestor(root, entry.commit, base)) {
        ctx.store.setLandResult(entry.id, { status: 'landed', text: `分支 ${entry.branch} 的这个提交（${short(entry.commit)}）已经在 ${main} 上了，不用合。` })
        continue
      }
      const merge = spawnSync('git', ['merge', '--no-ff', '--no-edit', '-m', `Merge branch '${entry.branch}'`, entry.commit], { cwd: root, encoding: 'utf8' })
      if (merge.status === 0) {
        merged.push(entry)
        continue
      }
      const files = (gitOr(root, ['diff', '--name-only', '--diff-filter=U']) ?? '').split('\n').filter(Boolean)
      gitOr(root, ['merge', '--abort'])
      log(`${entry.branch} 冲突（${files.join('、') || merge.stderr.trim()}），先放着`)
      conflicts.set(entry.id, { entry, text: conflictText(entry, main, merged.length > 0, files, merge.stderr) })
    }
    if (merged.length === 0) return { done: true }
    const tip = headCommit(root)!
    const tree = treeOf(root, tip)!
    const names = merged.map(entry => entry.branch).join('、')
    const known = batching.failed.get(tree)
    if (known) log(`${names} 合出的代码（${short(tree)}）这一批里跑过整组、没过，不再跑`)
    else log(`跑整组：${names}（${main} ${short(base)} 上合出 ${short(tip)}）`)
    const suite = known ?? (await runSuite(batching))
    const { outcome } = suite
    if (batching.interrupted() || outcome.code === EXIT.interrupted) return { done: true }
    if (outcome.code === EXIT.ok) {
      // 跑的时候默认分支被别处挪了（没经过批量合并）：合上新的再跑
      if (refTip(root, `refs/heads/${main}`)?.commit !== base) {
        log(`${main} 跑的时候变了，合上新的再跑`)
        continue
      }
      const cancelled = merged.filter(entry => !registered(ctx, entry))
      if (cancelled.length > 0) {
        log(`${cancelled.map(entry => entry.branch).join('、')} 跑整组的时候取消了登记，去掉再跑`)
        continue
      }
      const problem = advance(root, main, tip, base)
      if (problem) return { stopped: `整组通过了，快进 ${main} 时出错：${problem}` }
      log(`落地：${names} 合进了 ${main}（${short(tip)}）`)
      for (const entry of merged) ctx.store.setLandResult(entry.id, { status: 'landed', text: landedText(entry, merged, main, tip, suite) })
      return { done: true }
    }
    if (outcome.excuse !== undefined) return { stopped: `${outcome.excuse}。\n${outcome.text}` }
    // 没跑成（配置有问题、工作区被占）：不是哪个分支的测试没过，不拆
    if (!outcome.record) return { stopped: outcome.text }
    batching.failed.set(tree, suite)
    if (merged.length === 1) {
      log(`${merged[0]!.branch} 没过，交回它的会话`)
      ctx.store.setLandResult(merged[0]!.id, { status: 'failed', text: failedText(merged[0]!, main, batching.split ? batching.batch : [], outcome) })
      return { done: true }
    }
    const half = Math.ceil(merged.length / 2)
    batching.split = true
    log(`没过，拆开重跑：${merged.slice(0, half).map(entry => entry.branch).join('、')} | ${merged.slice(half).map(entry => entry.branch).join('、')}`)
    return { split: [merged.slice(0, half), merged.slice(half)] }
  }
}

/** 这个登记还在：等结果的进程没退出。 */
function registered(ctx: Repo, entry: Entry): boolean {
  return ctx.store.running().some(marker => marker.id === entry.id)
}

/** 跑整组，没过、能只重跑没过的就接着重跑，直到通过或不能再重跑。retried 是先没过的那几次的日志（重跑才过的要告诉用户）。 */
async function runSuite({ ctx, me, log, write }: Batching): Promise<Suite> {
  const retried: string[] = []
  for (;;) {
    // 整组要占这个工作区：先放开登记，跑完再占回来（等着合的期间这个工作区不跑别的）
    ctx.store.release(ctx.root, me.id)
    let outcome: FullOutcome
    try {
      outcome = await fullOutcome(ctx, me.session, write)
    } finally {
      ctx.store.claim(me)
    }
    const where = outcome.record ? `，用时 ${duration(outcome.record.durationMs)}，日志 ${outcome.record.log}` : ''
    if (outcome.code === EXIT.interrupted) return { outcome, retried }
    if (!outcome.record) log(`整组没跑：${outcome.text.split('\n')[0]}`)
    else log(`整组${outcome.code === EXIT.ok ? '通过' : '没过'}${where}${outcome.rerun ? '；代码不改，只重跑没过的' : ''}`)
    if (outcome.code === EXIT.ok || !outcome.rerun || !outcome.record) return { outcome, retried }
    retried.push(outcome.record.log)
  }
}

/** 把默认分支从 base 快进到 tip：它在哪个工作区里检出着就在那里 merge --ff-only，都没检出就直接改引用。出错时说原因。 */
function advance(root: string, main: string, tip: string, base: string): string | undefined {
  const holder = checkedOutAt(root, main)
  const run = holder
    ? spawnSync('git', ['merge', '--ff-only', '--quiet', tip], { cwd: holder, encoding: 'utf8' })
    : spawnSync('git', ['update-ref', '-m', 'testpace land', `refs/heads/${main}`, tip, base], { cwd: root, encoding: 'utf8' })
  if (run.status === 0) return undefined
  return `${holder ? `在 ${holder} 里 ` : ''}${(run.stderr || run.stdout || `git 退出码 ${run.status}`).trim()}`
}

/** 合完切回自己的分支，删掉临时的合并分支。切不回去时说清楚。 */
function restore(root: string, branch: string, temp: string): string | undefined {
  if (currentBranch(root) !== temp) return undefined
  gitOr(root, ['merge', '--abort'])
  const back = spawnSync('git', ['checkout', '-q', branch], { cwd: root, encoding: 'utf8' })
  if (back.status !== 0) return `这个工作区还停在合并分支 ${temp} 上，切回 ${branch} 时出错：${back.stderr.trim()}。先看清工作区里的改动，再切回去、删掉 ${temp}。`
  gitOr(root, ['branch', '-D', temp])
  return undefined
}

function stamp(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`
}

function landedText(entry: Entry, merged: Entry[], main: string, tip: string, { outcome, retried }: Suite): string {
  const others = merged.filter(other => other.id !== entry.id).map(other => other.branch)
  const together = others.length > 0 ? `，和 ${others.join('、')} 一起` : ''
  const took = outcome.record ? `，整组用时 ${duration(outcome.record.durationMs)}\n日志：${outcome.record.log}` : `（${outcome.text}）`
  const flaky =
    retried.length > 0
      ? `\n这次整组先没过、只重跑没过的测试后才过（时好时坏），照常落地了：向用户说一句是哪些测试（testpace status 的时好时坏名单上有）、两次的日志。没过那次的日志：${retried.join('、')}`
      : ''
  return `已落地：分支 ${entry.branch}（${short(entry.commit)}）${together}合进了 ${main}（${short(tip)}）${took}${flaky}\n要推送的先问用户；这个分支和它的工作区要不要删，也问用户。`
}

/** batch：拆开重跑才找出它的，这一批的全部分支（没拆过的空着）。 */
function failedText(entry: Entry, main: string, batch: Entry[], outcome: FullOutcome): string {
  const others = batch.filter(other => other.id !== entry.id).map(other => other.branch)
  const found = others.length > 0 ? `它和 ${others.join('、')} 一批合在一起整组没过，拆开重跑找出的是它（也可能是它和其中已经落地的分支合在一起才出问题）。` : ''
  return [
    `没合：分支 ${entry.branch}（${short(entry.commit)}）合上 ${main} 后整组没过，只重跑没过的测试也没过。${found}`,
    outcome.text,
    '回到这个分支，找到原因修好（不要在合并分支上改）；上面给了 testpace files --unverified 的，用它把这次没验证到的一起跑过，提交后再跑 testpace land。',
  ].join('\n')
}

function conflictText(entry: Entry, main: string, after: boolean, files: string[], stderr: string): string {
  const what = files.length > 0 ? files.join('、') : stderr.trim()
  return [
    `没合：分支 ${entry.branch}（${short(entry.commit)}）和 ${main}${after ? '（含这一批先合进去的分支）' : ''}冲突：${what}。`,
    `这一批已经合完：在这个分支上把最新的 ${main} 合进来、解决冲突（机械性的直接解决，涉及逻辑取舍的问用户），testpace focused 过了、提交后再跑 testpace land。`,
  ].join('\n')
}

function stoppedText(reason: string): string {
  return [
    `这一批停下了，没过不算哪个分支的问题：${reason}`,
    '还没落地的分支留着登记，下一个来合的工作区接着合。查清楚原因（环境的问题在这个工作区里修好，机器忙的等空了）再跑 testpace land。',
  ].join('\n')
}
