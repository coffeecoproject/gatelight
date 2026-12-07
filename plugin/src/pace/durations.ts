// 每个测试平时跑多久：按测试记最近几次通过时的用时。每次跑完拿这次通过的测试和它们平时的用时比，得出这次整体慢了几倍，
// 记在这次的运行记录上（PaceRun 的 slowdown）；超时没过、那次又慢得多的，多半是机器忙（见 results.ts）。
// 存在底座的记录目录里（.git/testpace/durations.json），同一个仓库的各个工作区共用：都在这台机器上跑。
// 整组、files、fast 分开记：整组一次交给框架的测试多、并行得多，同一个测试在里面本来就慢些。

import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Store, writeWhole } from '../base/store.ts'
import type { CommandKey } from './config.ts'
import type { TestResult } from './results.ts'
import { testKey } from './testlist.ts'

/** 每个测试留最近几次通过的用时，平时多久取中间那个：偶尔一两次慢的带不偏，真变慢了几次以后跟上。 */
const KEEP = 5
/** 能和平时比的测试少于这么多个时不算：几个测试的快慢说明不了机器忙不忙。 */
const MIN_COMPARED = 10
/** 这么久没再通过的测试不再留：删掉、改了名的，整组跑全时就去掉了，这里去掉只在别的跑法里出现过的。 */
const FORGET_MS = 30 * 24 * 3600 * 1000

interface Usual {
  /** 最近几次通过的用时（毫秒），旧的在前。 */
  ms: number[]
  /** 最近一次通过的时间。 */
  at: number
}

/** 按跑的命令分开，每个命令里按 testKey。 */
type Durations = Partial<Record<CommandKey, Record<string, Usual>>>

function durationsPath(store: Store): string {
  return join(store.dir, 'durations.json')
}

/** 记下的用时。还没有，或写坏了：当作空的，从头记。 */
function readDurations(store: Store): Durations {
  try {
    return JSON.parse(readFileSync(durationsPath(store), 'utf8')) as Durations
  } catch {
    return {}
  }
}

/** 每个测试平时跑多久（毫秒，最近几次通过的中间那个），按 testKey。 */
export function usualMs(store: Store, kind: CommandKey): Map<string, number> {
  return new Map(Object.entries(readDurations(store)[kind] ?? {}).map(([key, entry]) => [key, median(entry.ms)]))
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

/**
 * 这次通过的测试一共用了多久，是它们平时的几倍（两位小数）；能比的不够 MIN_COMPARED 个时为 undefined。
 * 比完把这次通过的用时记下（重试后才过的不记），慢的那次也记。几个工作区同时跑完时后写的盖掉先写的，少记一次不要紧。
 * whole：这次跑了全部测试、每个文件都交回了结果，结果里没有的测试是删掉、改了名的，不再留（不然 status 还会点名它们）。
 */
export function measureSlowdown(store: Store, kind: CommandKey, results: readonly TestResult[], whole = false): number | undefined {
  const passed = new Map<string, number>()
  for (const test of results) {
    if (test.status === 'passed' && !test.retried && test.ms !== undefined) passed.set(testKey(test), test.ms)
  }
  if (passed.size === 0) return undefined
  const all = readDurations(store)
  const usual = all[kind] ?? {}
  let before = 0
  let now = 0
  let compared = 0
  for (const [key, ms] of passed) {
    const entry = usual[key]
    if (!entry) continue
    before += median(entry.ms)
    now += ms
    compared += 1
  }
  const at = Date.now()
  for (const [key, ms] of passed) usual[key] = { ms: [...(usual[key]?.ms ?? []), ms].slice(-KEEP), at }
  const seen = new Set(results.map(testKey))
  for (const [key, entry] of Object.entries(usual)) {
    if (at - entry.at > FORGET_MS || (whole && !seen.has(key))) delete usual[key]
  }
  all[kind] = usual
  mkdirSync(store.dir, { recursive: true })
  writeWhole(durationsPath(store), JSON.stringify(all))
  return compared >= MIN_COMPARED && before > 0 ? Math.round((now / before) * 100) / 100 : undefined
}
