// testpace run playwright：用项目装的 Playwright 跑测试文件，守 files 的约定。临时项目里的 @playwright/test 链接到这个仓库装的那份。
// 测试不开页面，不用浏览器。选项解析、文件不存在、中断、临时文件这些各框架共用的在 run.test.ts 测，这里只测 Playwright 自己的。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { before, describe, test } from 'node:test'
import { BIN, BIN_DIR, commit, ENV, reported, runs, sh, tempDir, testpace, type Result, withoutLayermap } from './helpers.ts'

const PLAYWRIGHT = dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json'))

describe('testpace run playwright', () => {
  /** 跑命令的目录（仓库根目录）；Playwright 项目在它下面的 e2e。 */
  let dir: string
  let e2e: string
  const run = (...args: string[]): Result => {
    const r = spawnSync(BIN, ['run', 'playwright', '--cwd', 'e2e', ...args], { cwd: dir, env: ENV, encoding: 'utf8' })
    return { code: r.status, out: r.stdout + r.stderr }
  }
  const write = (name: string, text: string): void => {
    mkdirSync(dirname(join(e2e, name)), { recursive: true })
    writeFileSync(join(e2e, name), text)
  }
  const passing = (title: string) => `import { expect, test } from '@playwright/test'\ntest('${title}', () => { expect(1).toBe(1) })\n`

  before(() => {
    dir = tempDir('testpace-playwright-')
    e2e = join(dir, 'e2e')
    mkdirSync(join(e2e, 'node_modules', '@playwright'), { recursive: true })
    symlinkSync(PLAYWRIGHT, join(e2e, 'node_modules', '@playwright', 'test'))
    write('package.json', '{ "type": "module" }\n')
    // 项目自己的报告器：testpace 加计数报告器时不能把它换掉（比如项目靠它查每个测试都有断言）
    write('own-reporter.mjs', "export default class { onEnd() { console.log('项目自己的报告器跑过了') } }\n")
    // 配置排除 ignored 开头的文件：给了它 Playwright 也不跑
    write('playwright.config.mjs', "export default { testDir: './tests', testIgnore: /ignored/, reporter: [['list'], ['./own-reporter.mjs']] }\n")
    write('broken.config.mjs', "throw new Error('配置写错了')\n")
    write('tests/pick.spec.mjs', "import { expect, test } from '@playwright/test'\n\ntest('对', () => {\n  expect(1 + 1).toBe(2)\n})\n\ntest('错', () => {\n  expect(1 + 1).toBe(3)\n})\n")
    write('tests/ok.spec.mjs', passing('也对'))
    write('tests/empty.spec.mjs', "import { test } from '@playwright/test'\n")
    write('tests/ignored.spec.mjs', passing('被排除'))
    write('tests/skipped.spec.mjs', "import { test } from '@playwright/test'\ntest.skip('先不跑', () => {})\n")
    write('tests/t(1)+x/odd.spec.mjs', passing('路径怪'))
    write('tests/nested.spec.mjs', "import { expect, test } from '@playwright/test'\ntest.describe('外层', () => {\n  test('对', () => { expect(1).toBe(1) })\n})\n")
    // serial 模式：前一个没过，后一个就不跑了，Playwright 把它报成跳过
    write('tests/serial.spec.mjs', "import { expect, test } from '@playwright/test'\ntest.describe.configure({ mode: 'serial' })\ntest('先错', () => { expect(1).toBe(2) })\ntest('后面的', () => { expect(1).toBe(1) })\n")
    write('tests/a-fail.spec.mjs', "import { expect, test } from '@playwright/test'\ntest('错', () => { expect(1).toBe(2) })\n")
  })

  test('按行跑只跑那几行；同一个文件也给了整个文件时整个跑', () => {
    const one = run('e2e/tests/pick.spec.mjs:3:7')
    assert.equal(one.code, 0, one.out)
    assert.doesNotMatch(one.out, /不能按行跑/)
    const r = run('e2e/tests/pick.spec.mjs:3', 'e2e/tests/pick.spec.mjs')
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /错/)
  })

  test('给的行上没有测试、文件里没有测试、文件被配置排除时算失败，哪怕别的文件跑了测试、Playwright 照样通过', () => {
    const r = run('e2e/tests/pick.spec.mjs:4', 'e2e/tests/empty.spec.mjs', 'e2e/tests/ignored.spec.mjs', 'e2e/tests/ok.spec.mjs')
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /一个测试都没跑到（[^）]+）：e2e\/tests\/pick\.spec\.mjs:4、e2e\/tests\/empty\.spec\.mjs、e2e\/tests\/ignored\.spec\.mjs\n/)
  })

  test('同一个文件给两行、其中一行上没有测试时失败并点名这一行，哪怕 Playwright 照样通过', () => {
    const r = run('e2e/tests/pick.spec.mjs:3', 'e2e/tests/pick.spec.mjs:4')
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /一个测试都没跑到（[^）]+）：e2e\/tests\/pick\.spec\.mjs:4\n/)
  })

  test('按行给分组的行，跑组里的测试，不算没跑到', () => {
    const r = run('e2e/tests/nested.spec.mjs:2')
    assert.equal(r.code, 0, r.out)
    assert.doesNotMatch(r.out, /没跑到|全被跳过/)
  })

  test('前面的没过、后面的就没跑（serial 模式）时算没跑到，不算跳过', () => {
    const r = run('e2e/tests/serial.spec.mjs:3', 'e2e/tests/serial.spec.mjs:4')
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /一个测试都没跑到（[^）]+）：e2e\/tests\/serial\.spec\.mjs:4\n/)
    assert.doesNotMatch(r.out, /全被跳过/)
  })

  test('框架提前停下时，没跑到的照样点名，并提醒先修没过的', () => {
    const r = run('--playwright-arg=--max-failures=1', '--playwright-arg=--workers=1', 'e2e/tests/a-fail.spec.mjs', 'e2e/tests/ok.spec.mjs')
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /一个测试都没跑到（[^）]+）：e2e\/tests\/ok\.spec\.mjs\n/)
    assert.match(r.out, /这次已有测试没过，框架可能没跑到它们就停下了/)
  })

  test('选中了却没跑到的测试记成没跑到、逐个点名，提醒重跑没过的测试时一起带上；只给了这一行的算一个测试都没跑到', () => {
    const serial = reported(dir, ['run', 'playwright', '--cwd', 'e2e', 'e2e/tests/serial.spec.mjs:3', 'e2e/tests/serial.spec.mjs:4'])
    assert.equal(serial.code, 1, serial.out)
    assert.deepEqual(serial.results, ['failed 先错', 'notrun 后面的'])
    assert.match(serial.out, /这些选中的测试没跑到（[^）]+）：e2e\/tests\/serial\.spec\.mjs:4。重跑没过的测试时把它们一起带上/)
    assert.match(serial.out, /一个测试都没跑到（[^）]+）：e2e\/tests\/serial\.spec\.mjs:4\n/)

    const stopped = reported(dir, ['run', 'playwright', '--cwd', 'e2e', '--playwright-arg=--max-failures=1', '--playwright-arg=--workers=1', 'e2e/tests/a-fail.spec.mjs', 'e2e/tests/ok.spec.mjs'])
    assert.equal(stopped.code, 1, stopped.out)
    assert.deepEqual(stopped.results, ['failed 错', 'notrun 也对'])
    assert.match(stopped.out, /这些选中的测试没跑到（[^）]+）：e2e\/tests\/ok\.spec\.mjs:2。重跑没过的测试时把它们一起带上/)
  })

  test('配置写错（选测试之前就停了）时失败，不逐个核对', () => {
    const r = run('--playwright-arg=--config=broken.config.mjs', 'e2e/tests/ok.spec.mjs')
    assert.notEqual(r.code, 0, r.out)
    assert.match(r.out, /配置写错了/)
    assert.doesNotMatch(r.out, /没跑到/)
  })

  test('项目配置里的报告器照常起作用', () => {
    const r = run('e2e/tests/ok.spec.mjs')
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /项目自己的报告器跑过了/)
  })

  test('路径里有 Playwright 当成正则的字符时照样跑到', () => {
    for (const target of ['e2e/tests/t(1)+x/odd.spec.mjs', 'e2e/tests/t(1)+x/odd.spec.mjs:2']) {
      const r = run(target)
      assert.equal(r.code, 0, r.out)
      assert.match(r.out, /路径怪/)
    }
  })

  test('测试全被跳过不算失败，但要说一句', () => {
    const r = run('e2e/tests/skipped.spec.mjs', 'e2e/tests/ok.spec.mjs')
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /这些给的文件或行上的测试这次全被跳过，什么都没验证：e2e\/tests\/skipped\.spec\.mjs\n/)
  })

  test('交回每个测试的结果和用时：名字带外层分组，多个 project 时带上 project 名，重试之后才过的、超时（整条或其中一步）没过的标出来', () => {
    write('tests/retry.spec.mjs', "import { expect, test } from '@playwright/test'\ntest.describe.configure({ retries: 1 })\ntest('第二次才过', ({}, info) => { expect(info.retry).toBe(1) })\n")
    const r = reported(dir, ['run', 'playwright', '--cwd', 'e2e', 'e2e/tests/retry.spec.mjs', 'e2e/tests/nested.spec.mjs'])
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.results, ['passed 外层 > 对', 'passed 重试后 第二次才过'])
    write('tests/slow.spec.mjs', "import { test } from '@playwright/test'\ntest('等太久', async () => {\n  test.setTimeout(100)\n  await new Promise(resolve => setTimeout(resolve, 1000))\n})\n")
    write('tests/step-slow.spec.mjs', "import { test } from '@playwright/test'\ntest('一步等太久', async () => {\n  await test.step('慢的一步', () => new Promise(resolve => setTimeout(resolve, 1000)), { timeout: 100 })\n})\n")
    const slow = reported(dir, ['run', 'playwright', '--cwd', 'e2e', 'e2e/tests/slow.spec.mjs', 'e2e/tests/step-slow.spec.mjs', 'e2e/tests/a-fail.spec.mjs'])
    assert.equal(slow.code, 1, slow.out)
    assert.deepEqual(slow.results, ['failed 超时 一步等太久', 'failed 超时 等太久', 'failed 错'])
    write('projects.config.mjs', "export default { testDir: './tests', projects: [{ name: '甲' }, { name: '乙' }] }\n")
    const projects = reported(dir, ['run', 'playwright', '--cwd', 'e2e', '--playwright-arg=--config=projects.config.mjs', 'e2e/tests/nested.spec.mjs'])
    assert.equal(projects.code, 0, projects.out)
    assert.deepEqual(projects.results, ['passed [乙] 外层 > 对', 'passed [甲] 外层 > 对'])
  })

  test('断言等满时限、等的时候页面一次都没应答的算超时；页面应答了只是结果不对、元素没找到、时限不到 1 秒、同时还有别的错的不算', () => {
    // 报错原文照 Playwright 写：等的时候页面每应答一次，Call log 里记一行 locator resolved（这里不开页面，直接抛出来）
    const message = ({ received = 'Received string: "旧的"', timeout = 15000, polls = '' }) =>
      `\u001b[2mexpect(\u001b[22mlocator\u001b[2m).\u001b[22mtoHaveText failed\n\nLocator: locator('p')\n${received}\nTimeout: ${timeout}ms\n\nCall log:\n\u001b[2m  - Expect "toHaveText" locator('p') with timeout ${timeout}ms\u001b[22m\n\u001b[2m  - waiting for locator('p')\u001b[22m\n${polls}`
    const cases = {
      没应答: message({}),
      结果不对: message({ polls: '\u001b[2m    34 × locator resolved to <p>旧的</p>\u001b[22m\n\u001b[2m       - unexpected value "旧的"\u001b[22m\n' }),
      没找到: message({ received: 'Error: element(s) not found' }),
      时限短: message({ timeout: 500 }),
    }
    const throwing = Object.entries(cases).map(([title, text]) => `test('${title}', () => { throw new Error(${JSON.stringify(text)}) })\n`).join('')
    const soft = `test('还有别的错', () => { expect.soft(1).toBe(2); throw new Error(${JSON.stringify(cases.没应答)}) })\n`
    write('tests/no-answer.spec.mjs', `import { expect, test } from '@playwright/test'\n${throwing}${soft}`)
    const r = reported(dir, ['run', 'playwright', '--cwd', 'e2e', 'e2e/tests/no-answer.spec.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(r.results, ['failed 时限短', 'failed 没找到', 'failed 结果不对', 'failed 超时 没应答', 'failed 还有别的错'].sort())
  })

  test('--playwright-arg 交给 Playwright', () => {
    const r = run('--playwright-arg=--grep=对', 'e2e/tests/pick.spec.mjs')
    assert.equal(r.code, 0, r.out)
  })

  test('目录里找不到项目装的 @playwright/test 时退出码 2，说清楚', () => {
    const r = spawnSync(BIN, ['run', 'playwright', 'e2e/tests/ok.spec.mjs'], { cwd: dir, env: ENV, encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stdout + r.stderr, /找不到项目装的 @playwright\/test/)
  })
})

describe('由 testpace files、整组起的 Playwright：选中了却没跑到的测试', () => {
  const env = { ...ENV, PATH: `${BIN_DIR}:${ENV.PATH}` }
  /** 一个用 Playwright 跑测试的项目（提交在 main 上）：一个线程跑，一个没过就停；files 命令另加 extra 给的参数。 */
  const project = (extra = ''): string => {
    const repo = tempDir('testpace-playwright-repo-')
    const e2e = join(repo, 'e2e')
    const write = (name: string, text: string): void => {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), text)
    }
    mkdirSync(join(e2e, 'node_modules', '@playwright'), { recursive: true })
    symlinkSync(PLAYWRIGHT, join(e2e, 'node_modules', '@playwright', 'test'))
    write('.gitignore', 'node_modules\ntest-results\n')
    write('e2e/package.json', '{ "type": "module" }\n')
    write('e2e/playwright.config.mjs', "export default { testDir: './tests' }\n")
    write('e2e/tests/a-fail.spec.mjs', "import { expect, test } from '@playwright/test'\ntest('错', () => { expect(1).toBe(2) })\n")
    write('e2e/tests/ok.spec.mjs', "import { expect, test } from '@playwright/test'\ntest('也对', () => { expect(1).toBe(1) })\n")
    write('e2e/tests/serial.spec.mjs', "import { expect, test } from '@playwright/test'\ntest.describe.configure({ mode: 'serial' })\ntest('先错', () => { expect(1).toBe(2) })\ntest('后面的', () => { expect(1).toBe(1) })\n")
    write(
      'testpace.json',
      JSON.stringify({
        fast: 'node -e 0',
        files: `testpace run playwright --cwd e2e --playwright-arg=--workers=1 --playwright-arg=--max-failures=1${extra}`,
        full: 'node -e 0',
        tests: ['e2e/tests/**/*.spec.mjs'],
      }),
    )
    sh(repo, 'git init -q -b main')
    commit(repo, 'init')
    return repo
  }

  test('testpace files：点名没跑到的测试（文件:行号 和名字）；文件里有跑到的测试，这个文件算交回了结果', () => {
    const repo = project()
    const r = testpace(repo, ['files', 'e2e/tests/serial.spec.mjs'], env)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /这些测试没跑到（[^）]+）：e2e\/tests\/serial\.spec\.mjs:4 「后面的」。这次没验证到它们。\n/)
    assert.doesNotMatch(r.out, /一条结果都没交回/)
    const record = runs(repo).at(-1)!
    assert.deepEqual(record.failed, [{ file: 'e2e/tests/serial.spec.mjs', line: 3, name: '先错' }])
    assert.equal(record.notRun, undefined)
  })

  test('testpace files 跑到一半停下（serial 里前面的没过）：输出给出 testpace files --unverified，修好后用它补跑，正好跑了没过的和没跑到的、通过', () => {
    const repo = project()
    const r = testpace(repo, ['files', 'e2e/tests/serial.spec.mjs'], env)
    assert.equal(r.code, 1, r.out)
    const record = runs(repo).at(-1)!
    assert.deepEqual(record.unverified, ['e2e/tests/serial.spec.mjs:3', 'e2e/tests/serial.spec.mjs:4'])
    assert.ok(r.out.includes(`testpace files --unverified ${record.id}`), r.out)

    // 修好：行号不变
    writeFileSync(join(repo, 'e2e/tests/serial.spec.mjs'), "import { expect, test } from '@playwright/test'\ntest.describe.configure({ mode: 'serial' })\ntest('先错', () => { expect(1).toBe(1) })\ntest('后面的', () => { expect(1).toBe(1) })\n")
    const again = testpace(repo, ['files', '--unverified', String(record.id)], env)
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /^2 处测试通过/)
    const rerun = runs(repo).at(-1)!
    assert.deepEqual(rerun.files, ['e2e/tests/serial.spec.mjs:3', 'e2e/tests/serial.spec.mjs:4'])
    assert.deepEqual(rerun.failed, [])
  })

  test('testpace files 记下没验证到的：没跑到的测试记 文件:行号，整个文件没交回结果的只记文件、不再单列它没跑到的测试', () => {
    const repo = project()
    assert.equal(testpace(repo, ['files', 'e2e/tests/a-fail.spec.mjs', 'e2e/tests/ok.spec.mjs'], env).code, 1)
    assert.deepEqual(runs(repo).at(-1)!.unverified, ['e2e/tests/a-fail.spec.mjs:2', 'e2e/tests/ok.spec.mjs'])
  })

  test('一个文件里选中的测试全没跑到：这个文件算没交回结果，testpace files 和整组都点名、记进没跑到的文件', () => {
    const repo = project()
    const r = testpace(repo, ['files', 'e2e/tests/a-fail.spec.mjs', 'e2e/tests/ok.spec.mjs'], env)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /这些一条结果都没交回：e2e\/tests\/ok\.spec\.mjs。/)
    assert.match(r.out, /这些测试没跑到（[^）]+）：e2e\/tests\/ok\.spec\.mjs:2 「也对」/)
    assert.deepEqual(runs(repo).at(-1)!.notRun, ['e2e/tests/ok.spec.mjs'])

    const full = testpace(repo, ['full'], env)
    assert.equal(full.code, 1, full.out)
    assert.match(full.out, /这些测试没跑到（[^）]+）：[^。]*e2e\/tests\/ok\.spec\.mjs:2 「也对」/)
    const record = runs(repo).at(-1)!
    assert.equal(record.kind, 'full')
    assert.deepEqual(record.notRun, ['e2e/tests/ok.spec.mjs', 'e2e/tests/serial.spec.mjs'])
  })

  describe('整组停下时文件里有没跑到的测试（serial 里前面的没过），代码不改再跑整组', () => {
    /** 项目里的 serial 文件换成：各测试数自己第几次跑（从 0 数），failOn 里写的那几次没过。calls 是各测试实际跑了几次。 */
    const flipProject = (failOn: Record<string, number[]>): { repo: string; calls: (name: string) => number } => {
      const repo = project()
      const counts = tempDir('testpace-unreached-')
      const body = (name: string): string => `test('${name}', () => { const n = existsSync('${counts}/${name}') ? Number(readFileSync('${counts}/${name}', 'utf8')) : 0; writeFileSync('${counts}/${name}', String(n + 1)); expect(${JSON.stringify(failOn[name] ?? [])}).not.toContain(n) })`
      const lines = ["import { expect, test } from '@playwright/test'", "import { existsSync, readFileSync, writeFileSync } from 'node:fs'", "test.describe.configure({ mode: 'serial' })", body('前'), body('后')]
      rmSync(join(repo, 'e2e/tests/a-fail.spec.mjs'))
      writeFileSync(join(repo, 'e2e/tests/serial.spec.mjs'), `${lines.join('\n')}\n`)
      return { repo, calls: name => (existsSync(join(counts, name)) ? Number(readFileSync(join(counts, name), 'utf8')) : 0) }
    }
    // 没有 layermap：先跑的测试只有上一轮没过的
    const bare = withoutLayermap(env)
    const FRONT = 'e2e/tests/serial.spec.mjs:4'
    const BACK = 'e2e/tests/serial.spec.mjs:5'

    test('没跑到的和没过的一起跑，都过了才算整组通过；输出说清带上了几个没跑到的', () => {
      const { repo, calls } = flipProject({ 前: [0] })
      const first = testpace(repo, ['full'], bare)
      assert.equal(first.code, 1, first.out)
      assert.equal(calls('后'), 0)
      assert.ok(first.out.includes('代码不改再跑一次 testpace full，只跑：全部测试（只重跑上一轮没过的 1 个测试、没跑到的 1 个）；'), first.out)

      const second = testpace(repo, ['full'], bare)
      assert.equal(second.code, 0, second.out)
      assert.deepEqual([calls('前'), calls('后')], [2, 1])
      assert.deepEqual(runs(repo).at(-1)!.files, [FRONT, BACK])
      assert.match(second.out, /在同一份代码上有 1 个测试没过、1 个没跑到，这次只跑了它们/)
    })

    test('没跑到的这次头一回跑就没过：整组不过；接着再跑只重跑它', () => {
      const { repo, calls } = flipProject({ 前: [0], 后: [0] })
      assert.equal(testpace(repo, ['full'], bare).code, 1)
      const second = testpace(repo, ['full'], bare)
      assert.equal(second.code, 1, second.out)
      assert.deepEqual(runs(repo).at(-1)!.failed, [{ file: 'e2e/tests/serial.spec.mjs', line: 5, name: '后' }])

      const third = testpace(repo, ['full'], bare)
      assert.equal(third.code, 0, third.out)
      assert.deepEqual(runs(repo).at(-1)!.files, [BACK])
      assert.deepEqual([calls('前'), calls('后')], [2, 2])
    })

    test('停在先跑的测试那段的：先跑的那段带上没跑到的，再跑没轮到的其余文件', () => {
      const { repo, calls } = flipProject({ 前: [0, 1] })
      assert.equal(testpace(repo, ['full'], bare).code, 1)
      writeFileSync(join(repo, 'extra.mjs'), 'export const x = 1\n')
      const stopped = testpace(repo, ['full'], bare)
      assert.equal(stopped.code, 1, stopped.out)
      assert.ok(stopped.out.includes('只跑：先跑的测试（只重跑上一轮没过的 1 个测试、没跑到的 1 个）、全部测试（上一轮没跑到的其余 1 个文件）；'), stopped.out)

      const again = testpace(repo, ['full'], bare)
      assert.equal(again.code, 0, again.out)
      assert.deepEqual(runs(repo).at(-1)!.files, [FRONT, BACK, 'e2e/tests/ok.spec.mjs'])
      assert.deepEqual([calls('前'), calls('后')], [3, 1])
    })
  })

  test('同一个测试的几份拷贝（repeat-each）有的跑了、有的没跑到：按跑了的那份算，过了的、跳过的都不点名没跑到', () => {
    const repo = project(' --playwright-arg=--repeat-each=2')
    // 第一份：前两个过、第三个跳过；第二份：第一个没过，框架停下，后两个没跑到
    writeFileSync(
      join(repo, 'e2e/tests/copies.spec.mjs'),
      [
        "import { expect, test } from '@playwright/test'",
        "test('第二份才错', ({}, info) => { expect(info.repeatEachIndex).toBe(0) })",
        "test('一直对', () => { expect(1).toBe(1) })",
        "test('第一份跳过', ({}, info) => { test.skip(info.repeatEachIndex === 0, '先不跑'); expect(1).toBe(1) })",
        '',
      ].join('\n'),
    )
    const raw = reported(repo, ['run', 'playwright', '--cwd', 'e2e', '--playwright-arg=--workers=1', '--playwright-arg=--max-failures=1', '--playwright-arg=--repeat-each=2', 'e2e/tests/copies.spec.mjs'], env)
    assert.deepEqual(raw.results, ['failed 第二份才错', 'notrun 一直对', 'notrun 第一份跳过', 'passed 一直对', 'passed 第二份才错', 'skipped 第一份跳过'])
    // testpace run 自己那行点名也按同名认：两个没跑到的拷贝都有跑了的那份，不点名
    assert.doesNotMatch(raw.out, /这些选中的测试没跑到/)
    const r = testpace(repo, ['files', 'e2e/tests/copies.spec.mjs'], env)
    assert.equal(r.code, 1, r.out)
    assert.doesNotMatch(r.out, /这些测试没跑到（同一组里/)
    assert.doesNotMatch(r.out, /一条结果都没交回/)
    assert.equal(runs(repo).at(-1)!.notRun, undefined)
  })
})
