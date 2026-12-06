// 单个测试的用时上限（testpace.json 的 maxTestSeconds，默认 60 秒）。长测试拖慢整组、机器一忙就超时，又总是攒到整组挂了才有人管，
// 所以 focused 查这次新加或改过的测试：超了算 focused 没过，当场改短。改过的认法：加上或改动的行（只有空白的不算）落在这个测试的范围里
// （从它声明的那一行到同一个文件里下一个测试的前一行），框架不报行号的按整个文件；只删了行的不算。
// 机器忙（这次比平时慢 BUSY 倍以上）时用时不准，不判。旧的长测试不拦，testpace status 里列出来。

import { CONTRACT_FILE } from '../base/contract.ts'
import { duration } from '../base/format.ts'
import { type Change, changesSince, diffLines } from '../base/git.ts'
import type { Store } from '../base/store.ts'
import { usualMs } from './durations.ts'
import type { Recorded } from './record.ts'
import { BUSY, describeTest, type TestResult } from './results.ts'
import { testKey } from './testlist.ts'

/** status 里点名几个最慢的。 */
const SHOWN = 3

/** 这次的结果里，相对 base 新加或改过、通过了、用时超过上限的测试，慢的在前。 */
export function overBudget(root: string, base: string, results: readonly TestResult[], limitMs: number): TestResult[] {
  const slow = new Map<string, TestResult>()
  for (const test of results) {
    if (test.status === 'passed' && !test.retried && test.ms !== undefined && test.ms > limitMs) slow.set(testKey(test), test)
  }
  if (slow.size === 0) return []
  const changes = new Map<string, Change>()
  for (const change of changesSince(root, base)) if (change.status !== 'D') changes.set(change.path, change)
  const added = new Map<string, number[]>()
  const addedIn = (file: string): number[] => {
    let lines = added.get(file)
    if (!lines) {
      const change = changes.get(file)
      // 只加了空白的行不算：在一个测试后面空一行再追加新测试，空行落在前一个测试的范围里，不能把它也算成改过
      lines = change ? diffLines(root, base, change).added.flatMap(item => (item.text.trim() === '' ? [] : [item.line])) : []
      added.set(file, lines)
    }
    return lines
  }
  return [...slow.values()]
    .filter(test => {
      const lines = addedIn(test.file)
      if (test.line === undefined) return lines.length > 0
      const start = test.line
      const later = results.flatMap(other => (other.file === test.file && other.line !== undefined && other.line > start ? [other.line] : []))
      const end = later.length > 0 ? Math.min(...later) - 1 : Infinity
      return lines.some(line => line >= start && line <= end)
    })
    .sort((a, b) => b.ms! - a.ms!)
}

/** focused 跑完相关测试后要说的：超了的算没过（fail），要当场改短；机器忙时超了的只提一句。没有超的不说。 */
export function budgetNote(root: string, base: string, run: Pick<Recorded, 'record' | 'results'>, maxSeconds: number): { fail: boolean; text: string } | undefined {
  const over = overBudget(root, base, run.results, maxSeconds * 1000)
  if (over.length === 0) return undefined
  const list = over.map(test => `${describeTest(test)}（${duration(test.ms!)}）`).join('、')
  const slowdown = run.record.slowdown
  if (slowdown !== undefined && slowdown >= BUSY) {
    return { fail: false, text: `这次比平时慢 ${slowdown} 倍，多半是机器忙，用时不准。这些新加或改过的测试超过了用时上限 ${maxSeconds} 秒，这次不算：${list}。机器空了再跑一次 focused 量。` }
  }
  return {
    fail: true,
    text: `这些测试是这次新加或改过的，用时超过上限 ${maxSeconds} 秒（${CONTRACT_FILE} 的 maxTestSeconds）：${list}。改短后再跑 focused：前面要的数据直接准备（调接口、写种子数据），只走这条测试要验证的那段流程，要查的多就拆成各自准备数据的几个测试；不要调大超时。`,
  }
}

/** 整组里平时就超过上限的测试（旧的长测试，focused 不拦）：有的话说一句，点名最慢的几个。 */
export function suiteOverBudget(store: Store, maxSeconds: number): string | undefined {
  const slow = [...usualMs(store, 'full')].filter(([, ms]) => ms > maxSeconds * 1000).sort((a, b) => b[1] - a[1])
  if (slow.length === 0) return undefined
  const named = slow.slice(0, SHOWN).map(([key, ms]) => {
    const [file, name] = key.split('\0')
    return `${file} 「${name}」（${duration(ms)}）`
  })
  return `整组里平时超过用时上限 ${maxSeconds} 秒的测试有 ${slow.length} 个，最慢的：${named.join('、')}。新加或改过的超了 focused 会拦，这些旧的要另外改短。`
}
