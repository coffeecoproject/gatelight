// 单个测试的用时上限（testpace.json 的 maxTestSeconds）：focused 拦这次新加或改过的超时测试，机器忙时不判；status 列出整组里平时就超了的。
// 认"改过"的规则在真实的 git 仓库上直接调 overBudget、budgetNote 测；focused、status 在示例项目的副本上跑真实的命令。

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { budgetNote, overBudget } from '../src/pace/budget.ts'
import type { LayermapCheck } from '../src/pace/focused.ts'
import type { TestResult } from '../src/pace/results.ts'
import { commit, fakeLayermap, runs, sampleRepo, setConfig, sh, tempDir, testpace, withoutLayermap } from './helpers.ts'

/** 三个测试，分别在第 3、7、11 行声明。 */
const THREE = ["import { test } from 'node:test'", '', "test('一', () => {", '  one()', '})', '', "test('二', () => {", '  two()', '})', '', "test('三', () => {", '  three()', '})', ''].join('\n')

/** 一个有一次提交的仓库，里面是 t/a.test.mjs（THREE）和 t/b.test.mjs；返回仓库和那次提交。 */
function repoWithTests(): { repo: string; base: string } {
  const repo = tempDir('testpace-budget-')
  sh(repo, 'git init -q -b main')
  mkdirSync(join(repo, 't'))
  writeFileSync(join(repo, 't', 'a.test.mjs'), THREE)
  writeFileSync(join(repo, 't', 'b.test.mjs'), "test('乙', () => {})\n")
  commit(repo, 'init')
  return { repo, base: sh(repo, 'git rev-parse HEAD').trim() }
}

const LIMIT_MS = 1000
const passed = (file: string, name: string, line: number | undefined, ms: number, extra: Partial<TestResult> = {}): TestResult => ({
  file,
  name,
  ...(line === undefined ? {} : { line }),
  status: 'passed',
  ms,
  ...extra,
})
/** t/a.test.mjs 的三个测试都通过、都超了上限。 */
const SLOW_A = [passed('t/a.test.mjs', '一', 3, 2000), passed('t/a.test.mjs', '二', 7, 2000), passed('t/a.test.mjs', '三', 11, 2000)]
const names = (tests: TestResult[]): string[] => tests.map(test => test.name).sort()

describe('认出这次新加或改过的测试', () => {
  /** 把 t/a.test.mjs 的第 line 行改成 text（line 比行数大就加在末尾），返回被拦的测试名。 */
  const blockedAfterEditing = (line: number, text: string): string[] => {
    const { repo, base } = repoWithTests()
    const lines = THREE.split('\n')
    lines[line - 1] = text
    writeFileSync(join(repo, 't', 'a.test.mjs'), lines.join('\n'))
    return names(overBudget(repo, base, SLOW_A, LIMIT_MS))
  }

  test('改到的行落在哪个测试的范围里就算哪个改过：范围从它声明的那一行到同一个文件里下一个测试的前一行，最后一个到文件末尾；第一个测试之前的行不算哪个', () => {
    assert.deepEqual(blockedAfterEditing(8, '  two(2)'), ['二'], '测试里面的一行')
    assert.deepEqual(blockedAfterEditing(10, '// 加一句'), ['二'], '下一个测试的前一行')
    assert.deepEqual(blockedAfterEditing(7, "test('二', { timeout: 9 }, () => {"), ['二'], '声明的那一行')
    assert.deepEqual(blockedAfterEditing(11, "test('三', { timeout: 9 }, () => {"), ['三'], '最后一个测试声明的那一行')
    assert.deepEqual(blockedAfterEditing(15, '// 末尾加一句'), ['三'], '最后一个测试之后到文件末尾')
    assert.deepEqual(blockedAfterEditing(1, "import { test, describe } from 'node:test'"), [], '第一个测试之前')
  })

  test('原来就慢、这次没改过的测试不拦：同一个文件里别的测试改了也一样', () => {
    const { repo, base } = repoWithTests()
    assert.deepEqual(overBudget(repo, base, SLOW_A, LIMIT_MS), [], '整个文件没改')
    writeFileSync(join(repo, 't', 'a.test.mjs'), THREE.replace('  two()', '  two(2)'))
    assert.deepEqual(names(overBudget(repo, base, SLOW_A, LIMIT_MS)), ['二'])
  })

  test('只有空白的加行（空行、只有空格的行）不算改动：在慢测试后面先空一行再追加新测试，只算新加的那个，原来那个不算', () => {
    const { repo, base } = repoWithTests()
    appendFileSync(join(repo, 't', 'a.test.mjs'), "\n  \ntest('四', () => {})\n")
    assert.deepEqual(names(overBudget(repo, base, [...SLOW_A, passed('t/a.test.mjs', '四', 16, 2000)], LIMIT_MS)), ['四'])
  })

  test('只删了某个测试里的行、没加也没改的，不算它改过', () => {
    const { repo, base } = repoWithTests()
    writeFileSync(join(repo, 't', 'a.test.mjs'), THREE.replace('  two()\n', ''))
    assert.deepEqual(overBudget(repo, base, SLOW_A, LIMIT_MS), [])
  })

  test('框架不报行号的，文件有改动时里面超了的测试都算改过，没改动的文件不算', () => {
    const { repo, base } = repoWithTests()
    const results = [passed('t/a.test.mjs', '一', undefined, 2000), passed('t/a.test.mjs', '三', undefined, 2000), passed('t/b.test.mjs', '乙', undefined, 2000)]
    assert.deepEqual(overBudget(repo, base, results, LIMIT_MS), [])
    appendFileSync(join(repo, 't', 'a.test.mjs'), '// 改过\n')
    assert.deepEqual(names(overBudget(repo, base, results, LIMIT_MS)), ['一', '三'])
  })

  test('框架不报行号的，文件只删了行、没加也没改的，不算改过', () => {
    const { repo, base } = repoWithTests()
    writeFileSync(join(repo, 't', 'a.test.mjs'), THREE.replace('  two()\n', ''))
    assert.deepEqual(overBudget(repo, base, [passed('t/a.test.mjs', '二', undefined, 2000)], LIMIT_MS), [])
  })

  test('新文件里的测试都算改过：分支上提交了的、没提交的、没跟踪的都是', () => {
    const { repo, base } = repoWithTests()
    const NEW = "test('新一', () => {})\n\ntest('新二', () => {})\n"
    mkdirSync(join(repo, 'n'))
    writeFileSync(join(repo, 'n', 'committed.test.mjs'), NEW)
    commit(repo, '新测试')
    writeFileSync(join(repo, 'n', 'staged.test.mjs'), NEW)
    sh(repo, 'git add n/staged.test.mjs')
    writeFileSync(join(repo, 'n', 'untracked.test.mjs'), NEW)
    const results = ['committed', 'staged', 'untracked'].flatMap(name => [passed(`n/${name}.test.mjs`, `${name} 一`, 1, 2000), passed(`n/${name}.test.mjs`, `${name} 二`, 3, 2000)])
    assert.deepEqual(names(overBudget(repo, base, results, LIMIT_MS)), names(results))
    // 不报行号的也算
    assert.deepEqual(names(overBudget(repo, base, [passed('n/untracked.test.mjs', '无行号', undefined, 2000)], LIMIT_MS)), ['无行号'])
  })

  test('新加或改过的测试里，没超上限（刚好等于也不算超）、重试之后才过的、没过的都不拦', () => {
    const { repo, base } = repoWithTests()
    writeFileSync(join(repo, 't', 'new.test.mjs'), "test('a', () => {})\ntest('b', () => {})\ntest('c', () => {})\ntest('d', () => {})\ntest('e', () => {})\n")
    const results = [
      passed('t/new.test.mjs', '快', 1, 300),
      passed('t/new.test.mjs', '刚好', 2, LIMIT_MS),
      passed('t/new.test.mjs', '重试后才过', 3, 2000, { retried: true }),
      { file: 't/new.test.mjs', line: 4, name: '没过', status: 'failed', ms: 2000 } satisfies TestResult,
      passed('t/new.test.mjs', '超了', 5, LIMIT_MS + 1),
    ]
    assert.deepEqual(names(overBudget(repo, base, results, LIMIT_MS)), ['超了'])
  })
})

describe('focused 跑完相关测试后怎么说', () => {
  /** 新加了一个没跟踪的测试文件、里面的测试超了 1 秒上限的仓库。 */
  const withNewSlowTest = (): { repo: string; base: string; results: TestResult[] } => {
    const { repo, base } = repoWithTests()
    writeFileSync(join(repo, 't', 'new.test.mjs'), "test('慢', () => {})\n")
    return { repo, base, results: [passed('t/new.test.mjs', '慢', 1, 2400), passed('t/a.test.mjs', '一', 3, 2000)] }
  }

  test('有超了的：算没过，点名（文件:行号 「名字」（用时）），说怎么改短，不要调大超时', () => {
    const { repo, base, results } = withNewSlowTest()
    const note = budgetNote(repo, base, { record: {} as never, results }, 1)
    assert.equal(note?.fail, true)
    assert.match(note!.text, /^这些测试是这次新加或改过的，用时超过上限 1 秒（testpace\.json 的 maxTestSeconds）：t\/new\.test\.mjs:1 「慢」（2秒）。改短后再跑 focused：/)
    assert.match(note!.text, /不要调大超时/)
    assert.doesNotMatch(note!.text, /「一」/)
  })

  test('这次比平时慢 1.5 倍以上（机器忙）：超了的不算没过，提一句多半是机器忙、这次不算；不到 1.5 倍照样算没过', () => {
    const { repo, base, results } = withNewSlowTest()
    const busy = budgetNote(repo, base, { record: { slowdown: 1.5 } as never, results }, 1)
    assert.equal(busy?.fail, false)
    assert.match(busy!.text, /^这次比平时慢 1\.5 倍，多半是机器忙，用时不准。这些新加或改过的测试超过了用时上限 1 秒，这次不算：t\/new\.test\.mjs:1 「慢」（2秒）。/)
    assert.equal(budgetNote(repo, base, { record: { slowdown: 1.49 } as never, results }, 1)?.fail, true)
  })

  test('没有超了的：什么都不说', () => {
    const { repo, base, results } = withNewSlowTest()
    assert.equal(budgetNote(repo, base, { record: {} as never, results }, 3), undefined)
  })
})

describe('testpace focused 拦超时的测试', () => {
  /** 原来就有一个慢测试（第 4 行），等 600 毫秒；上限 0.3 秒。 */
  const SLOW = "import { test } from 'node:test'\nconst wait = ms => new Promise(resolve => setTimeout(resolve, ms))\n\ntest('原来就慢', () => wait(600))\n"
  const changedSlow: LayermapCheck = {
    files: [{ path: 'tests/slow.test.mjs', status: 'MODIFIED' }],
    tests: [{ path: 'tests/slow.test.mjs', rank: 0, why: 'changed' }],
    unmapped: [],
    incomplete: [],
    runBy: { changed: [], truncated: false },
    data: { columns: [], tests: [] },
  }

  /** 示例项目接上 testpace run node-test、上限 0.3 秒，默认分支上提交了 tests/slow.test.mjs（head 跟在 SLOW 后面），再开一个分支。 */
  const slowRepo = (head = ''): string => {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test', maxTestSeconds: 0.3 })
    writeFileSync(join(repo, 'tests', 'slow.test.mjs'), SLOW + head)
    commit(repo, '慢测试')
    sh(repo, 'git checkout -qb feature')
    return repo
  }

  test('分支上在已有的慢测试后面空一行、加一个超了上限的测试：focused 没过，只点名新加的那个，原来就慢的不拦', () => {
    const repo = slowRepo()
    appendFileSync(join(repo, 'tests', 'slow.test.mjs'), "\ntest('新加的慢测试', () => wait(600))\n")
    const r = testpace(repo, ['focused'], fakeLayermap(changedSlow).env)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /\n相关测试通过 · 用时 \d+秒\n这些测试是这次新加或改过的，用时超过上限 0\.3 秒（testpace\.json 的 maxTestSeconds）：tests\/slow\.test\.mjs:6 「新加的慢测试」（1秒）。改短后再跑 focused：.*不要调大超时。\n$/)
    assert.doesNotMatch(r.out, /原来就慢/)
  })

  test('这次比平时慢 1.5 倍以上时超了的不算：focused 照常通过，提一句多半是机器忙、这次不算', () => {
    // 十个测试平时 1 毫秒，这次各等 30 毫秒：这次比平时慢得多
    const repo = slowRepo("for (let i = 1; i <= 10; i += 1) test(`比快慢 ${i}`, () => wait(30))\n")
    const usual = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`tests/slow.test.mjs\0比快慢 ${i + 1}`, { ms: [1], at: Date.now() }]))
    mkdirSync(join(repo, '.git', 'testpace'), { recursive: true })
    writeFileSync(join(repo, '.git', 'testpace', 'durations.json'), JSON.stringify({ files: usual }))
    appendFileSync(join(repo, 'tests', 'slow.test.mjs'), "\ntest('新加的慢测试', () => wait(600))\n")
    const r = testpace(repo, ['focused'], fakeLayermap(changedSlow).env)
    assert.equal(r.code, 0, r.out)
    assert.ok((runs(repo).at(-1)!.slowdown as number) >= 1.5, String(runs(repo).at(-1)!.slowdown))
    assert.match(r.out, /\n这次比平时慢 [\d.]+ 倍，多半是机器忙，用时不准。这些新加或改过的测试超过了用时上限 0\.3 秒，这次不算：tests\/slow\.test\.mjs:7 「新加的慢测试」（1秒）。/)
  })

  test('这次跑的时候机器负载到了 CPU 核数（每核 1）时超了的不算：focused 照常通过，说出负载是核数的几倍、这次不算', () => {
    const repo = slowRepo()
    appendFileSync(join(repo, 'tests', 'slow.test.mjs'), "\ntest('新加的慢测试', () => wait(600))\n")
    const r = testpace(repo, ['focused'], { ...fakeLayermap(changedSlow).env, FAKE_LOADAVG: String(availableParallelism()) })
    assert.equal(r.code, 0, r.out)
    assert.equal(runs(repo).at(-1)!.load, 1)
    assert.match(r.out, /\n这次跑的时候机器负载是 CPU 核数的 1 倍，多半是机器忙，用时不准。这些新加或改过的测试超过了用时上限 0\.3 秒，这次不算：tests\/slow\.test\.mjs:6 「新加的慢测试」（1秒）。/)
  })
})

describe('testpace status 说用时上限', () => {
  /** 整组（full）记的用时，按 testKey；files 的另记。 */
  const writeDurations = (repo: string): void => {
    const at = Date.now()
    const entry = (ms: number[]) => ({ ms, at })
    const full = {
      'tests/a.test.mjs\0甲': entry([70_000, 90_000, 80_000]),
      'tests/b.test.mjs\0乙': entry([61_000]),
      'tests/c.test.mjs\0丙': entry([120_000]),
      'tests/d.test.mjs\0丁': entry([65_000]),
      // 中位数没超：偶尔一次慢的不算
      'tests/e.test.mjs\0戊': entry([200_000, 1_000, 1_000]),
      // 刚好等于上限不算超
      'tests/f.test.mjs\0己': entry([60_000]),
    }
    mkdirSync(join(repo, '.git', 'testpace'), { recursive: true })
    writeFileSync(join(repo, '.git', 'testpace', 'durations.json'), JSON.stringify({ full, files: { 'tests/g.test.mjs\0庚': entry([300_000]) } }))
  }

  test('配置里显示上限；整组记的用时（最近几次通过的中位数）超过上限的，说有几个、点名最慢的 3 个', () => {
    const repo = sampleRepo()
    writeDurations(repo)
    const out = testpace(repo, ['status']).out
    assert.match(out, /\n {2}maxTestSeconds: 60（单个测试的用时上限，秒）\n/)
    const line = /^整组里平时超过用时上限 60 秒的测试有 (\d+) 个，最慢的：(.*)$/m.exec(out)
    assert.ok(line, out)
    assert.equal(line[1], '4')
    assert.deepEqual(line[2]!.split('。')[0]!.split('、').sort(), ['tests/a.test.mjs 「甲」（1分20秒）', 'tests/c.test.mjs 「丙」（2分00秒）', 'tests/d.test.mjs 「丁」（1分05秒）'].sort())
  })

  test('按配置的上限算，没有超的不说这一行', () => {
    const repo = sampleRepo()
    writeDurations(repo)
    setConfig(repo, { maxTestSeconds: 130 })
    const out = testpace(repo, ['status']).out
    assert.match(out, /\n {2}maxTestSeconds: 130（单个测试的用时上限，秒）\n/)
    assert.doesNotMatch(out, /超过用时上限/)
    assert.doesNotMatch(testpace(sampleRepo(), ['status']).out, /超过用时上限/, '还没有用时记录')
  })

  test('删掉的慢测试：下一次跑了全部测试的整组过后，status 不再点名它，还在的照样点名', () => {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test', maxTestSeconds: 0.3 })
    commit(repo, '用 testpace run 跑测试')
    const head = "import { test } from 'node:test'\nconst wait = ms => new Promise(resolve => setTimeout(resolve, ms))\n\ntest('留下的慢测试', () => wait(600))\n"
    writeFileSync(join(repo, 'tests', 'slow.test.mjs'), `${head}test('删掉的慢测试', () => wait(600))\n`)
    const before = testpace(repo, ['full'])
    assert.equal(before.code, 0, before.out)
    assert.match(testpace(repo, ['status']).out, /^整组里平时超过用时上限 0\.3 秒的测试有 2 个/m)
    writeFileSync(join(repo, 'tests', 'slow.test.mjs'), head)
    const after = testpace(repo, ['full'])
    assert.equal(after.code, 0, after.out)
    const out = testpace(repo, ['status']).out
    assert.match(out, /^整组里平时超过用时上限 0\.3 秒的测试有 1 个，最慢的：tests\/slow\.test\.mjs 「留下的慢测试」/m)
    assert.doesNotMatch(out, /删掉的慢测试/)
  })
})

describe('整组跑全了才去掉用时记录里这次没出现的测试', () => {
  // 预先写进记录的"之前记过的慢测试"，整组本身真跑：这样不用每个慢测试都真等那么久
  const GONE = 'tests/gone.test.mjs\0删掉的慢测试'
  const durationsFile = (repo: string): string => join(repo, '.git', 'testpace', 'durations.json')
  const readDurations = (repo: string): Record<string, Record<string, { ms: number[]; at: number }>> =>
    existsSync(durationsFile(repo)) ? JSON.parse(readFileSync(durationsFile(repo), 'utf8')) : {}
  /** 往 kind 一类的用时记录里加几条（按 testKey，最近一次通过是现在），已经记了的留着。 */
  const remember = (repo: string, kind: 'full' | 'files', entries: Record<string, number[]>): void => {
    const all = readDurations(repo)
    all[kind] = { ...all[kind], ...Object.fromEntries(Object.entries(entries).map(([key, ms]) => [key, { ms, at: Date.now() }])) }
    mkdirSync(join(repo, '.git', 'testpace'), { recursive: true })
    writeFileSync(durationsFile(repo), JSON.stringify(all))
  }
  /** status 那一行：超过 60 秒上限的有几个、点名的最慢几个（按顺序）。 */
  const slowLine = (repo: string): { count: number; named: string[] } | undefined => {
    const out = testpace(repo, ['status'], withoutLayermap()).out
    const line = /^整组里平时超过用时上限 60 秒的测试有 (\d+) 个，最慢的：(.*?)。新加或改过的/m.exec(out)
    return line ? { count: Number(line[1]), named: line[2]!.split('、') } : undefined
  }
  const stepNames = (repo: string): unknown[] => (runs(repo).at(-1)!.steps as Array<{ name: string }>).map(step => step.name)
  /** 示例项目接上 testpace run node-test，加上 tests 下的几个文件，都在默认分支上提交（项目本来就这样配）。 */
  const fullRepo = (files: Record<string, string> = {}): string => {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test' })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, 'tests', name), text)
    commit(repo, '用 testpace run 跑测试')
    return repo
  }
  /** 环境变量 MAKE_FAIL 有值时没过的测试，代码不变就能让整组过或不过。 */
  const SWITCH = { 'switch.test.mjs': "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n\ntest('看开关的测试', () => assert.ok(!process.env.MAKE_FAIL, '开关打开了'))\n" }
  // 没有 layermap：先跑的测试只有上一轮没过的，结果不随本机装没装 layermap 变
  const env = (fail = false): NodeJS.ProcessEnv => ({ ...withoutLayermap(), ...(fail ? { MAKE_FAIL: '1' } : {}) })

  test('停在全部测试那一段的整组也算跑全：结果里出现了的慢测试照样留着，没过的、test.skip 跳过的、{ skip: true } 跳过的、照常通过的都还在 status 上，没出现的去掉', () => {
    const repo = fullRepo({
      'kept.test.mjs': [
        "import { test } from 'node:test'",
        '',
        "test('没过的慢测试', () => { throw new Error('没过') })",
        "test.skip('跳过的慢测试', () => {})",
        "test('选项跳过的慢测试', { skip: true }, () => {})",
        "test('照常通过的慢测试', () => {})",
        '',
      ].join('\n'),
    })
    remember(repo, 'full', {
      [GONE]: [120_000],
      'tests/kept.test.mjs\0没过的慢测试': [90_000],
      'tests/kept.test.mjs\0跳过的慢测试': [80_000],
      'tests/kept.test.mjs\0选项跳过的慢测试': [70_000],
      'tests/kept.test.mjs\0照常通过的慢测试': [65_000, 65_000],
    })
    assert.equal(slowLine(repo)?.count, 5)
    const r = testpace(repo, ['full'], env())
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(stepNames(repo), ['整组的检查（full）', '全部测试'])
    assert.deepEqual(slowLine(repo), {
      count: 4,
      named: ['tests/kept.test.mjs 「没过的慢测试」（1分30秒）', 'tests/kept.test.mjs 「跳过的慢测试」（1分20秒）', 'tests/kept.test.mjs 「选项跳过的慢测试」（1分10秒）'],
    })
  })

  test('整组停在先跑的测试那一段（其余文件没跑）：记录里没出现的慢测试不去掉，status 照样点名', () => {
    const repo = fullRepo(SWITCH)
    assert.equal(testpace(repo, ['full'], env(true)).code, 1, '上一轮没过，这一轮它的文件先跑')
    // 改一处代码：同一份代码上会只重跑没过的，改了才从头跑、先跑它
    writeFileSync(join(repo, 'src', 'extra.mjs'), 'export const x = 1\n')
    remember(repo, 'full', { [GONE]: [120_000] })
    const r = testpace(repo, ['full'], env(true))
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(stepNames(repo), ['整组的检查（full）', '先跑的测试'])
    assert.deepEqual(slowLine(repo), { count: 1, named: ['tests/gone.test.mjs 「删掉的慢测试」（2分00秒）'] })
  })

  test('只重跑上一轮没过的测试那一轮：记录里没出现的慢测试不去掉，status 照样点名', () => {
    const repo = fullRepo(SWITCH)
    assert.equal(testpace(repo, ['full'], env(true)).code, 1)
    remember(repo, 'full', { [GONE]: [120_000] })
    const r = testpace(repo, ['full'], env())
    assert.equal(r.code, 0, r.out)
    assert.ok(runs(repo).at(-1)!.rerunOf, '只重跑')
    assert.deepEqual(slowLine(repo), { count: 1, named: ['tests/gone.test.mjs 「删掉的慢测试」（2分00秒）'] })
  })

  test('有文件一条结果都没交回的整组：记录里没出现的慢测试不去掉，status 照样点名', () => {
    // 一个测试都没有的文件交不回结果
    const repo = fullRepo({ 'empty.test.mjs': "import 'node:test'\n" })
    remember(repo, 'full', { [GONE]: [120_000] })
    const r = testpace(repo, ['full'], env())
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(stepNames(repo), ['整组的检查（full）', '全部测试'])
    assert.deepEqual(runs(repo).at(-1)!.notRun, ['tests/empty.test.mjs'])
    assert.deepEqual(slowLine(repo), { count: 1, named: ['tests/gone.test.mjs 「删掉的慢测试」（2分00秒）'] })
  })

  test('整组跑全只去掉整组（full）一类的记录：files、focused 记的用时不动', () => {
    const repo = fullRepo()
    remember(repo, 'full', { [GONE]: [120_000] })
    remember(repo, 'files', { [GONE]: [120_000] })
    const r = testpace(repo, ['full'], env())
    assert.equal(r.code, 0, r.out)
    const after = readDurations(repo)
    assert.equal(after.full?.[GONE], undefined, '这一轮是跑全了的整组')
    assert.deepEqual(after.files?.[GONE]?.ms, [120_000])
  })
})
