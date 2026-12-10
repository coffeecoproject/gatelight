// 整组里的测试分两批：这个工作区上一轮整组没过的测试所在的文件、layermap 认为和这次改动相关的先跑（pace/full.ts 的 firstTests），
// 它们有没过的整组就停；都过了再跑其余的。停下后代码不改再跑，只重跑没过的、再跑没跑到的（pace/full.ts 的 rerunFailed）。
// 示例项目的 files 换成 testpace run node-test，跑真实的 testpace 命令。
// 测试第几次调用没过靠仓库外的计数文件；不测 layermap 的用没有 layermap 的环境，先跑的只有上一轮没过的。

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { LayermapCheck } from '../src/pace/focused.ts'
import { MASS } from '../src/pace/results.ts'
import { agent, commit, fakeLayermap, gatedRepo, runs, sampleRepo, setConfig, sh, tempDir, testpace, withoutLayermap } from './helpers.ts'

/** 每个测试各数自己第几次被调用（从 0 数），环境变量 FAIL_<名字> 里的那几次没过。 */
const COUNT = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'

export const call = name => {
  const file = \`\${process.env.COUNT_DIR}/\${name}\`
  const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
  writeFileSync(file, String(n + 1))
  return n
}
export const failing = (name, n) => (process.env[\`FAIL_\${name}\`] ?? '').split(',').includes(String(n))
`
/** 一个测试文件，里面一个测试（在第 5 行）。 */
const testFile = (name: string): string => `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { call, failing } from './count.mjs'

test('${name}', () => assert.ok(!failing('${name}', call('${name}')), '${name}没过'))
`
/** files 命令：先在日志里写一行交给它的文件，再经 testpace run 跑（交回结果）。 */
const FILES = 'f() { echo "交给 files：$*"; testpace run node-test "$@"; }; f'
const CHECK = '整组的检查（full）'
const FIRST = '先跑的测试'
const ALL = '全部测试'
/** 示例项目自己的两个，加上 flip、other、watch。 */
const TEST_FILES = 5

interface Repo {
  repo: string
  /** 跑整组时的环境：没有 layermap；fail 是各测试第几次调用没过（从 0 数，逗号隔开）。 */
  env(fail?: Record<string, string>, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv
  /** 这个测试一共被调用了几次。 */
  calls(name: string): number
}

/** 示例项目，files 换成 FILES（在默认分支上提交，是项目本来就这样配），加上 flip、other、watch 三个测试文件（不提交）。 */
function flipRepo(repo = sampleRepo()): Repo {
  setConfig(repo, { files: FILES })
  commit(repo, '配置')
  writeFileSync(join(repo, 'tests', 'count.mjs'), COUNT)
  for (const name of ['flip', 'other', 'watch']) writeFileSync(join(repo, 'tests', `${name}.test.mjs`), testFile(name))
  const dir = tempDir('testpace-first-')
  return {
    repo,
    env: (fail = {}, base = withoutLayermap()) => ({ ...base, COUNT_DIR: dir, ...Object.fromEntries(Object.entries(fail).map(([name, on]) => [`FAIL_${name}`, on])) }),
    calls: name => (existsSync(join(dir, name)) ? Number(readFileSync(join(dir, name), 'utf8')) : 0),
  }
}

/** 改一处代码：同一份代码上的只重跑不再适用，整组从头跑。 */
const changeCode = (repo: string, name = 'extra'): void => writeFileSync(join(repo, 'src', `${name}.mjs`), 'export const x = 1\n')

const stepNames = (record: Record<string, unknown>): unknown[] => (record.steps as Array<{ name: string }>).map(step => step.name)
/** 最近一次整组的日志里，交给 files 的各批文件（一批一行）。 */
const handed = (repo: string): string[] => [...readFileSync(runs(repo).at(-1)!.log as string, 'utf8').matchAll(/^交给 files：(.*)$/gm)].map(match => match[1]!)

const layermapSays = (tests: LayermapCheck['tests']): LayermapCheck => ({
  files: [{ path: 'src/extra.mjs', status: 'ADDED' }],
  tests,
  unmapped: [],
  incomplete: [],
  runBy: { changed: [], truncated: false },
  data: { columns: [], tests: [] },
})

describe('整组里先跑上一轮没过的、和改动相关的测试', () => {
  test('先跑的测试里有没过的：整组停在这里、没过，其余的测试文件不交给 files；输出说先跑的里有没过的、其余几个没轮到', () => {
    const { repo, env, calls } = flipRepo()
    const fail = env({ flip: '0,1' })
    assert.equal(testpace(repo, ['full'], fail).code, 1)
    changeCode(repo)

    const r = testpace(repo, ['full'], fail)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, new RegExp(`^整组失败：${FIRST}（上一轮没过的、这次改动相关的 1 个文件）没通过`))
    assert.match(r.out, /flip没过/)
    assert.ok(r.out.includes(`先跑的 1 个文件里有没过的，其余 ${TEST_FILES - 1} 个没轮到。`), r.out)
    const record = runs(repo).at(-1)!
    assert.equal(record.result, 'fail')
    assert.deepEqual(stepNames(record), [CHECK, FIRST])
    assert.deepEqual(handed(repo), ['tests/flip.test.mjs'])
    assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [2, 1, 1])
    assert.match(testpace(repo, ['status'], fail).out, /：没有整组通过记录/)
  })

  test('先跑的是上一轮没过的测试所在的文件，加上 layermap 认为和这次改动（相对默认分支的分叉点）相关的，间接相关的也算、不设上限；上一轮没过的排在前面', () => {
    const { repo, env } = flipRepo()
    const related = Array.from({ length: 9 }, (_, i) => `tests/rel-${String(i + 1).padStart(2, '0')}.test.mjs`)
    for (const path of related) writeFileSync(join(repo, path), "import { test } from 'node:test'\ntest('相关', () => {})\n")
    commit(repo, '测试')
    const fork = sh(repo, 'git rev-parse HEAD').trim()
    sh(repo, 'git checkout -qb feature')
    changeCode(repo)
    commit(repo, '分支上的改动')
    assert.equal(testpace(repo, ['full'], env({ flip: '0' })).code, 1)
    changeCode(repo, 'more')

    // 都只是间接相关（rank 远在 focused 选的范围之外），一共 9 个（多过 focused 在分支上选的上限）
    const layermap = fakeLayermap(layermapSays(related.map(path => ({ path, rank: 7, why: 'imports indirectly' }))))
    const r = testpace(repo, ['full'], env({ flip: '0' }, layermap.env))
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(layermap.calls(), [['check', '--json', '--base', fork]])
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST, ALL])
    const [first, rest] = handed(repo)
    assert.equal(first, ['tests/flip.test.mjs', ...related].join(' '))
    assert.equal(rest, ['tests/format.test.mjs', 'tests/other.test.mjs', 'tests/price.test.mjs', 'tests/watch.test.mjs'].join(' '))
  })

  test('先跑的都过了，再跑其余的；全部测试都过了，留下整组通过记录', () => {
    const { repo, env, calls } = flipRepo()
    const fail = env({ flip: '0' })
    assert.equal(testpace(repo, ['full'], fail).code, 1)
    changeCode(repo)

    const r = testpace(repo, ['full'], fail)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, new RegExp(`^整组通过 · ${TEST_FILES} 个测试文件`))
    const record = runs(repo).at(-1)!
    assert.equal(record.result, 'pass')
    assert.deepEqual(stepNames(record), [CHECK, FIRST, ALL])
    assert.deepEqual(handed(repo), ['tests/flip.test.mjs', 'tests/format.test.mjs tests/other.test.mjs tests/price.test.mjs tests/watch.test.mjs'])
    assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [2, 2, 2])
    assert.match(testpace(repo, ['status'], fail).out, /最近一次整组：通过（[^）]+，是当前代码）/)
  })

  test('testpace.json 的 related 写明的测试也先跑：改动匹配上键、layermap 说没有相关的测试时，写明的照样排进先跑那批', () => {
    const { repo, env } = flipRepo()
    sh(repo, 'git checkout -qb feature')
    setConfig(repo, { related: { 'src/extra.mjs': ['tests/watch.test.mjs'] } })
    changeCode(repo)
    const layermap = fakeLayermap(layermapSays([]))
    const r = testpace(repo, ['full'], env({}, layermap.env))
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST, ALL])
    assert.deepEqual(handed(repo), ['tests/watch.test.mjs', 'tests/flip.test.mjs tests/format.test.mjs tests/other.test.mjs tests/price.test.mjs'])
  })

  describe('选不出先跑的、或先跑的就是全部测试：测试一批跑完', () => {
    /** 上一轮整组过了，改了代码再跑一次整组；返回这一次。 */
    const afterPass = (layermap?: NodeJS.ProcessEnv): Repo => {
      const flip = flipRepo()
      assert.equal(testpace(flip.repo, ['full'], flip.env()).code, 0)
      changeCode(flip.repo)
      const r = testpace(flip.repo, ['full'], flip.env({}, layermap))
      assert.equal(r.code, 0, r.out)
      assert.match(r.out, new RegExp(`^整组通过 · ${TEST_FILES} 个测试文件`))
      return flip
    }
    /** 最近一次整组跑了哪几段、交给 files 几批、全部测试那一段是不是全部文件。 */
    const layout = (repo: string): unknown => ({
      steps: stepNames(runs(repo).at(-1)!),
      batches: handed(repo).length,
      whole: readFileSync(runs(repo).at(-1)!.log as string, 'utf8').includes(`===== testpace ${ALL}（${TEST_FILES} 个文件）`),
    })
    const ONE_BATCH = { steps: [CHECK, ALL], batches: 1, whole: true }

    test('上一轮整组过了、找不到 layermap', () => {
      assert.deepEqual(layout(afterPass().repo), ONE_BATCH)
    })

    test('上一轮整组过了、layermap 出错', () => {
      const layermap = fakeLayermap(layermapSays([{ path: 'tests/watch.test.mjs', rank: 0, why: 'calls x' }]))
      assert.deepEqual(layout(afterPass({ ...layermap.env, FAKE_LAYERMAP_FAIL: '1' }).repo), ONE_BATCH)
    })

    test('上一轮整组过了、layermap 说没有相关的测试', () => {
      assert.deepEqual(layout(afterPass(fakeLayermap(layermapSays([])).env).repo), ONE_BATCH)
    })

    test('先跑的就是全部测试', () => {
      const all = ['flip', 'format', 'other', 'price', 'watch'].map(name => ({ path: `tests/${name}.test.mjs`, rank: 0, why: 'calls x' }))
      assert.deepEqual(layout(afterPass(fakeLayermap(layermapSays(all)).env).repo), ONE_BATCH)
    })
  })

  describe('停在先跑那批后，代码不改再跑整组', () => {
    /** 上一轮整组 flip（和 extra 里的）没过，改一处代码再跑：先跑那批（上一轮没过的文件）里 flip 又没过，整组停在先跑那段；返回停下的那次。 */
    const stopFirst = ({ repo, env }: Repo, fail: Record<string, string>, extra: string[] = []): ReturnType<typeof testpace> => {
      assert.equal(testpace(repo, ['full'], env(fail)).code, 1)
      changeCode(repo)
      const stopped = testpace(repo, ['full'], env(fail))
      assert.equal(stopped.code, 1, stopped.out)
      assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST])
      assert.deepEqual(handed(repo), [['tests/flip.test.mjs', ...extra].sort().join(' ')])
      return stopped
    }

    test('停在先跑那批的整组：失败输出说代码不改再跑只跑没过的测试和没跑到的其余文件；再跑只把它们交给 files，检查和先跑那批里过了的都不跑', () => {
      const flip = flipRepo()
      const { repo, env, calls } = flip
      // 先跑那批是 flip、other：flip 又没过，other 过了
      const fail = { flip: '0,1', other: '0' }
      const stopped = stopFirst(flip, fail, ['tests/other.test.mjs'])
      assert.ok(stopped.out.includes('先跑的 2 个文件里有没过的，其余 3 个没轮到。'), stopped.out)
      assert.doesNotMatch(stopped.out, /修好后整组从头跑/)
      assert.ok(
        stopped.out.includes('\n代码不改再跑一次 testpace full，只跑：先跑的测试（只重跑上一轮没过的 1 个测试）、全部测试（上一轮没跑到的其余 3 个文件）；别的在这份代码上已经过了。'),
        stopped.out,
      )
      assert.doesNotMatch(stopped.out, /代码没改再跑也是从头跑/)

      const again = testpace(repo, ['full'], env(fail))
      assert.equal(again.code, 0, again.out)
      const record = runs(repo).at(-1)!
      assert.equal(record.result, 'pass')
      assert.ok(record.rerunOf, '只重跑')
      assert.deepEqual(stepNames(record), [FIRST, ALL])
      assert.doesNotMatch(readFileSync(record.log as string, 'utf8'), /整组的检查/)
      assert.deepEqual(handed(repo), ['tests/flip.test.mjs:5', 'tests/format.test.mjs tests/price.test.mjs tests/watch.test.mjs'])
      assert.deepEqual(record.files, ['tests/flip.test.mjs:5', 'tests/format.test.mjs', 'tests/price.test.mjs', 'tests/watch.test.mjs'])
      assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [3, 2, 2])
    })

    test('只重跑没过的和没跑到的都过了：算这份代码的整组通过，合并门放行、再跑整组不重跑；status 说只重跑了没过的、跑了没跑到的其余测试', () => {
      const flip = flipRepo(gatedRepo())
      const { repo, env } = flip
      stopFirst(flip, { flip: '0,1' })
      assert.match(agent(repo, 'git add -A && git commit -qm 加测试').out, /testpace 合并门：这次要把 main 更新到/, '停在先跑那批的不放行')

      const again = testpace(repo, ['full'], env({ flip: '0,1' }))
      assert.equal(again.code, 0, again.out)
      assert.match(
        testpace(repo, ['status'], env()).out,
        /最近一次整组：通过（[^）]+，用时 \d+秒，只重跑了上一轮没过的测试、跑了没跑到的其余测试，是当前代码）/,
      )

      const count = runs(repo).length
      const third = testpace(repo, ['full'], env({ flip: '0,1' }))
      assert.equal(third.code, 0, third.out)
      assert.match(third.out, /^这份代码有整组通过记录（.+），不重跑。/)
      assert.equal(runs(repo).length, count)

      assert.equal(agent(repo, 'git commit -qm 加测试').code, 0, '快进到只重跑过了的这份代码')
    })

    test('重跑的测试又没过（同一个测试没过两次）：停在先跑那段，不说代码不改再跑一次；之后同一份代码从头跑全部', () => {
      const flip = flipRepo()
      const { repo, env, calls } = flip
      const fail = { flip: '0,1,2' }
      stopFirst(flip, fail)

      const third = testpace(repo, ['full'], env(fail))
      assert.equal(third.code, 1, third.out)
      assert.match(third.out, new RegExp(`^整组失败：${FIRST}（只重跑上一轮没过的 1 个测试）没通过`))
      assert.doesNotMatch(third.out, /代码不改再跑一次/)
      assert.deepEqual(stepNames(runs(repo).at(-1)!), [FIRST])

      const fourth = testpace(repo, ['full'], env(fail))
      assert.equal(fourth.code, 0, fourth.out)
      const record = runs(repo).at(-1)!
      assert.equal(record.rerunOf, undefined)
      assert.deepEqual(stepNames(record), [CHECK, FIRST, ALL])
      assert.deepEqual([calls('flip'), calls('watch')], [4, 2])
    })

    test('只重跑的那一轮停在重跑没过的那段：记下又没过的测试和没交给 files 的其余文件，给出 --unverified', () => {
      const flip = flipRepo()
      const { repo, env } = flip
      const fail = { flip: '0,1,2' }
      stopFirst(flip, fail)

      const third = testpace(repo, ['full'], env(fail))
      assert.equal(third.code, 1, third.out)
      const record = runs(repo).at(-1)!
      assert.ok(record.rerunOf, '只重跑')
      assert.deepEqual(stepNames(record), [FIRST])
      assert.deepEqual([...(record.unverified as string[])].sort(), [
        'tests/flip.test.mjs:5',
        'tests/format.test.mjs',
        'tests/other.test.mjs',
        'tests/price.test.mjs',
        'tests/watch.test.mjs',
      ])
      assert.ok(third.out.includes(`testpace files --unverified ${record.id}`), third.out)
    })

    test('重跑的都过了、没过的是这一轮头一回跑的其余文件里的：整组没过，说代码不改再跑只重跑它；再跑只把它（文件:行号）交给 files，过了算整组通过', () => {
      const flip = flipRepo()
      const { repo, env, calls } = flip
      const fail = { flip: '0,1', other: '1' }
      stopFirst(flip, fail)

      const third = testpace(repo, ['full'], env(fail))
      assert.equal(third.code, 1, third.out)
      assert.match(third.out, new RegExp(`^整组失败：${ALL}（上一轮没跑到的其余 ${TEST_FILES - 1} 个文件）没通过`))
      assert.ok(third.out.includes('\n代码不改再跑一次 testpace full，只跑：全部测试（只重跑上一轮没过的 1 个测试）；别的在这份代码上已经过了。'), third.out)

      const fourth = testpace(repo, ['full'], env(fail))
      assert.equal(fourth.code, 0, fourth.out)
      const record = runs(repo).at(-1)!
      assert.equal(record.result, 'pass')
      assert.ok(record.rerunOf, '只重跑')
      assert.deepEqual(stepNames(record), [ALL])
      assert.deepEqual(handed(repo), ['tests/other.test.mjs:5'])
      assert.deepEqual(record.files, ['tests/other.test.mjs:5'])
      assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [3, 3, 2])
    })

    test('停在先跑那段、有文件没交回结果的：不说代码不改再跑一次，下一轮从头跑', () => {
      const { repo, env, calls } = flipRepo()
      const fail = { flip: '0,1' }
      assert.equal(testpace(repo, ['full'], env(fail)).code, 1)
      // 一个测试都没有的文件（交不回结果），layermap 说它和改动相关，进先跑那批
      writeFileSync(join(repo, 'tests', 'empty.test.mjs'), "import 'node:test'\n")
      const layermap = fakeLayermap(layermapSays([{ path: 'tests/empty.test.mjs', rank: 0, why: 'calls x' }]))
      const stopped = testpace(repo, ['full'], env(fail, layermap.env))
      assert.equal(stopped.code, 1, stopped.out)
      assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST])
      assert.deepEqual(runs(repo).at(-1)!.notRun, ['tests/empty.test.mjs'])
      assert.doesNotMatch(stopped.out, /代码不改再跑一次/)

      // 从头跑：检查段照跑，先跑那批整个文件交给 files（empty 照旧交不回结果，整组停在先跑那段）
      testpace(repo, ['full'], env(fail, layermap.env))
      const record = runs(repo).at(-1)!
      assert.equal(record.rerunOf, undefined)
      assert.deepEqual(stepNames(record), [CHECK, FIRST])
      assert.deepEqual(handed(repo), ['tests/flip.test.mjs tests/empty.test.mjs'])
      assert.equal(calls('flip'), 3)
    })
  })

  test('先跑的都过了、其余的有没过的：整组没过；代码不改再跑整组只重跑上一轮没过的测试，都过了算整组通过', () => {
    const { repo, env, calls } = flipRepo()
    const fail = env({ flip: '0', other: '1' })
    assert.equal(testpace(repo, ['full'], fail).code, 1)
    changeCode(repo)
    const second = testpace(repo, ['full'], fail)
    assert.equal(second.code, 1, second.out)
    assert.match(second.out, new RegExp(`^整组失败：${ALL}（其余 ${TEST_FILES - 1} 个文件）没通过`))
    assert.ok(second.out.includes('\n代码不改再跑一次 testpace full，只跑：全部测试（只重跑上一轮没过的 1 个测试）；别的在这份代码上已经过了。'), second.out)
    assert.match(testpace(repo, ['status'], fail).out, /：没有整组通过记录/)

    const third = testpace(repo, ['full'], fail)
    assert.equal(third.code, 0, third.out)
    const record = runs(repo).at(-1)!
    assert.equal(record.result, 'pass')
    assert.ok(record.rerunOf, '只重跑')
    assert.deepEqual(record.files, ['tests/other.test.mjs:5'])
    assert.deepEqual(stepNames(record), [ALL])
    assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [2, 3, 2])
  })

  test('停在先跑那批时，只核对先跑的文件有没有交回结果：没跑的其余文件不算没交回', () => {
    const { repo, env } = flipRepo()
    assert.equal(testpace(repo, ['full'], env({ flip: '0,1' })).code, 1)
    // 一个测试都没有的文件（交不回结果），layermap 说它和改动相关
    writeFileSync(join(repo, 'tests', 'empty.test.mjs'), "import 'node:test'\n")
    const layermap = fakeLayermap(layermapSays([{ path: 'tests/empty.test.mjs', rank: 0, why: 'calls x' }]))
    const r = testpace(repo, ['full'], env({ flip: '0,1' }, layermap.env))
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST])
    assert.deepEqual(runs(repo).at(-1)!.notRun, ['tests/empty.test.mjs'])
    assert.match(r.out, /这些一条结果都没交回：tests\/empty\.test\.mjs。/)
  })

  test('整组停在先跑的测试那段：记下没过的测试和没轮到的其余文件，给出 --unverified；用它补跑，正好把这些交给 files', () => {
    const { repo, env, calls } = flipRepo()
    const fail = env({ flip: '0,1' })
    assert.equal(testpace(repo, ['full'], fail).code, 1)
    changeCode(repo)

    const r = testpace(repo, ['full'], fail)
    assert.equal(r.code, 1, r.out)
    const record = runs(repo).at(-1)!
    assert.deepEqual(stepNames(record), [CHECK, FIRST])
    const unverified = ['tests/flip.test.mjs:5', 'tests/format.test.mjs', 'tests/other.test.mjs', 'tests/price.test.mjs', 'tests/watch.test.mjs']
    assert.deepEqual([...(record.unverified as string[])].sort(), unverified)
    assert.ok(r.out.includes(`testpace files --unverified ${record.id}`), r.out)

    const again = testpace(repo, ['files', '--unverified', String(record.id)], fail)
    assert.equal(again.code, 0, again.out)
    assert.deepEqual([...(runs(repo).at(-1)!.files as string[])].sort(), unverified)
    assert.deepEqual([calls('flip'), calls('other'), calls('watch')], [3, 2, 2])
  })

  test('整组停在测试之前的检查（full 命令）：不记没验证到的测试，不提 --unverified', () => {
    const repo = sampleRepo()
    setConfig(repo, { full: 'node -e "process.exit(1)"' })
    const { env } = flipRepo(repo)
    const r = testpace(repo, ['full'], env({ flip: '0' }))
    assert.equal(r.code, 1, r.out)
    const record = runs(repo).at(-1)!
    assert.deepEqual(stepNames(record), [CHECK])
    assert.equal(record.unverified, undefined)
    assert.doesNotMatch(r.out, /--unverified/)
  })
})

describe('全部测试那段（先跑之外的其余文件）里没过的：提示在 testpace.json 的 related 里写明', () => {
  const NOTE = /不在这次改动的相关测试里/
  const noteFor = (file: string): string => `没过的 ${file} 不在这次改动的相关测试里：layermap 看不出它们和改动有关`

  test('分了先跑和其余两段、其余那段有没过的：提示点出没过的文件；没分段的不提示；代码不改只重跑上一轮没过的那一轮又没过，不提示', () => {
    const { repo, env } = flipRepo()
    const fail = env({ flip: '0', other: '1,2' })
    // 没有先跑的（没有上一轮、没有 layermap）：一批跑完，flip 没过
    const whole = testpace(repo, ['full'], fail)
    assert.equal(whole.code, 1, whole.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, ALL])
    assert.doesNotMatch(whole.out, NOTE)

    // 改了代码：先跑上一轮没过的 flip（过了），其余里 other 没过
    changeCode(repo)
    const split = testpace(repo, ['full'], fail)
    assert.equal(split.code, 1, split.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST, ALL])
    assert.ok(split.out.includes(noteFor('tests/other.test.mjs')), split.out)
    assert.ok(split.out.includes('在 testpace.json 的 related 里写明改哪些路径要跑它们'), split.out)

    // 代码不改：只重跑 other（又没过），没有上一轮没轮到的其余文件
    const rerun = testpace(repo, ['full'], fail)
    assert.equal(rerun.code, 1, rerun.out)
    assert.ok(runs(repo).at(-1)!.rerunOf, '只重跑')
    assert.doesNotMatch(rerun.out, NOTE)
  })

  test('先跑那段没过、整组停在那里的不提示；代码不改只重跑的那一轮，上一轮没轮到的其余文件里没过的也提示', () => {
    const { repo, env } = flipRepo()
    const fail = env({ flip: '0,1', other: '1' })
    assert.equal(testpace(repo, ['full'], fail).code, 1)
    changeCode(repo)
    const stopped = testpace(repo, ['full'], fail)
    assert.equal(stopped.code, 1, stopped.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST])
    assert.doesNotMatch(stopped.out, NOTE)

    // 只重跑 flip（过了），再跑上一轮没轮到的其余文件：other 没过
    const rerun = testpace(repo, ['full'], fail)
    assert.equal(rerun.code, 1, rerun.out)
    assert.ok(runs(repo).at(-1)!.rerunOf, '只重跑')
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [FIRST, ALL])
    assert.ok(rerun.out.includes(noteFor('tests/other.test.mjs')), rerun.out)
  })

  /** related 让 watch 先跑，其余文件里加一个有 count 个测试、都没过的 mass.test.mjs，跑一次整组。 */
  const massFailure = (count: number): ReturnType<typeof testpace> => {
    const { repo, env } = flipRepo()
    sh(repo, 'git checkout -qb feature')
    setConfig(repo, { related: { 'src/extra.mjs': ['tests/watch.test.mjs'] } })
    changeCode(repo)
    const cases = Array.from({ length: count }, (_, i) => `test('坏 ${i + 1}', () => assert.fail('没过'))`).join('\n')
    writeFileSync(join(repo, 'tests', 'mass.test.mjs'), `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n${cases}\n`)
    const r = testpace(repo, ['full'], env({}, fakeLayermap(layermapSays([])).env))
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(stepNames(runs(repo).at(-1)!), [CHECK, FIRST, ALL])
    return r
  }

  test('其余那段一次没过 20 个以上的测试（多半是共同的原因）不提示；19 个照样提示', () => {
    assert.equal(MASS, 20)
    const some = massFailure(MASS - 1)
    assert.ok(some.out.includes(noteFor('tests/mass.test.mjs')), some.out)
    assert.doesNotMatch(massFailure(MASS).out, NOTE)
  })
})
