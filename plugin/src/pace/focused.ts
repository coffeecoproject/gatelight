// testpace focused 的选测：问 layermap 这次改动的相关测试，只从整组的测试（tests 规则找到的）里选，
// 再按它给的每处改动由哪些测试跑到（runBy），看选出的测试跑不跑得到每处改动，判断选得靠不靠得住。靠不住的时候不假装选准了，提示跑整组。
// layermap 按命名惯例认测试，和项目的 tests 规则不一定一致：规则排除的、规则外的练习脚本它也会给，
// 规则里不按惯例命名的它认不出。哪些算测试以 tests 规则为准，和整组一致。
// 改动写进数据库的字段，有不调用改动、只读这些字段的代码（data），跑到它们的测试也选，排在相关测试后面、另给名额。
// 它们不进"跑不跑得到改动"的判断：读字段的代码不一定受这次改动影响，选出的测试都没跑到读某个字段的代码时只提示，不当成要跑整组的理由。
// 提示分两种：整组里有测试跑到读它的代码、这次没选上（unreadData，整组会跑），和整组里没有测试跑到读它的代码（untestedData，缺测试）。
// 地图看不见的关系（扫目录、读清单找被测文件的测试，迁移和它的测试）由项目在 testpace.json 的 related 里写明：
// 改到写明的路径，那些测试一定跑，不占分支上的名额；地图跟不到的文件有写明的测试管着，不算选测靠不住。

import { layermap, LAYERMAP_COMMAND, type LayermapFailure, tooOld } from '../base/layermap.ts'
import { matcher } from '../base/glob.ts'
import type { Related } from './config.ts'
import { testMatcher } from './tests.ts'

/**
 * layermap 的 rank：0 到 1 以下调用改动，1 是改动里的测试，2 直接导入改动，3 同模块或同目录，
 * 3.5 可能通过测试支持文件或类型不明的对象用到，4 间接导入。
 * 在默认分支上 4 以下都跑（INDIRECT_RANK）。在分支上只跑直接相关的，3 以下（NEARBY_RANK）：同模块、同目录、
 * 可能经支持文件用到的那些常常是小半个整组，留给合回默认分支时的整组——开发要轻，合并兜底。
 * 在分支上还有个数上限（BRANCH_CAP）：这次改到的测试都跑，其余相关的按 rank 从近到远最多再跑这么多个文件。
 * 测试都经接口、页面去测的项目里，"请求了改动波及的接口"的测试很多只是拿那个接口造数据，一次能选中大半个整组，
 * rank 分不出谁在专门测它。同一档里怎么取见 nearest：看每条理由被多少个测试共用，共用少的先取，共用太多的只留一个代表。
 * 选得准不准不看 rank，看选出的测试跑不跑得到每处改动（untested）。
 */
export const INDIRECT_RANK = 4
export const NEARBY_RANK = 3
export const BRANCH_CAP = 8
/** rank 在这以下的是调用改动的测试：一定跑得到改动，不看它的理由被多少个测试共用。 */
export const CALLS_RANK = 1
/** 在分支上，跑到读改动写的字段的代码的测试，BRANCH_CAP 之外最多再选几个文件（怎么取见 nearest）。默认分支上不限。 */
export const DATA_CAP = 3

/** layermap check --json 里 testpace 用到的部分。 */
export interface LayermapCheck {
  files: Array<{ path: string; status: string }>
  tests: Array<{ path: string; rank: number; why: string }>
  unmapped: Array<{ path: string; kind: string }>
  /** 检查自己没做完的地方（追踪到上限、搜索超时、路径读不了等），漏掉的测试可能就在那里。layermap 0.1.41 起。 */
  incomplete: string[]
  runBy: RunBy
  data: DataImpact
}

/**
 * 改动写的（或改的迁移动到的）字段和表，读它们的代码（users），和跑到这些代码的测试（近的在前）。
 * tests 不跑改动，读的是改动留在数据库里的东西；已经在相关测试里的 layermap 不再列。
 * columns 的 runBy 是每个字段跑到读它的代码的全部测试，相关测试也算在内。layermap 0.1.61 起。
 */
export interface DataImpact {
  columns: Array<{ column: string; users: string[]; runBy: string[] }>
  tests: Array<{ path: string; why: string }>
}

/**
 * 每处改了代码的声明由哪些相关测试跑到（只改类型的不列）。layermap 0.1.58 起。
 * calls：代码直接或经别的代码（包括别的测试的代码）调用到它的；routes：不在 calls 里、只经请求路由跑到它的。
 * truncated：往上找调用方碰到上限停了，上面的测试可能没列出。
 */
export interface RunBy {
  changed: Array<{ declaration: string; calls: string[]; routes: string[] }>
  truncated: boolean
}

/** 选出的测试跑不到的改动：calls、routes 里都没有它们的声明。 */
export interface Untested {
  changed: string[]
  truncated: boolean
}

export type Selection =
  /** missing：PATH 里没有 layermap 命令（不是它出错）。 */
  | { kind: 'unavailable'; reason: string; missing?: true }
  | {
      kind: 'selected'
      changed: string[]
      /** 改动只涉及 ignore 路径和整组不跑的测试（规则外的、删掉的），也没有整组的测试和它们相关：不用跑测试。 */
      nothingToTest: boolean
      tests: string[]
      /** tests 里经数据读写选上的：跑到读改动写的字段的代码。 */
      byData: string[]
      /** tests 里 testpace.json 的 related 写明的。 */
      declared: string[]
      /** related 里匹配上了这次的改动、写的测试规则在整组里一个文件都没找到的路径规则。 */
      staleRelated: string[]
      /** 改动写的、有代码在读的字段，整组里有测试跑到读它的代码，这次都没选上。只提示。 */
      unreadData: string[]
      /** 改动写的、有代码在读的字段，整组里没有测试跑到读它的代码。只提示。 */
      untestedData: string[]
      /** 整组里和改动有关、却没选上的测试文件数（间接导入的；在分支上还有同模块、同目录的，超出个数上限的，和理由被太多测试共用、没当上代表的）。 */
      indirect: number
      /** layermap 认为相关、但不在 tests 规则里的测试文件，没选。 */
      outside: string[]
      unmapped: Array<{ path: string; kind: string }>
      incomplete: string[]
      /** 选出的测试跑不到的改动；没选出测试时为 null。 */
      untested: Untested | null
    }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 从 layermap check --json 的输出里读选测要的部分；缺字段（layermap 版本太旧）返回 undefined。 */
export function parseCheck(value: unknown): LayermapCheck | undefined {
  if (!isRecord(value)) return undefined
  if (!Array.isArray(value.files) || !Array.isArray(value.tests) || !Array.isArray(value.unmapped) || !Array.isArray(value.incomplete)) return undefined
  const runBy = value.runBy
  if (!isRecord(runBy) || !Array.isArray(runBy.changed) || typeof runBy.truncated !== 'boolean') return undefined
  const data = value.data
  if (!isRecord(data) || !Array.isArray(data.tests) || !Array.isArray(data.columns)) return undefined
  if (!data.columns.every(item => isRecord(item) && Array.isArray(item.users) && Array.isArray(item.runBy))) return undefined
  return value as unknown as LayermapCheck
}

/**
 * 选出的测试跑不到的改动，和把它们交给 layermap 再查一次的 untested.changed 同一个口径：只经路由跑到的算跑到。
 * 改到的测试不在 layermap 的相关测试里（不按惯例命名）时，runBy 不列它，它跑到的改动也算跑不到，宁可多提示整组。
 */
function untestedBy(runBy: RunBy, tests: readonly string[]): Untested {
  const chosen = new Set(tests)
  const changed = runBy.changed.filter(item => !item.calls.some(file => chosen.has(file)) && !item.routes.some(file => chosen.has(file))).map(item => item.declaration)
  return { changed, truncated: changed.length > 0 && runBy.truncated }
}

/**
 * 从候选的相关测试里最多取 cap 个文件，按 rank 从近到远。同一档里看 layermap 给的理由（why）被多少个候选共用：
 * 共用得少的，多半是专门测那处改动的；几十个测试共用的（比如都请求了"新建人员"），多半只是拿它造数据。
 * 所以每条理由先各取一个（共用少的在前），保证每处改动都有测试碰到；再取各条理由的第二个、第三个。
 * 共用的测试超过 cap 个的理由只留那一个代表：名额凑不满就不凑，不拿造数据的测试填。
 * 调用改动的测试（CALLS_RANK 以下）不受这条限制。cap 不限时（默认分支上）候选全取。
 * 这是推断：layermap 对每个测试只给最近的一条理由，真在测这处改动的测试被归到共用多的理由下，就可能取不到，留给整组。
 */
function nearest(candidates: LayermapCheck['tests'], cap: number): string[] {
  const shared = new Map<string, number>()
  const picks = candidates.map(test => {
    const turn = shared.get(test.why) ?? 0
    shared.set(test.why, turn + 1)
    return { ...test, turn }
  })
  const sharedBy = (why: string): number => shared.get(why) ?? 0
  return picks
    .filter(test => test.turn === 0 || test.rank < CALLS_RANK || sharedBy(test.why) <= cap)
    .sort((a, b) => a.rank - b.rank || a.turn - b.turn || sharedBy(a.why) - sharedBy(b.why))
    .slice(0, cap)
    .map(test => test.path)
}

/**
 * testpace.json 的 related 写明的测试：改动里（ignore 的不算）匹配某条路径规则的，取它的测试规则在整组里找到的文件。
 * covered 是有写明的测试管着的改动；stale 是匹配上了改动、测试规则在整组里一个都没找到的路径规则（测试改名、挪走了），它管的改动不算有测试管着。
 */
function declaredBy(related: Related, changed: readonly string[], isIgnored: (path: string) => boolean, suite: ReadonlySet<string>): { tests: string[]; covered: Set<string>; stale: string[] } {
  const tests = new Set<string>()
  const covered = new Set<string>()
  const stale: string[] = []
  const counted = changed.filter(path => !isIgnored(path))
  for (const [paths, rules] of Object.entries(related)) {
    const matches = counted.filter(matcher([paths]))
    if (matches.length === 0) continue
    const found = [...suite].filter(testMatcher(rules))
    if (found.length === 0) {
      stale.push(paths)
      continue
    }
    for (const path of found) tests.add(path)
    for (const path of matches) covered.add(path)
  }
  return { tests: [...tests], covered, stale }
}

/**
 * 从 layermap 的结果里选要跑的测试文件。suite 是整组的测试（tests 规则在工作区里找到的，和整组同一份），
 * inRules 判断路径在不在 tests 规则里（删掉的文件不在 suite 里，用它认出删掉的是不是整组的测试）。
 * 选 layermap 给的相关测试里在整组的，再加上这次改到、在整组里的测试文件（不按惯例命名的 layermap 认不出）。
 * limit 是选到哪一档为止（不含）：默认分支上是 INDIRECT_RANK，分支上是 NEARBY_RANK。
 * cap 是这次改到的测试以外最多再选几个文件（怎么取见 nearest）：默认分支上不限，分支上是 BRANCH_CAP。
 * dataCap 是经数据读写找到的测试（check.data.tests）在这之外最多再选几个，取法同 nearest：默认分支上不限，分支上是 DATA_CAP。
 * related 是 testpace.json 里写明的相关测试（见 declaredBy），和改到的测试一样都跑，不占 cap。
 */
export function select(
  check: LayermapCheck,
  isIgnored: (path: string) => boolean,
  suite: ReadonlySet<string>,
  inRules: (path: string) => boolean,
  limit: number = INDIRECT_RANK,
  cap: number = Infinity,
  dataCap: number = Infinity,
  related: Related = {},
): Selection {
  const changed = check.files.map(file => file.path)
  const nearby = check.tests.filter(test => test.rank < limit).map(test => test.path)
  // 这次改到的测试和 related 写明的都跑；其余相关的最多再取 cap 个
  const declared = declaredBy(related, changed, isIgnored, suite)
  const mine = new Set([...changed.filter(path => suite.has(path)), ...declared.tests])
  const kept = new Set([...mine, ...nearest(check.tests.filter(test => test.rank < limit && suite.has(test.path) && !mine.has(test.path)), cap)])
  const fromCalls = [...new Set([...nearby, ...changed, ...declared.tests])].filter(path => kept.has(path))
  // 经数据读写找到的，已经选上的不重复算；layermap 不给它们 rank，都按同一档交给 nearest，保留它给的远近顺序
  const readers = check.data.tests.filter(test => suite.has(test.path))
  const picked = new Set(nearest(
    readers.filter(test => !kept.has(test.path)).map(test => ({ ...test, rank: INDIRECT_RANK })),
    dataCap,
  ))
  const byData = [...new Set(readers.map(test => test.path))].filter(path => picked.has(path))
  const tests = [...fromCalls, ...byData]
  for (const path of byData) kept.add(path)
  const missed = check.data.columns.filter(item => item.users.length > 0 && !item.runBy.some(path => kept.has(path)))
  const unreadData = missed.filter(item => item.runBy.some(path => suite.has(path))).map(item => item.column)
  const untestedData = missed.filter(item => !item.runBy.some(path => suite.has(path))).map(item => item.column)
  const outside = [...new Set(nearby.filter(path => !suite.has(path)))]
  // 整组不跑的测试的改动，和 ignore 路径一样不用测：layermap 当成测试、规则又不收的（规则排除的测试、练习脚本），
  // 和删掉的整组测试（layermap 不列删掉的文件）
  const notRun = new Set([
    ...check.tests.filter(test => !suite.has(test.path)).map(test => test.path),
    ...check.files.filter(file => file.status === 'DELETED' && inRules(file.path)).map(file => file.path),
  ])
  return {
    kind: 'selected',
    changed,
    nothingToTest: tests.length === 0 && changed.every(path => isIgnored(path) || notRun.has(path)),
    tests,
    byData,
    declared: declared.tests,
    staleRelated: declared.stale,
    unreadData,
    untestedData,
    indirect: new Set([...check.tests, ...readers].filter(test => suite.has(test.path) && !kept.has(test.path)).map(test => test.path)).size,
    outside,
    // ignore 里的文件约定不影响测试，地图跟不到它们也无妨；related 写明了哪些测试管着的，也不用地图
    unmapped: check.unmapped.filter(file => !isIgnored(file.path) && !declared.covered.has(file.path)),
    incomplete: check.incomplete,
    untested: tests.length > 0 ? untestedBy(check.runBy, tests) : null,
  }
}

/**
 * 找不到 layermap 时告诉 agent 怎么补上。只在命令输出里说：插件的 bin/ 只在 Bash 工具的 PATH 里，
 * hook 进程查不到，会话开始时没法准确判断装没装。
 */
export const LAYERMAP_HINT = `装上 layermap 插件并开新会话（${LAYERMAP_COMMAND}），focused 就会只跑和改动相关的测试。`

/** 列出前几个，多的说一共几个：a、b、c 等 5 个。 */
export function someOf(items: string[], unit: string, shown = 3): string {
  const more = items.length > shown ? ` 等 ${items.length} ${unit}` : ''
  return `${items.slice(0, shown).join('、')}${more}`
}

/** layermap 认为相关、但不在 tests 规则里的测试：点出是哪几个，让 agent 判断是不是规则漏了。没有时为 undefined。 */
export function outsideNote(selection: Selection): string | undefined {
  if (selection.kind !== 'selected' || selection.outside.length === 0) return undefined
  return `不在 tests 规则里、没选的：${someOf(selection.outside, '个')}。是测试的话整组永远跑不到它，该补进 tests 规则；练习脚本、有意排除的不用管。`
}

/** related 里匹配上了这次的改动、却在整组里找不到测试的路径规则：多半是测试改名、挪走了，它管的改动就没有测试管着。没有时为 undefined。 */
export function staleRelatedNote(selection: Selection): string | undefined {
  if (selection.kind !== 'selected' || selection.staleRelated.length === 0) return undefined
  return `testpace.json 的 related 里 ${someOf(selection.staleRelated.map(paths => `"${paths}"`), '条')} 匹配上了这次的改动，写的测试在整组里一个都没找到（改名、挪走了，或不在 tests 规则里）：照现在的测试改过来。`
}

/** 选出的测试都没跑到读这些字段的代码：只提示，不算跑整组的理由。没选出测试，或者没有这样的字段时为 undefined。 */
export function unreadDataNote(selection: Selection): string | undefined {
  if (selection.kind !== 'selected' || selection.tests.length === 0) return undefined
  const notes = [
    ...(selection.unreadData.length > 0 ? [`这次改动写的 ${someOf(selection.unreadData, '个字段')} 有代码在读，跑到读它们的代码的测试这次没选上，整组会跑。`] : []),
    ...(selection.untestedData.length > 0 ? [`这次改动写的 ${someOf(selection.untestedData, '个字段')} 有代码在读，读它们的代码没有测试跑到。`] : []),
  ]
  return notes.length > 0 ? notes.join('') : undefined
}

/** 选测靠不住、应当跑整组的原因；空数组表示选测可以信。 */
export function fullReasons(selection: Selection): string[] {
  if (selection.kind === 'unavailable') return [selection.reason]
  if (selection.nothingToTest) return []
  const reasons: string[] = []
  if (selection.unmapped.length > 0) {
    reasons.push(`改了 ${someOf(selection.unmapped.map(file => `${file.path}（${file.kind}）`), '个')}，地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace.json 的 related 里写明）`)
  }
  if (selection.incomplete.length > 0) reasons.push(`layermap 这次检查没做完，可能漏选测试：${selection.incomplete.join('；')}`)
  if (selection.tests.length === 0) {
    const outside = selection.outside.length ? `（它找到的 ${selection.outside.length} 个都不在 tests 规则里，见上）` : ''
    reasons.push(`layermap 没找到和这次改动相关的测试${outside}`)
  }
  const untested = selection.untested
  if (untested && untested.changed.length > 0) {
    reasons.push(`选出的测试跑不到 ${someOf(untested.changed, '处')}`)
  }
  // 选测时已经没做完的，确认时多半也一样，不重复说
  if (untested?.truncated && selection.incomplete.length === 0) reasons.push('确认选出的测试跑不跑得到改动时，layermap 追踪到上限就停了')
  return reasons
}

/**
 * 问 layermap 这次改动（相对 base）的相关测试，选出要跑的，看哪些改动它们跑不到。
 * 只问一次：不把选出的测试交给 layermap 再查（它会把追踪整个重做一遍，大的改动要几十秒），跑不跑得到用 runBy 算。
 * 调 layermap 走底座的那一处（base/layermap.ts）。拿不到事实（找不到命令、它出错、版本太旧）就是选不了，退回建议跑整组。
 */
export function askLayermap(
  root: string,
  base: string,
  isIgnored: (path: string) => boolean,
  suite: ReadonlySet<string>,
  inRules: (path: string) => boolean,
  limit: number = INDIRECT_RANK,
  cap: number = Infinity,
  dataCap: number = Infinity,
  related: Related = {},
): Selection {
  const unavailable = (failure: LayermapFailure): Selection =>
    failure.kind === 'missing' ? { kind: 'unavailable', reason: '找不到 layermap 命令，没法按改动选测试', missing: true } : { kind: 'unavailable', reason: failure.problem }
  const answer = layermap(root, ['check', '--json', '--base', base])
  if (!answer.ok) return unavailable(answer)
  const check = parseCheck(answer.value)
  if (!check) return unavailable(tooOld())
  return select(check, isIgnored, suite, inRules, limit, cap, dataCap, related)
}
