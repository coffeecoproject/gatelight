// 项目的约定文件 testpace.json，底座看到的部分：接没接入、哪些路径不影响结果（ignore）、整个文件有没有问题。
// 别的字段归各模块（见 module.ts 的 fields、contractProblems），底座只把它们的问题合到一起。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultBranch, fileAt, refTip } from './git.ts'
import { modules } from './module.ts'
import { compareVersions } from './version.ts'

export const CONTRACT_FILE = 'testpace.json'

/** LayerMap 从这一版起认 LAYERMAP_VERSION、在输出里说是哪一版跑的：固定的版本要不低于它，才核对得了。 */
const LAYERMAP_PINNABLE = '0.1.60'

export interface Contract {
  /** 这份约定里写的、不影响结果的路径规则。文件写坏了读不出来时为空（按没有 ignore 算：要内容完全一致的通过记录）。判断时认哪些见 effectiveIgnore。 */
  ignore: string[]
  /** 检查用的 LayerMap 版本（"layermap"）；没写时跟着本机的版本走。哪一份约定里的算数见 base/layermap.ts。 */
  layermap?: string
  /** 文件的内容；不是合法的 JSON 对象时没有。 */
  raw?: Record<string, unknown>
  /** 约定的问题：格式不对、未知字段、ignore 写错，和各模块对自己字段的检查。有问题时整组跑不了。 */
  problems: string[]
}

/** 工作区接入了：根目录有 testpace.json。写坏了也算接入，问题由命令和会话说明讲出来。 */
export function joined(root: string): boolean {
  return existsSync(join(root, CONTRACT_FILE))
}

/** 工作区里的约定；没接入返回 undefined。 */
export function loadContract(root: string): Contract | undefined {
  return joined(root) ? readContract(readFileSync(join(root, CONTRACT_FILE), 'utf8')) : undefined
}

/**
 * 一个提交自己带的约定（提交里的 testpace.json）；提交里没有这个文件返回 undefined。
 * 合并门、停止门判断落到默认分支的代码时用它，不看工作区里的文件：工作区里没提交的改动、
 * 别的分支检出的旧文件都不该影响判断。
 */
export function contractAt(root: string, rev: string): Contract | undefined {
  const text = fileAt(root, rev, CONTRACT_FILE)
  return text === undefined ? undefined : readContract(text)
}

/** 默认分支上现在那份约定（本地的默认分支，没有就看 origin 上的）；认不出默认分支、那里没有 testpace.json 时没有。 */
export function landedContract(root: string): Contract | undefined {
  const branch = defaultBranch(root)
  const tip = branch ? (refTip(root, `refs/heads/${branch}`) ?? refTip(root, `refs/remotes/origin/${branch}`)) : undefined
  return tip ? contractAt(root, tip.commit) : undefined
}

/**
 * 判断"只改了不影响结果的路径"时认哪些 ignore 规则。ignore 是评判用的配置，走"合并后才生效"（见 judging.ts）：
 * 这份约定里有、默认分支上原来那份（landed）里也有的才认。分支上新加的规则这次不算，合并以后才生效；删掉的马上生效。
 * 默认分支上还没有约定（首次接入）时一条也不认。
 */
export function effectiveIgnore(contract: Contract | undefined, landed: Contract | undefined): string[] {
  if (!contract || !landed) return []
  return contract.ignore.filter(rule => landed.ignore.includes(rule))
}

/** 工作区里这份约定现在认的 ignore 规则（rules），和写了但要合并后才生效的（deferred）。 */
export function countedIgnore(root: string, contract: Contract | undefined): { rules: string[]; deferred: string[] } {
  const rules = effectiveIgnore(contract, landedContract(root))
  return { rules, deferred: (contract?.ignore ?? []).filter(rule => !rules.includes(rule)) }
}

/** 从 testpace.json 的内容读约定（工作区里的文件，或某个提交里的那份）。 */
export function readContract(text: string): Contract {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { ignore: [], problems: [`${CONTRACT_FILE} 不是合法的 JSON：${(error as Error).message}`] }
  }
  return parseContract(raw)
}

export function parseContract(raw: unknown): Contract {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ignore: [], problems: [`${CONTRACT_FILE} 应该是一个对象`] }
  }
  const record = raw as Record<string, unknown>
  const problems: string[] = []
  const known = new Set(['ignore', 'layermap', ...modules().flatMap(module => module.fields ?? [])])
  for (const key of Object.keys(record)) {
    if (!known.has(key)) problems.push(`未知字段 "${key}"`)
  }
  for (const module of modules()) problems.push(...(module.contractProblems?.(record) ?? []))
  let ignore: string[] = []
  if (record.ignore !== undefined) {
    if (!Array.isArray(record.ignore) || record.ignore.some(item => typeof item !== 'string' || item === '')) {
      problems.push('"ignore" 应该是路径规则的字符串数组')
    } else {
      ignore = record.ignore as string[]
    }
  }
  let layermap: string | undefined
  if (record.layermap !== undefined) {
    if (typeof record.layermap !== 'string' || !/^\d+\.\d+\.\d+$/.test(record.layermap)) problems.push('"layermap" 应该是 LayerMap 的版本号，比如 "0.1.60"')
    else if (compareVersions(record.layermap, LAYERMAP_PINNABLE) < 0) problems.push(`"layermap" 要 ${LAYERMAP_PINNABLE} 以上：更早的版本认不出固定的版本`)
    else layermap = record.layermap
  }
  return { ignore, ...(layermap ? { layermap } : {}), raw: record, problems }
}
