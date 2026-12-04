// 整组里"跑测试"的部分（base/module.ts 的 fullPart）：测试以外的检查（full），再把 tests 规则找到的全部测试文件交给 files。
// 测试由这里按规则找出来，不靠谁记得把新测试加进整组。跑完读回每个测试的结果：记下没过的，认时好时坏和几轮没过的；
// 交给 files 的文件有没交回结果的（results.ts 的 unreported），各段都过了的整组算没过，全部测试那一段没过的照样点名。
// 同一份代码上一轮只有全部测试那一段没过、说得清是哪些测试的，这一轮只重跑它们（rerunFailed）。

import { when } from '../base/format.ts'
import type { FullPart } from '../base/module.ts'
import type { Repo } from '../base/repo.ts'
import { loadConfig } from './config.ts'
import { unconfirmedChanges } from './consent.ts'
import { measureSlowdown } from './durations.ts'
import type { PaceRun } from './record.ts'
import { FULL_STEP, TESTS_STEP } from './report.ts'
import { describeTests, failedTests, noteResults, reached, readResults, RESULTS_ENV, resultsFile, unclearFailures, unreported, unreportedText, wholeFiles } from './results.ts'
import { testKey } from './testlist.ts'
import { findTests } from './tests.ts'

export function fullPart(repo: Repo): FullPart | { problem: string } {
  const { config, problems } = loadConfig(repo.root)
  if (!config?.full || !config.files || problems.length > 0) return { problem: problems.join('；') }
  const tests = findTests(repo.root, config.tests)
  if (tests.length === 0) return { problem: `按 tests 规则（${config.tests.join('、')}）在工作区里没找到测试文件。` }
  // 这次改动改了命令、缩小了找测试的范围：用户同意过才跑（不然通过记录是按放松过的办法得来的）
  const unconfirmed = unconfirmedChanges(repo)
  if (unconfirmed) return { problem: unconfirmed }
  const resultsAt = resultsFile()
  const files = config.files
  const env = { [RESULTS_ENV]: resultsAt.path }
  return {
    steps: [
      { kind: 'full', name: FULL_STEP, title: FULL_STEP, header: `${FULL_STEP}：${config.full}`, command: config.full, args: [] },
      { kind: 'tests', name: TESTS_STEP, title: `${TESTS_STEP}（${tests.length} 个文件）`, header: `${TESTS_STEP}（${tests.length} 个文件）：${files}`, command: files, args: tests },
    ],
    summary: `${tests.length} 个测试文件`,
    env,
    finish(failedStep) {
      const results = readResults(resultsAt.path, repo.root)
      // 全部测试那一段跑了（过了，或它自己没过）才核对；前面的段没过，测试没跑，核对不出什么
      const ran = failedStep === undefined || failedStep === TESTS_STEP
      const silent = ran ? unreported(tests, results) : []
      const text = unreportedText(files, silent, reached(results).length, failedStep !== undefined)
      const slowdown = measureSlowdown(repo.store, 'full', results)
      return {
        fields: {
          tests: tests.length,
          ...(results.length > 0 ? { failed: failedTests(results) } : {}),
          ...(unclearFailures(results) ? { unclearFailures: true } : {}),
          ...(slowdown === undefined ? {} : { slowdown }),
          ...(silent.length > 0 ? { notRun: silent } : {}),
        },
        problems: failedStep === undefined && text ? [text] : [],
        notes: (record, before) => [
          ...(failedStep !== undefined && text ? [text] : []),
          ...noteResults(repo, { record: record as PaceRun, results, before: before as PaceRun[], whole: tests }),
        ],
      }
    },
    rerun: previous => rerunFailed(repo, previous as PaceRun, files, env, resultsAt.path),
    dispose: () => resultsAt.dispose(),
  }
}

/**
 * 上一轮整组（同一份代码）只有全部测试那一段没过：这一轮只把那次没过的测试（文件:行号）交给 files 重跑，它们都过了，整组才算过。
 * 说不清那一段为什么没过的不重跑，整组从头跑：一个没过的测试都没认出来（失败不在测试里），有文件没交回结果（里面的测试没验证到），
 * 有没过的同名分不清。
 */
function rerunFailed(repo: Repo, previous: PaceRun, files: string, env: Record<string, string>, resultsPath: string): FullPart | undefined {
  const failed = previous.failed ?? []
  if (failed.length === 0 || previous.notRun?.length || previous.unclearFailures) return undefined
  const targets = [...new Set(failed.map(test => (test.line === undefined ? test.file : `${test.file}:${test.line}`)))]
  const title = `${TESTS_STEP}（只重跑上一轮没过的 ${failed.length} 个测试）`
  return {
    steps: [{ kind: 'tests', name: TESTS_STEP, title, header: `${title}：${files}`, command: files, args: targets }],
    summary: `上一轮整组（${when(previous.startedAt)}）在同一份代码上只有 ${failed.length} 个测试没过，这次只重跑了它们`,
    env,
    finish(failedStep) {
      const results = readResults(resultsPath, repo.root)
      const silent = unreported(targets, results)
      const text = unreportedText(files, silent, reached(results).length, failedStep !== undefined)
      const passed = new Set(results.filter(test => test.status === 'passed').map(testKey))
      const missed = failed.filter(test => !passed.has(testKey(test)))
      const problems: string[] = []
      if (failedStep === undefined && text) problems.push(text)
      if (failedStep === undefined && missed.length) problems.push(`上一轮没过的这些测试这次没交回通过的结果：${describeTests(missed)}。`)
      return {
        fields: {
          files: targets,
          ...(results.length > 0 ? { failed: failedTests(results) } : {}),
          ...(unclearFailures(results) ? { unclearFailures: true } : {}),
          ...(silent.length > 0 ? { notRun: silent } : {}),
        },
        problems,
        notes: (record, before) => [
          ...(failedStep !== undefined && text ? [text] : []),
          ...(failedStep === undefined && problems.length === 0 ? [`重跑过了的：${describeTests(failed)}。上一轮没过那次的日志：${previous.log}`] : []),
          ...noteResults(repo, { record: record as PaceRun, results, before: before as PaceRun[], whole: wholeFiles(targets) }),
        ],
      }
    },
  }
}
