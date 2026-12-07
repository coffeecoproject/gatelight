// 时好时坏的测试和几轮没过（results.ts）：示例项目的 files 换成 testpace run node-test，跑真实的 testpace 命令。
// 测试时过时不过靠仓库外的计数文件：第几次调用没过由 FAIL_ON 给，计数不在工作区里，代码一直不变。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { handle } from '../src/base/hook.ts'
import { KEEP_LOGS } from '../src/base/store.ts'
import { busyCause, MASS } from '../src/pace/results.ts'
import { commit, ENV, runs, sampleRepo, setConfig, tempDir, testpace, withoutLayermap } from './helpers.ts'

/**
 * 第 FAIL_ON 里列的那几次调用（从 0 数）没过，其余都过。
 * 给了 TOUCH_ON_FAIL 时，没过的那次在仓库里写这个文件；给了 TOUCH_EACH 时每次都写（内容是第几次）：跑的过程中代码变了。
 */
const FLIP = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'

test('时过时不过', () => {
  const n = Number(readFileSync(process.env.FLIP, 'utf8') || '0')
  writeFileSync(process.env.FLIP, String(n + 1))
  const failing = process.env.FAIL_ON.split(',').includes(String(n))
  if (failing && process.env.TOUCH_ON_FAIL) writeFileSync(process.env.TOUCH_ON_FAIL, 'x')
  if (process.env.TOUCH_EACH) writeFileSync(process.env.TOUCH_EACH, String(n))
  assert.ok(!failing, \`第 \${n} 次没过\`)
})
`

/** 接上 testpace run node-test 的示例项目，加一个时过时不过的测试；返回仓库和跑 testpace 用的环境。 */
function flipRepo(failOn: string): { repo: string; env: NodeJS.ProcessEnv } {
  const repo = sampleRepo()
  setConfig(repo, { files: 'testpace run node-test' })
  commit(repo, '配置')
  writeFileSync(join(repo, 'tests', 'flip.test.mjs'), FLIP)
  const counter = join(tempDir('testpace-flip-'), 'count')
  writeFileSync(counter, '0')
  return { repo, env: { ...ENV, FLIP: counter, FAIL_ON: failOn } }
}

const FLIP_TEST = /tests\/flip\.test\.mjs:5 「时过时不过」/

/** 先没过、再过，把 flip 测试记进名单。 */
function listFlip(repo: string, env: NodeJS.ProcessEnv): void {
  testpace(repo, ['files', 'tests/flip.test.mjs'], env)
  testpace(repo, ['files', 'tests/flip.test.mjs'], env)
  assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试（1 个/)
}

const listed = (repo: string, env: NodeJS.ProcessEnv): string => testpace(repo, ['status'], env).out

describe('时好时坏的测试', () => {
  test('同一份代码先没过、再跑过了：点名、记进名单，status 和新会话开始时列出；两次跑法一样时不提跑法；再过一次不再点名', () => {
    const { repo, env } = flipRepo('0')
    const first = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(first.code, 1, first.out)
    assert.deepEqual(runs(repo)[0]!.failed, [{ file: 'tests/flip.test.mjs', line: 5, name: '时过时不过' }])
    assert.doesNotMatch(first.out, /时好时坏/)

    const second = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(second.code, 0, second.out)
    assert.match(second.out, new RegExp(`时好时坏：${FLIP_TEST.source} 这次过了，同一份代码 .+ 却没过（那次的日志：.+\\.log）`))
    assert.match(second.out, /不要靠重跑过关/)
    assert.match(second.out, /testpace files --repeat 3/)
    assert.doesNotMatch(second.out, /跑法不一样：/)

    const status = testpace(repo, ['status'], env)
    assert.match(status.out, new RegExp(`时好时坏的测试（1 个[^\\n]*\\n  ${FLIP_TEST.source}：.+同一份代码先后一次没过、一次过了\\n    没过那次的日志：.+\\n    过了那次的日志：.+\\n    证明修好：testpace files --repeat 3 tests/flip\\.test\\.mjs\\n`))
    const start = handle({ hook_event_name: 'SessionStart', session_id: 'flaky-start', cwd: repo }, Date.now(), 'claude') as { hookSpecificOutput: { additionalContext: string } }
    assert.match(start.hookSpecificOutput.additionalContext, new RegExp(`时好时坏的测试（.+）：${FLIP_TEST.source}。它们没过时不要靠重跑过关`))

    const third = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(third.code, 0, third.out)
    assert.doesNotMatch(third.out, /时好时坏/, '名单上已有的不再点名')
    assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试（1 个/, '再过一次也不从名单上去掉')
  })

  test('整组里没过、单独重跑过了也算，点名说出跑法不一样、证明目标给整个文件；代码改了再过不算', () => {
    const { repo, env } = flipRepo('0')
    const full = testpace(repo, ['full'], env)
    assert.equal(full.code, 1, full.out)
    const rerun = testpace(repo, ['files', 'tests/flip.test.mjs:5'], env)
    assert.equal(rerun.code, 0, rerun.out)
    assert.match(rerun.out, new RegExp(`时好时坏：${FLIP_TEST.source} 这次过了.+跑法不一样：没过那次在整组里跑，过了那次按 文件:行号 跑。`))
    assert.doesNotMatch(rerun.out, /多半是/)
    assert.match(listed(repo, env), /证明修好：testpace files --repeat 3 tests\/flip\.test\.mjs\n/)

    const other = flipRepo('0')
    assert.equal(testpace(other.repo, ['files', 'tests/flip.test.mjs'], other.env).code, 1)
    writeFileSync(join(other.repo, 'src', 'extra.mjs'), 'export const x = 1\n')
    const changed = testpace(other.repo, ['files', 'tests/flip.test.mjs'], other.env)
    assert.equal(changed.code, 0, changed.out)
    assert.doesNotMatch(changed.out, /时好时坏/)
    assert.match(testpace(other.repo, ['status'], other.env).out, /时好时坏的测试：没有/)
  })

  test('没过的那次跑的过程中代码改了，之后代码回到原样再过，不算', () => {
    const { repo, env } = flipRepo('0')
    const touched = join(repo, 'src', 'touched.mjs')
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs'], { ...env, TOUCH_ON_FAIL: touched }).code, 1)
    rmSync(touched)
    const again = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(again.code, 0, again.out)
    assert.doesNotMatch(again.out, /时好时坏/)
    assert.match(listed(repo, env), /时好时坏的测试：没有/)
  })

  test('同一次运行里同名的测试有过有没过：分不清是哪个，不记没过、不算时好时坏', () => {
    const { repo, env } = flipRepo('')
    writeFileSync(
      join(repo, 'tests', 'twins.test.mjs'),
      "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('同名', () => {})\ntest('同名', () => assert.equal(1, 2))\n",
    )
    assert.equal(testpace(repo, ['files', 'tests/twins.test.mjs'], env).code, 1)
    assert.deepEqual(runs(repo).at(-1)!.failed, [])
    const again = testpace(repo, ['files', 'tests/twins.test.mjs'], env)
    assert.equal(again.code, 1)
    assert.doesNotMatch(again.out, /时好时坏/)
    assert.match(listed(repo, env), /时好时坏的测试：没有/)
  })

  test('连跑：前面过了、后面没过也算；代码没改连跑 3 次都过才从名单上去掉，不到 3 次不去掉', () => {
    const { repo, env } = flipRepo('2')
    const caught = testpace(repo, ['files', '--repeat', '5', 'tests/flip.test.mjs'], env)
    assert.equal(caught.code, 1, caught.out)
    assert.match(caught.out, /连跑第 3 次（共 5 次）失败/)
    assert.match(caught.out, new RegExp(`时好时坏：${FLIP_TEST.source} 这次没过，代码没改，连跑时前面却过了`))
    assert.equal(runs(repo).length, 3, '没过就停')

    const short = testpace(repo, ['files', '--repeat', '2', 'tests/flip.test.mjs'], env)
    assert.equal(short.code, 0, short.out)
    assert.match(short.out, /^1 个测试文件连跑 2 次都通过/)
    assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试（1 个/)

    const proven = testpace(repo, ['files', '--repeat', '3', 'tests/flip.test.mjs'], env)
    assert.equal(proven.code, 0, proven.out)
    assert.match(proven.out, new RegExp(`${FLIP_TEST.source} 连跑 3 次都过了，从时好时坏名单上去掉`))
    assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试：没有/)
    assert.deepEqual(runs(repo).slice(-2).map(run => run.repeat), [{ index: 2, of: 3 }, { index: 3, of: 3 }])
  })

  test('先没过、再过了，两次跑法不一样：点名说出两次各怎么跑的；status 那一行接上跑法不一样，证明命令照没过那次给 文件:行号', () => {
    const { repo, env } = flipRepo('0')
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs:5'], env).code, 1)
    const passed = testpace(repo, ['files', 'tests/flip.test.mjs', 'tests/price.test.mjs'], env)
    assert.equal(passed.code, 0, passed.out)
    const how = '跑法不一样：没过那次按 文件:行号 跑，过了那次整个文件和别的测试文件一起跑。'
    assert.match(passed.out, new RegExp(`时好时坏：${FLIP_TEST.source} 这次过了.+${how}`))
    assert.match(
      listed(repo, env),
      new RegExp(`  ${FLIP_TEST.source}：.+同一份代码先后一次没过、一次过了；${how}\\n    没过那次的日志：.+\\n    过了那次的日志：.+\\n    证明修好：testpace files --repeat 3 tests/flip\\.test\\.mjs:5\\n`),
    )
  })

  test('按 文件:行号 跑才没过的：整个文件连跑 3 次都过不去名单，说明原因和证明命令；按 文件:行号 连跑 3 次才去掉', () => {
    const { repo, env } = flipRepo('0')
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs:5'], env).code, 1)
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs'], env).code, 0)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)

    const whole = testpace(repo, ['files', '--repeat', '3', 'tests/flip.test.mjs'], env)
    assert.equal(whole.code, 0, whole.out)
    assert.match(
      whole.out,
      new RegExp(`${FLIP_TEST.source} 连跑 3 次都过了，但没过那次是按 文件:行号 跑、这次整个文件跑，不算证明修好，名单没动：修好后用 testpace files --repeat 3 tests/flip\\.test\\.mjs:5 连跑证明。`),
    )
    assert.doesNotMatch(whole.out, /从时好时坏名单上去掉/)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)

    const lines = testpace(repo, ['files', '--repeat', '3', 'tests/flip.test.mjs:5'], env)
    assert.equal(lines.code, 0, lines.out)
    assert.match(lines.out, new RegExp(`${FLIP_TEST.source} 连跑 3 次都过了，从时好时坏名单上去掉`))
    assert.match(listed(repo, env), /时好时坏的测试：没有/)
  })

  test('整个文件跑才没过的：按 文件:行号 连跑 3 次都过不去名单，证明目标给整个文件', () => {
    const { repo, env } = flipRepo('0')
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs'], env).code, 1)
    assert.equal(testpace(repo, ['files', 'tests/flip.test.mjs:5'], env).code, 0)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)

    const lines = testpace(repo, ['files', '--repeat', '3', 'tests/flip.test.mjs:5'], env)
    assert.equal(lines.code, 0, lines.out)
    assert.match(
      lines.out,
      new RegExp(`${FLIP_TEST.source} 连跑 3 次都过了，但没过那次是整个文件跑、这次按 文件:行号 跑，不算证明修好，名单没动：修好后用 testpace files --repeat 3 tests/flip\\.test\\.mjs 连跑证明。`),
    )
    assert.doesNotMatch(lines.out, /从时好时坏名单上去掉/)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)
  })

  test('连跑的过程中工作区变了（测试写了没被忽略的文件）：不算证明修好了，说一句', () => {
    const { repo, env } = flipRepo('0')
    listFlip(repo, env)
    const r = testpace(repo, ['files', 'tests/flip.test.mjs', '--repeat', '3'], { ...env, TOUCH_EACH: join(repo, 'src', 'out.txt') })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /连跑 3 次都通过/)
    assert.match(r.out, /连跑的过程中代码或工作区变了.+不算证明时好时坏的测试修好了/)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)
  })

  test('--repeat 要跟正整数', () => {
    const { repo, env } = flipRepo('')
    for (const bad of [['--repeat', '0'], ['--repeat', 'x'], ['--repeat']]) {
      const r = testpace(repo, ['files', ...bad, 'tests/flip.test.mjs'], env)
      assert.equal(r.code, 2, r.out)
    }
    const after = testpace(repo, ['files', 'tests/flip.test.mjs', '--repeat', '2'], env)
    assert.match(after.out, /^1 个测试文件连跑 2 次都通过/, '写在路径后面也行')
  })

  test('名单上的测试删掉或改了名：整个文件跑过、全部通过后从名单上去掉；有没过的、只跑了几行的不算', () => {
    const { repo, env } = flipRepo('0')
    listFlip(repo, env)
    const renamed = readFileSync(join(repo, 'tests', 'flip.test.mjs'), 'utf8').replace('时过时不过', '换了名字')
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), `${renamed}test('没过', () => assert.equal(1, 2))\n`)
    const failing = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(failing.code, 1, failing.out)
    assert.doesNotMatch(failing.out, /不在了/, '框架可能没跑完')
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), renamed)
    const line = testpace(repo, ['files', 'tests/flip.test.mjs:5'], env)
    assert.equal(line.code, 0, line.out)
    assert.doesNotMatch(line.out, /不在了/, '只跑了一行，没跑到的测试不报')
    const r = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, new RegExp(`${FLIP_TEST.source} 不在了（删掉或改了名），从时好时坏名单上去掉`))
    assert.match(testpace(repo, ['status'], env).out, /时好时坏的测试：没有/)
  })

  test('名单上的测试所在的组整个被跳过：还在，不去掉', () => {
    const { repo, env } = flipRepo('0')
    const grouped = FLIP.replace("import { test } from 'node:test'", "import { describe, test } from 'node:test'").replace("test('时过时不过', () => {", "describe('组', () => test('时过时不过', () => {").replace(/\}\)\n$/, '}))\n')
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), grouped)
    listFlip(repo, env)
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), grouped.replace("describe('组'", "describe.skip('组'"))
    const r = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(r.code, 0, r.out)
    assert.doesNotMatch(r.out, /不在了/)
    assert.match(listed(repo, env), /组 > 时过时不过/)
  })

  test('别的工作区的代码里没有名单上的测试：不去掉；认出它的工作区删掉以后才按"不在了"去掉', () => {
    const { repo, env } = flipRepo('0')
    // 在另一个工作区认出来（配置和测试提交了，那边才有）
    commit(repo, 'flip')
    const other = join(tempDir('testpace-flip-wt-'), 'b')
    execFileSync('git', ['worktree', 'add', '-q', other], { cwd: repo, env })
    listFlip(other, env)
    // 这个工作区里没有这个测试
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), FLIP.replace('时过时不过', '别的测试'))
    const here = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(here.code, 0, here.out)
    assert.doesNotMatch(here.out, /不在了/)
    assert.match(listed(repo, env), /时好时坏的测试（1 个/)

    execFileSync('git', ['worktree', 'remove', '--force', other], { cwd: repo, env })
    const gone = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.match(gone.out, /不在了（删掉或改了名）/)
    assert.match(listed(repo, env), /时好时坏的测试：没有/)
  })

  test('这个会话认出的时好时坏测试：测试结果里点过名了，收尾时不拦', () => {
    const { repo, env } = flipRepo('0')
    const session = { ...env, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'flaky-finder' }
    testpace(repo, ['files', 'tests/flip.test.mjs'], session)
    testpace(repo, ['files', 'tests/flip.test.mjs'], session)
    const stop = (id: string) => handle({ hook_event_name: 'Stop', session_id: id, cwd: repo }, Date.now(), 'claude') as { decision?: string; reason?: string } | undefined
    assert.match(listed(repo, session), /时好时坏的测试（1 个/)
    assert.equal(stop('flaky-finder')?.decision, undefined)
    assert.equal(stop('someone-else')?.decision, undefined)
  })
})

describe('时好时坏名单上的日志', () => {
  test('从名单上去掉之前，没过、过了那两次的日志一直留着：日志目录只留最近 KEEP_LOGS 份，那两份被清掉了名单上的也还在', () => {
    const { repo, env } = flipRepo('0')
    listFlip(repo, env)
    const [failed, passed] = runs(repo).map(run => run.log as string)
    // 日志目录塞满比那两份新的日志：下一次跑 testpace 时，那两份最早，被清掉
    const logs = join(repo, '.git', 'testpace', 'logs')
    for (let i = 0; i < KEEP_LOGS; i += 1) writeFileSync(join(logs, `99990101T${String(i).padStart(6, '0')}Z-0-fill.log`), '')
    testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.equal(existsSync(failed!) || existsSync(passed!), false, '日志目录里的那两份清掉了')
    const status = listed(repo, env)
    assert.match(readFileSync(/没过那次的日志：(.+)\n/.exec(status)![1]!, 'utf8'), /第 0 次没过/)
    assert.match(readFileSync(/过了那次的日志：(.+)\n/.exec(status)![1]!, 'utf8'), /✔ 时过时不过/)
  })

  /** 名单目录里留着的日志。 */
  const keptLogs = (repo: string): string[] => readdirSync(join(repo, '.git', 'testpace', 'flaky')).filter(name => name.endsWith('.log'))

  test('连跑 3 次证明修好、从名单上去掉时，留下的两份日志一起删掉', () => {
    const { repo, env } = flipRepo('0')
    listFlip(repo, env)
    assert.equal(keptLogs(repo).length, 2, '记进名单时留了没过、过了两份')
    const proven = testpace(repo, ['files', '--repeat', '3', 'tests/flip.test.mjs'], env)
    assert.match(proven.out, new RegExp(`${FLIP_TEST.source} 连跑 3 次都过了，从时好时坏名单上去掉`))
    assert.deepEqual(keptLogs(repo), [])
  })

  test('名单上的测试不在了、从名单上去掉时，留下的两份日志一起删掉', () => {
    const { repo, env } = flipRepo('0')
    listFlip(repo, env)
    assert.equal(keptLogs(repo).length, 2, '记进名单时留了没过、过了两份')
    writeFileSync(join(repo, 'tests', 'flip.test.mjs'), FLIP.replace('时过时不过', '换了名字'))
    const gone = testpace(repo, ['files', 'tests/flip.test.mjs'], env)
    assert.match(gone.out, new RegExp(`${FLIP_TEST.source} 不在了（删掉或改了名），从时好时坏名单上去掉`))
    assert.deepEqual(keptLogs(repo), [])
  })

  test('框架重试后才过的：只有一次运行，status 显示「日志：」留下的那一份，日志目录里的被清掉后也读得到', () => {
    const repo = sampleRepo()
    // 自己交结果的跑法（不经 testpace run）：每个文件交一条重试后才过的结果，日志里写一句好认的话
    writeFileSync(
      join(repo, 'scripts', 'retried.mjs'),
      `import { appendFileSync, realpathSync } from 'node:fs'
for (const file of process.argv.slice(2)) {
  console.log('重试才过：第一次没过，重试后过了')
  appendFileSync(process.env.TESTPACE_RESULTS, JSON.stringify({ file: realpathSync(file), line: 3, name: '重试才过', status: 'passed', retried: true }) + '\\n')
}
`,
    )
    writeFileSync(join(repo, 'tests', 'retry.test.mjs'), "import { test } from 'node:test'\n\ntest('重试才过', () => {})\n")
    setConfig(repo, { files: 'node scripts/retried.mjs' })
    commit(repo, '自己交结果的跑法')
    const first = testpace(repo, ['files', 'tests/retry.test.mjs'])
    assert.equal(first.code, 0, first.out)
    assert.match(first.out, /时好时坏：tests\/retry\.test\.mjs:3 「重试才过」 框架重试之后才过/)
    const original = runs(repo).at(-1)!.log as string
    assert.equal(keptLogs(repo).length > 0, true, '记进名单时留了一份')

    const logs = join(repo, '.git', 'testpace', 'logs')
    for (let i = 0; i < KEEP_LOGS; i += 1) writeFileSync(join(logs, `99990101T${String(i).padStart(6, '0')}Z-0-fill.log`), '')
    testpace(repo, ['files', 'tests/retry.test.mjs'])
    assert.equal(existsSync(original), false, '日志目录里的那份清掉了')

    const status = testpace(repo, ['status']).out
    assert.match(status, /  tests\/retry\.test\.mjs:3 「重试才过」：.+框架重试之后才过\n    日志：.+\n    证明修好：/)
    assert.doesNotMatch(status, /没过那次的日志|过了那次的日志/)
    const kept = /    日志：(.+)\n/.exec(status)![1]!
    assert.notEqual(kept, original)
    assert.match(readFileSync(kept, 'utf8'), /重试才过：第一次没过，重试后过了/)
  })
})

describe('机器忙时超时', () => {
  /**
   * 十个测试各等 BUSY_DELAY 毫秒，用来比这次比平时慢几倍（靠等待而不是算，跑测试的机器忙不忙都比得准）；
   * 「赶时间」的时限是 BUSY_TIMEOUT 毫秒；给了 BUSY_FAIL 时「看运气」断言没过。
   */
  const BUSY = `import { test } from 'node:test'
const delay = Number(process.env.BUSY_DELAY ?? '20')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
for (let i = 1; i <= 10; i += 1) test(\`慢慢来 \${i}\`, () => wait(delay))
test('赶时间', { timeout: Number(process.env.BUSY_TIMEOUT ?? '5000') }, () => wait(delay))
test('看运气', () => { if (process.env.BUSY_FAIL) throw new Error('没过') })
`

  function busyRepo(): { repo: string; env: NodeJS.ProcessEnv } {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test' })
    commit(repo, '配置')
    writeFileSync(join(repo, 'tests', 'busy.test.mjs'), BUSY)
    const env = { ...ENV, BUSY_DELAY: '20' }
    const usual = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(usual.code, 0, usual.out)
    assert.equal(runs(repo).at(-1)!.slowdown, undefined, '还没有平时的用时，比不了')
    return { repo, env }
  }

  test('比平时慢得多的那次超时没过：当场说多半是机器忙；之后过了不算时好时坏。同一次里不是超时的照样算', () => {
    const { repo, env } = busyRepo()
    const slow = testpace(repo, ['files', 'tests/busy.test.mjs'], { ...env, BUSY_DELAY: '80', BUSY_TIMEOUT: '50', BUSY_FAIL: '1' })
    assert.equal(slow.code, 1, slow.out)
    const record = runs(repo).at(-1)!
    assert.ok((record.slowdown as number) >= 1.5, `slowdown ${record.slowdown}`)
    assert.deepEqual(record.failed, [
      { file: 'tests/busy.test.mjs', line: 5, name: '赶时间', timedOut: true },
      { file: 'tests/busy.test.mjs', line: 6, name: '看运气' },
    ])
    assert.match(slow.out, /这次比平时慢 [\d.]+ 倍，这些没过是超时：tests\/busy\.test\.mjs:5 「赶时间」。多半是机器忙（同时在跑别的测试），不算时好时坏：等机器空了再跑/)
    assert.doesNotMatch(slow.out, /看运气」。多半是机器忙/)

    const quiet = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(quiet.code, 0, quiet.out)
    assert.match(quiet.out, /这些这次过了，同一份代码上次没过是机器忙时超时、或那次大面积没过，不算时好时坏：tests\/busy\.test\.mjs:5 「赶时间」。/)
    assert.match(quiet.out, /时好时坏：tests\/busy\.test\.mjs:6 「看运气」 这次过了/)
    assert.doesNotMatch(quiet.out, /^时好时坏：tests\/busy\.test\.mjs:5/m)
    const status = testpace(repo, ['status'], env).out
    assert.match(status, /时好时坏的测试（1 个/)
    assert.doesNotMatch(status, /赶时间/)
  })

  test('超时没过、但这次不比平时慢：照样算时好时坏', () => {
    const { repo, env } = busyRepo()
    const timeout = testpace(repo, ['files', 'tests/busy.test.mjs'], { ...env, BUSY_TIMEOUT: '5' })
    assert.equal(timeout.code, 1, timeout.out)
    const record = runs(repo).at(-1)!
    assert.ok((record.slowdown as number) < 1.5, `slowdown ${record.slowdown}`)
    assert.doesNotMatch(timeout.out, /机器忙/)
    const again = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /时好时坏：tests\/busy\.test\.mjs:5 「赶时间」 这次过了/)
  })

  test('超时没过的那次不比平时慢，可机器负载到了 CPU 核数以上（平时也是在机器忙的时候量的）：也算机器忙，之后过了不算时好时坏', () => {
    const { repo, env } = busyRepo()
    const timeout = testpace(repo, ['files', 'tests/busy.test.mjs'], { ...env, BUSY_TIMEOUT: '5', FAKE_LOADAVG: String(2 * availableParallelism()) })
    assert.equal(timeout.code, 1, timeout.out)
    const record = runs(repo).at(-1)!
    assert.ok((record.slowdown as number) < 1.5, `slowdown ${record.slowdown}`)
    assert.equal(record.load, 2)
    assert.match(timeout.out, /这次跑的时候机器负载是 CPU 核数的 2 倍，这些没过是超时：tests\/busy\.test\.mjs:5 「赶时间」。多半是机器忙/)
    const again = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(again.code, 0, again.out)
    assert.doesNotMatch(again.out, /^时好时坏：/m)
    assert.doesNotMatch(listed(repo, env), /赶时间/)
  })

  test('机器负载刚好是 CPU 核数（每核 1）就算机器忙；每核 0.99 不算，超时没过照样记进时好时坏', () => {
    const { repo, env } = busyRepo()
    const perCore = (load: number): string => String(load * availableParallelism())

    const atLine = testpace(repo, ['files', 'tests/busy.test.mjs'], { ...env, BUSY_TIMEOUT: '5', FAKE_LOADAVG: perCore(1) })
    assert.equal(atLine.code, 1, atLine.out)
    assert.equal(runs(repo).at(-1)!.load, 1)
    assert.match(atLine.out, /这次跑的时候机器负载是 CPU 核数的 1 倍，这些没过是超时：tests\/busy\.test\.mjs:5 「赶时间」。多半是机器忙/)
    const recovered = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(recovered.code, 0, recovered.out)
    assert.doesNotMatch(recovered.out, /^时好时坏：/m)

    const below = testpace(repo, ['files', 'tests/busy.test.mjs'], { ...env, BUSY_TIMEOUT: '5', FAKE_LOADAVG: perCore(0.99) })
    assert.equal(below.code, 1, below.out)
    const record = runs(repo).at(-1)!
    assert.equal(record.load, 0.99)
    assert.ok((record.slowdown as number) < 1.5, `slowdown ${record.slowdown}`)
    assert.doesNotMatch(below.out, /机器忙/)
    const again = testpace(repo, ['files', 'tests/busy.test.mjs'], env)
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /时好时坏：tests\/busy\.test\.mjs:5 「赶时间」 这次过了/)
    assert.match(listed(repo, env), /赶时间/)
  })

  test('比平时慢 1.5 倍以上、机器负载也到了核数：说的是比平时慢几倍', () => {
    assert.equal(busyCause({ slowdown: 1.5, load: 2 }), '这次比平时慢 1.5 倍')
    assert.equal(busyCause({ slowdown: 1.49, load: 2 }), '这次跑的时候机器负载是 CPU 核数的 2 倍')
  })
})

describe('运行记录上的机器负载', () => {
  test('files 和整组的运行记录上都记下跑的时候每核的负载', () => {
    const repo = sampleRepo()
    const env = withoutLayermap({ ...ENV, FAKE_LOADAVG: String(0.5 * availableParallelism()) })
    assert.equal(testpace(repo, ['files', 'tests/price.test.mjs'], env).code, 0)
    assert.equal(testpace(repo, ['full'], env).code, 0)
    assert.deepEqual(
      runs(repo).map(run => [run.kind, run.load]),
      [
        ['files', 0.5],
        ['full', 0.5],
      ],
    )
  })
})

describe('几轮没过', () => {
  const FAILING = (round: number) => `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n// 第 ${round} 轮的改法\ntest('总是不对', () => assert.equal(1 + 1, 3))\n`
  const PASSING = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n// 修好了\ntest('总是不对', () => assert.equal(1 + 1, 2))\n"

  test('改了代码再跑还没过算一轮，到第三轮提醒 agent 先找原因再改，不让它去找用户拿主意；代码没改重跑不算一轮；过了清零', () => {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test' })
    commit(repo, '配置')
    const file = join(repo, 'tests', 'stuck.test.mjs')
    const round = (text: string) => {
      writeFileSync(file, text)
      return testpace(repo, ['files', 'tests/stuck.test.mjs'])
    }
    assert.doesNotMatch(round(FAILING(1)).out, /先别接着试/)
    assert.doesNotMatch(testpace(repo, ['files', 'tests/stuck.test.mjs']).out, /先别接着试/, '代码没改的重跑不算一轮')
    assert.doesNotMatch(round(FAILING(2)).out, /先别接着试/)
    const third = round(FAILING(3))
    assert.equal(third.code, 1)
    assert.match(third.out, /tests\/stuck\.test\.mjs:4 「总是不对」 已经连着 3 轮改了代码还没过（最近 3 轮的日志：.+\.log、.+\.log、.+\.log）/)
    assert.match(third.out, /先别接着试：回头读失败输出和它测的代码，找到原因再改；不要改测试凑通过。查出来是业务规则本身说不清或要变的，才问用户。/)
    assert.doesNotMatch(third.out, /等用户决定|告诉用户/)

    assert.equal(round(PASSING).code, 0)
    assert.doesNotMatch(round(FAILING(4)).out, /先别接着试/, '过了之后重新数')
  })
})

describe('大面积没过', () => {
  test('一次没过 MASS 个以上：当场说先找共同的原因，之后过了不算时好时坏；少一个就照样算', () => {
    const repo = sampleRepo()
    setConfig(repo, { files: 'testpace run node-test' })
    commit(repo, '配置')
    // 前 BROKEN 个测试没过，像环境出了问题时一起连不上
    writeFileSync(
      join(repo, 'tests', 'mass.test.mjs'),
      `import { test } from 'node:test'\nconst broken = Number(process.env.BROKEN ?? '0')\nfor (let i = 1; i <= ${MASS}; i += 1) test(\`连环境 \${i}\`, () => { if (i <= broken) throw new Error('连不上') })\n`,
    )
    const down = testpace(repo, ['files', 'tests/mass.test.mjs'], { ...ENV, BROKEN: String(MASS) })
    assert.equal(down.code, 1, down.out)
    assert.match(down.out, new RegExp(`这次有 ${MASS} 个测试没过，多半不是它们各自的毛病，是共同的原因`))
    const up = testpace(repo, ['files', 'tests/mass.test.mjs'], ENV)
    assert.equal(up.code, 0, up.out)
    assert.match(up.out, /这些这次过了，同一份代码上次没过是机器忙时超时、或那次大面积没过，不算时好时坏：tests\/mass\.test\.mjs:3 「连环境 1」/)
    assert.doesNotMatch(up.out, /^时好时坏：/m)

    const few = testpace(repo, ['files', 'tests/mass.test.mjs'], { ...ENV, BROKEN: String(MASS - 1) })
    assert.equal(few.code, 1, few.out)
    assert.doesNotMatch(few.out, /共同的原因/)
    const again = testpace(repo, ['files', 'tests/mass.test.mjs'], ENV)
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /^时好时坏：tests\/mass\.test\.mjs:3 「连环境 1」 这次过了/m)
  })
})
