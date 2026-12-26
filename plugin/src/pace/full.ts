// 整组里"跑测试"的部分（base/module.ts 的 fullPart）：测试以外的检查（full），再把 tests 规则找到的全部测试文件交给 files。
// 测试由这里按规则找出来，不靠谁记得把新测试加进整组。跑完读回每个测试的结果：记下没过的，认时好时坏和几轮没过的；
// 交给 files 的文件有没交回结果的（results.ts 的 unreported），各段都过了的整组算没过，全部测试那一段没过的照样点名。
// 最可能挂的测试先跑（firstTests），它们有没过的整组就停；同一份代码上一轮只在跑测试这里没过、说得清是哪些测试的，
// 这一轮只重跑它们和上次没跑到的（rerunFailed）。

import { when } from '../base/format.ts'
import { forkPoint } from '../base/git.ts'
import type { FullPart, FullStep } from '../base/module.ts'
import { ignoredBy, type Repo } from '../base/repo.ts'
import { type Config, loadConfig } from './config.ts'
import { unconfirmedChanges } from './consent.ts'
import { measureSlowdown } from './durations.ts'
import { askLayermap, someOf } from './focused.ts'
import type { PaceRun } from './record.ts'
import { FIRST_STEP, FULL_STEP, TESTS_STEP } from './report.ts'
import {
  describeTests,
  failedTests,
  failureExcuse,
  MASS,
  noteResults,
  reached,
  readResults,
  RESULTS_ENV,
  resultsFile,
  type TestResult,
  unclearFailures,
  unreported,
  unreportedText,
  unverifiedNote,
  unverifiedTargets,
  wholeFiles,
} from './results.ts'
import { testKey } from './testlist.ts'
import { findTests, testMatcher } from './tests.ts'

export function fullPart(repo: Repo, checksOnly?: boolean): FullPart | { problem: string } {
  const { config, problems } = loadConfig(repo.root)
  if (!config?.full || !config.files || problems.length > 0) return { problem: problems.join('；') }
  const checkStep: FullStep = { kind: 'full', name: FULL_STEP, title: FULL_STEP, header: `${FULL_STEP}：${config.full}`, command: config.full, args: [] }
  const tests = findTests(repo.root, config.tests)
  if (!checksOnly && tests.length === 0) return { problem: `按 tests 规则（${config.tests.join('、')}）在工作区里没找到测试文件。` }
  // 这次改动改了命令、缩小了找测试的范围：用户同意过才跑（不然通过记录是按放松过的办法得来的）
  const unconfirmed = unconfirmedChanges(repo)
  if (unconfirmed) return { problem: unconfirmed }
  if (checksOnly) return { steps: [checkStep] }
  const resultsAt = resultsFile()
  const files = config.files
  const env = { [RESULTS_ENV]: resultsAt.path }
  const first = firstTests(repo, config, tests)
  const split = first.length > 0 && first.length < tests.length
  const firstSet = new Set(first)
  const rest = split ? tests.filter(path => !firstSet.has(path)) : tests
  const testSteps: FullStep[] = [
    ...(split ? [{ kind: 'tests', name: FIRST_STEP, title: `${FIRST_STEP}（上一轮没过的、这次改动相关的 ${first.length} 个文件）`, header: `${FIRST_STEP}（${first.length} 个文件）：${files}`, command: files, args: first }] : []),
    { kind: 'tests', name: TESTS_STEP, title: `${TESTS_STEP}（${split ? `其余 ${rest.length}` : tests.length} 个文件）`, header: `${TESTS_STEP}（${rest.length} 个文件）：${files}`, command: files, args: rest },
  ]
  return {
    steps: [checkStep, ...testSteps],
    summary: `${tests.length} 个测试文件`,
    env,
    finish(failedStep) {
      const results = readResults(resultsAt.path, repo.root)
      // 跑了的测试才核对：都过了或全部测试那一段没过，全部都跑了；先跑的那段没过，只跑了它们；前面的段没过，测试没跑，核对不出什么
      const handed = failedStep === undefined || failedStep === TESTS_STEP ? tests : failedStep === FIRST_STEP ? first : []
      const silent = unreported(handed, results)
      const text = unreportedText(files, silent, reached(results).length, failedStep !== undefined)
      const slowdown = measureSlowdown(repo.store, 'full', results, handed === tests && silent.length === 0)
      const stopped = failedStep === FIRST_STEP ? [`先跑的 ${first.length} 个文件里有没过的，其余 ${rest.length} 个没轮到。`] : []
      const unrelated = split && failedStep === TESTS_STEP ? unrelatedNote(results, rest) : undefined
      const unverified = failedStep === FIRST_STEP || failedStep === TESTS_STEP ? unverifiedTargets(results, silent, failedStep === FIRST_STEP ? rest : []) : []
      return {
        fields: {
          tests: tests.length,
          ...(results.length > 0 ? { failed: failedTests(results) } : {}),
          ...(unclearFailures(results) ? { unclearFailures: true } : {}),
          ...(slowdown === undefined ? {} : { slowdown }),
          ...(silent.length > 0 ? { notRun: silent } : {}),
          ...(failedStep === FIRST_STEP ? { rest } : {}),
          ...(unverified.length > 0 ? { unverified } : {}),
        },
        problems: failedStep === undefined && text ? [text] : [],
        notes: (record, before) => [
          ...(failedStep !== undefined && text ? [text] : []),
          ...stopped,
          ...(unrelated ? [unrelated] : []),
          ...noteResults(repo, { record: record as PaceRun, results, before: before as PaceRun[], whole: tests }),
          ...[unverifiedNote(record as PaceRun)].filter(note => note !== undefined),
        ],
      }
    },
    rerun: previous => rerunFailed(repo, previous as PaceRun, files, env, resultsAt.path),
    excuse: record => failureExcuse(record as PaceRun),
    dispose: () => resultsAt.dispose(),
  }
}

/**
 * 整组里先跑的测试文件：这个工作区上一轮整组没过的，再是这次改动（相对默认分支的分叉点）相关的，layermap 认为相关的都算（间接相关的也算），
 * 加上 testpace.json 的 related 写明的，不设上限。
 * 合并时挂的多半是它们：分支上 focused 只跑了最近的几个。它们有没过的整组就停，不用等整组跑完才知道；通过照旧要全部跑过。
 * 选不出来（上一轮过了、找不到 layermap 或它出错）就没有先跑的，整组照旧一次跑完。
 */
function firstTests(repo: Repo, config: Config, tests: string[]): string[] {
  const suite = new Set(tests)
  const last = (repo.store.readRuns() as PaceRun[]).filter(run => run.kind === 'full' && run.worktree === repo.root).sort((a, b) => b.startedAt - a.startedAt)[0]
  const failed = last?.result === 'fail' ? (last.failed ?? []).map(test => test.file) : []
  const fork = forkPoint(repo.root)
  const selection = fork.commit ? askLayermap(repo.root, fork.commit, ignoredBy(config.ignore), suite, testMatcher(config.tests), Infinity, Infinity, Infinity, config.related) : undefined
  const related = selection?.kind === 'selected' ? selection.tests : []
  return [...new Set([...failed, ...related])].filter(path => suite.has(path))
}

/**
 * 上一轮整组（同一份代码）只在跑测试这里没过：这一轮只把那次没过的、选中了却没跑到的测试（文件:行号）交给 files；那次停在先跑的测试那段的，
 * 再把没轮到的其余文件交给 files（先跑的那批里过了的不再跑）。都过了，整组才算过。
 * 说不清为什么没过的不重跑，整组从头跑：一个没过的测试都没认出来（失败不在测试里），有文件没交回结果（里面的测试没验证到），
 * 有没过的同名分不清。上一轮本身是只重跑的：重跑的测试又没过（retriedFailed），整组从头跑；没过的只是那次头一回跑的，接着只跑它们和又没跑到的。
 */
function rerunFailed(repo: Repo, previous: PaceRun, files: string, env: Record<string, string>, resultsPath: string): FullPart | undefined {
  const stoppedAt = previous.steps?.at(-1)?.name
  const rest = stoppedAt === TESTS_STEP ? [] : stoppedAt === FIRST_STEP ? previous.rest : undefined
  const failed = previous.failed ?? []
  if (!rest || failed.length === 0 || previous.notRun?.length || previous.unclearFailures) return undefined
  if (previous.rerunOf && retriedFailed(repo, previous)) return undefined
  const failedTargets = [...new Set(failed.map(test => (test.line === undefined ? test.file : `${test.file}:${test.line}`)))]
  // 有的测试没跑到、同一个文件里别的跑到了的（Playwright 的 serial 模式、提前停下），不在 notRun 里
  const known = new Set([...failedTargets, ...rest])
  const unreached = (previous.unverified ?? []).filter(target => !known.has(target))
  const targets = [...failedTargets, ...unreached]
  const step = (name: string, what: string, args: string[]): FullStep => ({ kind: 'tests', name, title: `${name}（${what}）`, header: `${name}（${what}）：${files}`, command: files, args })
  const retry = `只重跑上一轮没过的 ${failed.length} 个测试${unreached.length > 0 ? `、没跑到的 ${unreached.length} 个` : ''}`
  const steps = rest.length > 0 ? [step(FIRST_STEP, retry, targets), step(TESTS_STEP, `上一轮没跑到的其余 ${rest.length} 个文件`, rest)] : [step(TESTS_STEP, retry, targets)]
  return {
    steps,
    summary:
      rest.length > 0
        ? `上一轮整组（${when(previous.startedAt)}）在同一份代码上停在先跑的测试，这次只重跑了那时没过的 ${failed.length} 个测试、跑了没跑到的${unreached.length > 0 ? ` ${unreached.length} 个测试和` : ''}其余 ${rest.length} 个文件`
        : unreached.length > 0
          ? `上一轮整组（${when(previous.startedAt)}）在同一份代码上有 ${failed.length} 个测试没过、${unreached.length} 个没跑到，这次只跑了它们`
          : `上一轮整组（${when(previous.startedAt)}）在同一份代码上只有 ${failed.length} 个测试没过，这次只重跑了它们`,
    env,
    excuse: record => failureExcuse(record as PaceRun),
    finish(failedStep) {
      const results = readResults(resultsPath, repo.root)
      // 停在重跑那段的，其余的没交给 files
      const handed = failedStep === FIRST_STEP ? targets : [...targets, ...rest]
      const silent = unreported(handed, results)
      const text = unreportedText(files, silent, reached(results).length, failedStep !== undefined)
      const passed = new Set(results.filter(test => test.status === 'passed').map(testKey))
      const missed = failed.filter(test => !passed.has(testKey(test)))
      const ran = new Set(reached(results).flatMap(test => [test.file, `${test.file}:${test.line}`]))
      const stillUnreached = unreached.filter(target => !ran.has(target))
      const problems: string[] = []
      if (failedStep === undefined && text) problems.push(text)
      if (failedStep === undefined && missed.length) problems.push(`上一轮没过的这些测试这次没交回通过的结果：${describeTests(missed)}。`)
      if (failedStep === undefined && stillUnreached.length) problems.push(`上一轮没跑到的这些测试这次还是没跑到：${someOf(stillUnreached, '个')}。`)
      const unverified = failedStep === undefined ? [] : unverifiedTargets(results, silent, failedStep === FIRST_STEP ? rest : [])
      const unrelated = failedStep === TESTS_STEP && rest.length > 0 ? unrelatedNote(results, rest) : undefined
      return {
        fields: {
          files: handed,
          ...(results.length > 0 ? { failed: failedTests(results) } : {}),
          ...(unclearFailures(results) ? { unclearFailures: true } : {}),
          ...(silent.length > 0 ? { notRun: silent } : {}),
          ...(unverified.length > 0 ? { unverified } : {}),
        },
        problems,
        notes: (record, before) => [
          ...(failedStep !== undefined && text ? [text] : []),
          ...(failedStep === undefined && problems.length === 0 ? [`重跑过了的：${describeTests(failed)}。上一轮没过那次的日志：${previous.log}`] : []),
          ...(unrelated ? [unrelated] : []),
          ...noteResults(repo, { record: record as PaceRun, results, before: before as PaceRun[], whole: wholeFiles(handed) }),
          ...[unverifiedNote(record as PaceRun)].filter(note => note !== undefined),
        ],
      }
    },
  }
}

/**
 * 先跑的之外（rest）没过的测试：layermap 看不出它们和这次改动有关，related 也没写，分支上的 focused 选不到它们。
 * 扫目录、读清单找被测文件的测试多半是这样，提示在 related 里写明。大面积没过的多半是共同的原因（见 results.ts 的 MASS），不提示。
 */
function unrelatedNote(results: TestResult[], rest: readonly string[]): string | undefined {
  const failed = failedTests(results)
  if (failed.length >= MASS) return undefined
  const others = new Set(rest)
  const files = [...new Set(failed.map(test => test.file))].filter(file => others.has(file))
  if (files.length === 0) return undefined
  return `没过的 ${someOf(files, '个文件')} 不在这次改动的相关测试里：layermap 看不出它们和改动有关，分支上的 focused 选不到。它们是扫目录、读清单找被测文件的（不导入被测代码）的话，修好时在 testpace.json 的 related 里写明改哪些路径要跑它们，以后在分支上就会跑到。`
}

/** 只重跑的那一轮（rerun）里，重跑的测试（它接着的那一轮没过的）又没过：没过两次，不再接着只重跑。找不到那一轮的记录也算。 */
function retriedFailed(repo: Repo, rerun: PaceRun): boolean {
  const retried = (repo.store.readRuns() as PaceRun[]).find(run => run.id === rerun.rerunOf)
  if (!retried) return true
  const keys = new Set((retried.failed ?? []).map(testKey))
  return (rerun.failed ?? []).some(test => keys.has(testKey(test)))
}
