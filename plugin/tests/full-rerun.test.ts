// 同一份代码上一轮整组只在"全部测试"那一段没过：再跑 testpace full 只重跑没过的测试（base/full.ts 的 rerunPart、pace/full.ts 的 rerunFailed）。
// 示例项目的 files 换成 testpace run node-test，跑真实的 testpace 命令。测试第几次调用没过靠仓库外的计数文件，代码一直不变。

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { agent, commit, gatedRepo, runs, sampleRepo, setConfig, tempDir, testpace, withoutLayermap } from './helpers.ts'

/** 每个测试各数自己第几次被调用（从 0 数），在 FAIL_ON 里的那几次没过。 */
const COUNT = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'

export const call = name => {
  const file = \`\${process.env.FLIP}-\${name}\`
  const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0
  writeFileSync(file, String(n + 1))
  return n
}
export const failing = n => process.env.FAIL_ON.split(',').includes(String(n))
`
const FLIP = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { call, failing } from './count.mjs'

test('甲', () => assert.ok(!failing(call('甲')), '甲没过'))
test('乙', () => assert.ok(!failing(call('乙')), '乙没过'))
`
/** 另一个测试文件里从不失败的测试，只数自己跑了几次（node:test 按行给的也整个文件跑，同一个文件里的别的测试看不出跑没跑）。 */
const WATCH = `import { test } from 'node:test'
import { call } from './count.mjs'

test('旁观', () => { call('旁观') })
`
const TARGETS = ['tests/flip.test.mjs:5', 'tests/flip.test.mjs:6']
const BOTH_STEPS = ['整组的检查（full）', '全部测试']
const AGAIN = '代码不改再跑一次 testpace full，只跑：全部测试（只重跑上一轮没过的 2 个测试）；别的在这份代码上已经过了。'

interface Flip {
  repo: string
  env: NodeJS.ProcessEnv
  /** 这个测试一共被调用了几次。 */
  calls(name: string): number
}

/** 接上 testpace run node-test 的示例项目（配置提交在默认分支上），加上 FLIP、WATCH 两个测试文件（不提交）。 */
function flipRepo(failOn: string, repo = sampleRepo()): Flip {
  setConfig(repo, { files: 'testpace run node-test' })
  commit(repo, '配置')
  writeFileSync(join(repo, 'tests', 'count.mjs'), COUNT)
  writeFileSync(join(repo, 'tests', 'flip.test.mjs'), FLIP)
  writeFileSync(join(repo, 'tests', 'watch.test.mjs'), WATCH)
  const counter = join(tempDir('testpace-rerun-'), 'count')
  return {
    repo,
    // 没有 layermap：先跑的测试只有上一轮没过的，结果不随本机装没装 layermap 变
    env: { ...withoutLayermap(), FLIP: counter, FAIL_ON: failOn },
    calls: name => (existsSync(`${counter}-${name}`) ? Number(readFileSync(`${counter}-${name}`, 'utf8')) : 0),
  }
}

const stepNames = (record: Record<string, unknown>): unknown[] => (record.steps as Array<{ name: string }>).map(step => step.name)

/**
 * 最近一次整组从头跑了：各段都跑了，不是只重跑。上一轮有没过的测试的，它们所在的文件先跑（firstFailed），
 * 其余的再跑（full-first.test.ts 测先跑的规则）。
 */
function ranFromScratch(repo: string, firstFailed: boolean): void {
  const last = runs(repo).at(-1)!
  assert.deepEqual(stepNames(last), firstFailed ? ['整组的检查（full）', '先跑的测试', '全部测试'] : BOTH_STEPS)
  assert.equal(last.rerunOf, undefined)
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

describe('整组只重跑上一轮没过的测试', () => {
  test('上一轮只在全部测试那一段没过：失败时说下一轮只重跑；再跑整组只把没过的测试（文件:行号）交给 files，前面的段和别的测试都不跑', () => {
    const { repo, env, calls } = flipRepo('0')
    const first = testpace(repo, ['full'], env)
    assert.equal(first.code, 1, first.out)
    assert.match(first.out, /^整组失败：全部测试（4 个文件）没通过/)
    assert.ok(first.out.includes(`\n${AGAIN}`), first.out)

    const second = testpace(repo, ['full'], env)
    assert.equal(second.code, 0, second.out)
    const record = runs(repo).at(-1)!
    assert.deepEqual(record.files, TARGETS)
    assert.deepEqual(stepNames(record), ['全部测试'])
    assert.doesNotMatch(readFileSync(record.log as string, 'utf8'), /整组的检查/)
    assert.deepEqual([calls('甲'), calls('乙'), calls('旁观')], [2, 2, 1])
  })

  test('只重跑的都过了：算这份代码的整组通过记录，合并门放行、再跑整组不重跑；输出和 status 说明只重跑了上一轮没过的', () => {
    const { repo, env } = flipRepo('0', gatedRepo())
    assert.equal(testpace(repo, ['full'], env).code, 1)
    const failedLog = runs(repo).at(-1)!.log as string
    assert.match(agent(repo, 'git add -A && git commit -qm 加测试').out, /testpace 合并门：这次要把 main 更新到/, '没过的整组不放行')

    const second = testpace(repo, ['full'], env)
    assert.equal(second.code, 0, second.out)
    assert.match(second.out, /^整组通过 · 上一轮整组（[^）]+）在同一份代码上只有 2 个测试没过，这次只重跑了它们 · 用时 \d+秒 · 代码 [0-9a-f]{10}\n/)
    assert.match(second.out, new RegExp(`\n重跑过了的：tests/flip\\.test\\.mjs:5 「甲」、tests/flip\\.test\\.mjs:6 「乙」。上一轮没过那次的日志：${escape(failedLog)}\n`))
    assert.match(testpace(repo, ['status'], env).out, /最近一次整组：通过（[^）]+，用时 \d+秒，只重跑了上一轮没过的测试，是当前代码）/)

    const count = runs(repo).length
    const third = testpace(repo, ['full'], env)
    assert.equal(third.code, 0, third.out)
    assert.match(third.out, /^这份代码有整组通过记录（.+），不重跑。/)
    assert.equal(runs(repo).length, count)

    assert.equal(agent(repo, 'git commit -qm 加测试').code, 0, '快进到只重跑过了的这份代码')
  })

  test('只重跑的还没过：整组失败，不再说只重跑；之后同一份代码从头跑全部', () => {
    const { repo, env, calls } = flipRepo('0,1')
    assert.equal(testpace(repo, ['full'], env).code, 1)
    const second = testpace(repo, ['full'], env)
    assert.equal(second.code, 1, second.out)
    assert.match(second.out, /^整组失败：全部测试（只重跑上一轮没过的 2 个测试）没通过/)
    assert.doesNotMatch(second.out, /代码不改再跑一次/)
    assert.match(testpace(repo, ['status'], env).out, /：没有整组通过记录/)

    const third = testpace(repo, ['full'], env)
    assert.equal(third.code, 0, third.out)
    ranFromScratch(repo, true)
    assert.equal(calls('旁观'), 2)
  })

  test('只重跑的那一轮停在全部测试那段：记下的没验证到的只有又没过的测试，不提 --unverified', () => {
    const { repo, env } = flipRepo('0,1')
    assert.equal(testpace(repo, ['full'], env).code, 1)
    const second = testpace(repo, ['full'], env)
    assert.equal(second.code, 1, second.out)
    const record = runs(repo).at(-1)!
    assert.ok(record.rerunOf, '只重跑')
    assert.deepEqual(record.unverified, TARGETS)
    assert.doesNotMatch(second.out, /--unverified/)
  })

  test('只重跑时过了的测试：认作时好时坏、记进名单，点名说两次跑法不一样', () => {
    const { repo, env } = flipRepo('0')
    testpace(repo, ['full'], env)
    const second = testpace(repo, ['full'], env)
    assert.equal(second.code, 0, second.out)
    for (const name of ['甲', '乙']) {
      const line = name === '甲' ? 5 : 6
      assert.match(
        second.out,
        new RegExp(`时好时坏：tests/flip\\.test\\.mjs:${line} 「${name}」 这次过了.+跑法不一样：没过那次在整组里跑，过了那次按 文件:行号 跑`),
      )
    }
    assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试（2 个/)
  })

  describe('不只重跑、从头跑整组', () => {
    test('代码改了', () => {
      const { repo, env } = flipRepo('0')
      assert.equal(testpace(repo, ['full'], env).code, 1)
      writeFileSync(join(repo, 'src', 'extra.mjs'), 'export const x = 1\n')
      const second = testpace(repo, ['full'], env)
      assert.equal(second.code, 0, second.out)
      assert.match(second.out, /^整组通过 · 4 个测试文件/)
      ranFromScratch(repo, true)
    })

    test('前面的段（项目的 full 检查）没过：失败时也不说只重跑', () => {
      const repo = sampleRepo()
      const flag = join(tempDir('testpace-flag-'), 'ok')
      setConfig(repo, { full: `node scripts/full.mjs && test -f '${flag}'` })
      const { env } = flipRepo('', repo)
      const first = testpace(repo, ['full'], env)
      assert.equal(first.code, 1, first.out)
      assert.match(first.out, /^整组失败：整组的检查（full）没通过，后面的没有跑/)
      assert.doesNotMatch(first.out, /代码不改再跑一次/)
      writeFileSync(flag, '')
      assert.equal(testpace(repo, ['full'], env).code, 0)
      ranFromScratch(repo, false)
    })

    test('有测试文件一条结果都没交回：失败时也不说只重跑', () => {
      const { repo, env, calls } = flipRepo('0')
      writeFileSync(join(repo, 'tests', 'empty.test.mjs'), "import 'node:test'\n")
      const first = testpace(repo, ['full'], env)
      assert.equal(first.code, 1, first.out)
      assert.deepEqual(runs(repo).at(-1)!.notRun, ['tests/empty.test.mjs'])
      assert.doesNotMatch(first.out, /代码不改再跑一次/)
      testpace(repo, ['full'], env)
      ranFromScratch(repo, true)
      assert.equal(calls('旁观'), 2)
    })
  })
})
