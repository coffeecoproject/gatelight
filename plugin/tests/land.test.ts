// testpace land（批量合并）：拒绝的情况、登记了等着时、一个分支自己合。共用的搭法见 land-helpers.ts。

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Store } from '../src/base/store.ts'
import { agent, BIN_DIR, commit, gatedRepo, runs, sampleRepo, sh, tempDir, testpace } from './helpers.ts'
import { ENV, escape, FAILING, landedTip, until, workspaces } from './land-helpers.ts'
describe('testpace land：不登记的情况', () => {
  /** 示例项目副本，切到一个提交了改动的分支 feat 上。 */
  function onBranch(): { repo: string; store: Store } {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    writeFileSync(join(repo, 'src', 'feat.mjs'), 'export const feat = 1\n')
    commit(repo, 'feat')
    return { repo, store: new Store(join(repo, '.git')) }
  }

  /** 跑 testpace land，它该拒绝：用法问题的退出码，没有登记，默认分支没动。返回它说的原因。 */
  function refused(repo: string, store: Store): string {
    const main = sh(repo, 'git rev-parse --verify -q main || true').trim()
    const r = testpace(repo, ['land'], ENV)
    assert.equal(r.code, 2, r.out)
    assert.doesNotMatch(r.out, /登记了/)
    assert.deepEqual(store.running(), [])
    assert.equal(store.landing(), undefined)
    assert.equal(sh(repo, 'git rev-parse --verify -q main || true').trim(), main)
    return r.out
  }

  test('认不出默认分支、本地没有默认分支：拒绝', () => {
    const { repo, store } = onBranch()
    sh(repo, 'git branch -m main trunk')
    assert.match(refused(repo, store), /^认不出默认分支：没有 origin\/HEAD，本地和 origin 上也没有 main、master/)
    // origin 上有 main、本地没有：批量合并要快进本地的 main
    sh(repo, 'git update-ref refs/remotes/origin/main trunk')
    assert.match(refused(repo, store), /^本地没有 main 分支/)
  })

  test('不在分支上、在默认分支上、在合并分支（merge/ 开头）上：拒绝', () => {
    const { repo, store } = onBranch()
    sh(repo, 'git checkout -q --detach')
    assert.match(refused(repo, store), /^这个工作区不在分支上，没有要合的/)
    sh(repo, 'git checkout -q main')
    assert.match(refused(repo, store), /^这个工作区在 main 上，没有要合的/)
    sh(repo, 'git checkout -qb merge/20261207-0000-x feat')
    assert.match(refused(repo, store), /^这个工作区在 merge\/20261207-0000-x 上，没有要合的/)
  })

  test('工作区有没提交的改动（没跟踪的文件也算）：拒绝', () => {
    const { repo, store } = onBranch()
    writeFileSync(join(repo, 'src', 'feat.mjs'), 'export const feat = 2\n')
    assert.match(refused(repo, store), /^工作区有没提交的改动/)
    sh(repo, 'git checkout -q -- src/feat.mjs')
    writeFileSync(join(repo, 'src', 'new.mjs'), 'export const x = 1\n')
    assert.match(refused(repo, store), /^工作区有没提交的改动（没跟踪的文件也算）/)
  })

  test('分支的提交已经都在默认分支上：说不用合，退出 0，不登记', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    const store = new Store(join(repo, '.git'))
    const r = testpace(repo, ['land'], ENV)
    assert.equal(r.code, 0, r.out)
    assert.equal(r.out, '分支 feat 的提交都已经在 main 上了，不用合。\n')
    assert.deepEqual(store.running(), [])
  })

  test('这个工作区已有 testpace 命令占着：不登记，退出码 3', () => {
    const { repo, store } = onBranch()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    // 这个工作区正在跑整组（测试进程自己当作它）
    assert.equal(store.claim({ id: 'busy', kind: 'full', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), log: '/dev/null' }), undefined)
    try {
      const r = testpace(repo, ['land'], ENV)
      assert.equal(r.code, 3, r.out)
      assert.match(r.out, /^这个工作区正在跑整组/)
      assert.deepEqual(
        store.running().map(marker => marker.id),
        ['busy'],
      )
      assert.equal(store.landing(), undefined)
    } finally {
      store.release(root, 'busy')
    }
  })
})

describe('testpace land：登记了、等着', () => {
  test('等着时 status 说在等批量合并、谁在合、哪些分支登记着（按登记先后）；这个工作区里 files、focused、full 都不跑，说在等批量合并的结果', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      w.hold()
      await w.queue('a', 'b')
      const status = testpace(w.dirs.a, ['status'], ENV).out
      const commitA = sh(w.dirs.a, 'git rev-parse HEAD').trim().slice(0, 10)
      assert.match(status, new RegExp(`^在等批量合并：分支 a（${commitA}），登记于 .+（已等 \\d+秒）$`, 'm'))
      assert.match(status, new RegExp(`^批量合并：工作区 ${escape(w.root)} 在合一批（.+ 开始）；登记着等结果的分支：a、b$`, 'm'))

      for (const args of [['files', 'tests/format.test.mjs'], ['focused'], ['full']]) {
        const r = testpace(w.dirs.a, args, ENV)
        assert.equal(r.code, 3, `${args[0]}：${r.out}`)
        assert.match(r.out, /这个工作区的分支 a 登记了批量合并，在等结果（.+）：testpace land 出结果之前不在这里改文件、跑测试/, args[0])
      }
      assert.deepEqual(runs(w.repo), [], '一次都没跑')
    } finally {
      await w.cleanup()
    }
  })

  test('等着的被中断：取消登记，退出码 130，这个分支不合；别的分支照常合', { timeout: 60_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      w.goAll()
      w.hold()
      const [a, b] = await w.queue('a', 'b')
      a!.child.kill('SIGINT')
      assert.equal(await a!.done, 130, a!.out())
      assert.match(a!.out(), /^被中断：登记取消了，这个分支没合。$/m)
      assert.match(testpace(w.dirs.b, ['status'], ENV).out, /^批量合并：.+；登记着等结果的分支：b$/m)

      w.release()
      assert.equal(await b!.done, 0, b!.out())
      landedTip(b!, [])
      assert.deepEqual(w.order(), ['b'])
      assert.deepEqual(w.landed(), ['b'])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })
})

describe('testpace land：一个分支自己合', () => {
  test('整组通过就落地：默认分支在别的工作区检出着，在那里快进；合完回到自己的分支，临时分支删掉', { timeout: 60_000 }, async () => {
    const w = workspaces(['a'])
    try {
      w.goAll()
      const a = w.land('a')
      assert.equal(await a.done, 0, a.out())
      const tip = landedTip(a, [])
      assert.equal(w.mainCommit().slice(0, 10), tip)
      assert.equal(sh(w.repo, 'git rev-parse HEAD').trim(), w.mainCommit(), '检出 main 的工作区跟着快进')
      assert.equal(sh(w.repo, 'git status --porcelain'), '')
      assert.equal(sh(w.repo, 'git log -1 --format=%s main').trim(), "Merge branch 'a'", '用 --no-ff 合的')
      assert.deepEqual(w.landed(), ['a'])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('默认分支哪个工作区都没检出：直接改引用', { timeout: 60_000 }, async () => {
    const w = workspaces(['a'])
    try {
      w.goAll()
      sh(w.repo, 'git checkout -q --detach')
      const before = sh(w.repo, 'git rev-parse HEAD').trim()
      const a = w.land('a')
      assert.equal(await a.done, 0, a.out())
      assert.equal(w.mainCommit().slice(0, 10), landedTip(a, []))
      assert.deepEqual(w.landed(), ['a'])
      assert.equal(sh(w.repo, 'git rev-parse HEAD').trim(), before, '原来的工作区不动')
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('合并门在把关（agent 里跑）：快进时这份代码有整组通过记录，放行', { timeout: 60_000 }, async () => {
    const w = workspaces(['a'], { repo: gatedRepo() })
    const env = { ...ENV, CLAUDECODE: '1', PATH: `${BIN_DIR}:${ENV.PATH}` }
    try {
      w.goAll()
      const a = w.land('a', env)
      assert.equal(await a.done, 0, a.out())
      assert.equal(w.mainCommit().slice(0, 10), landedTip(a, []))
      w.restored()
      // 合并门确实在把关：没测过的提交照样拦
      sh(w.dirs.a, 'git checkout -qb untested main && echo "export const u = 1" > src/u.mjs')
      commit(w.dirs.a, 'untested')
      const r = agent(w.repo, 'git merge -q --ff-only untested', { PATH: env.PATH })
      assert.match(r.out, /testpace 合并门：这次要把 main 更新到/)
      assert.deepEqual(w.landed(), ['a'])
    } finally {
      await w.cleanup()
    }
  })

  test('整组先没过、只重跑没过的才过（时好时坏）：照常落地，说是时好时坏、给出没过那次的日志', { timeout: 60_000 }, async () => {
    const flip = join(tempDir('testpace-flip-'), 'count')
    const flaky = `import assert from 'node:assert/strict'\nimport { existsSync, readFileSync, writeFileSync } from 'node:fs'\nimport { test } from 'node:test'\n\ntest('第一次没过', () => {\n  const n = existsSync(process.env.FLIP) ? Number(readFileSync(process.env.FLIP, 'utf8')) : 0\n  writeFileSync(process.env.FLIP, String(n + 1))\n  assert.ok(n > 0)\n})\n`
    const w = workspaces(['a'], { extra: { a: { 'tests/flaky.test.mjs': flaky } } })
    try {
      w.goAll()
      const a = w.land('a', { ...ENV, FLIP: flip })
      assert.equal(await a.done, 0, a.out())
      const tip = landedTip(a, [])
      assert.equal(w.mainCommit().slice(0, 10), tip)
      const failed = runs(w.repo).filter(run => run.result === 'fail')
      assert.equal(failed.length, 1)
      assert.match(a.out(), new RegExp(`时好时坏.+没过那次的日志：${escape(String(failed[0]!.log))}`))
      assert.equal(readFileSync(flip, 'utf8'), '2', '只重跑了一次')
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('整组没过、只重跑没过的也没过：没合，退出码 1，说整组失败、回到分支修好再 land；默认分支不动', { timeout: 60_000 }, async () => {
    const w = workspaces(['bad'], { extra: { bad: { 'tests/bad.test.mjs': FAILING } } })
    try {
      w.goAll()
      const main = w.mainCommit()
      const bad = w.land('bad')
      assert.equal(await bad.done, 1, bad.out())
      const out = bad.out()
      assert.match(out, /^没合：分支 bad（[0-9a-f]{10}）合上 main 后整组没过，只重跑没过的测试也没过。$/m)
      assert.match(out, /^整组失败：全部测试（只重跑上一轮没过的 1 个测试）没通过/m)
      assert.match(out, /^回到这个分支，找到原因修好（不要在合并分支上改）；上面给了 testpace files --unverified 的，用它把这次没验证到的一起跑过，提交后再跑 testpace land。$/m)
      assert.equal(w.mainCommit(), main)
      assert.equal(runs(w.repo).length, 2, '跑了整组、又只重跑了没过的')

      // 合的进程只说每一步；整组给手动跑的人的话写进它的日志
      assert.match(out, /^跑整组：bad（main [0-9a-f]{10} 上合出 [0-9a-f]{10}）$/m)
      assert.match(out, /^整组没过，用时 \d+秒，日志 .+；代码不改，只重跑没过的$/m)
      assert.match(out, /^bad 没过，交回它的会话$/m)
      assert.doesNotMatch(out, /代码不改再跑一次 testpace full/)
      const log = out.match(/^轮到这个工作区来合：.+。日志：(.+)$/m)![1]!
      assert.match(readFileSync(log, 'utf8'), /代码不改再跑一次 testpace full/)
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('整组没跑成（配置有问题、没有运行记录）：这一批停下，退出码 1，默认分支不动', { timeout: 60_000 }, async () => {
    const w = workspaces(['a'])
    try {
      // 分支把 testpace.json 改坏了
      const config = JSON.parse(readFileSync(join(w.dirs.a, 'testpace.json'), 'utf8'))
      writeFileSync(join(w.dirs.a, 'testpace.json'), JSON.stringify({ ...config, oops: 1 }))
      commit(w.dirs.a, '改坏配置')
      const main = w.mainCommit()
      const a = w.land('a')
      assert.equal(await a.done, 1, a.out())
      assert.match(a.out(), /^这一批停下了，没过不算哪个分支的问题：没法跑整组：.*未知字段 "oops"/m)
      assert.equal(w.mainCommit(), main)
      assert.deepEqual(runs(w.repo), [])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('跑整组的时候默认分支被别处挪了：合上新的默认分支再跑，不快进旧的', { timeout: 60_000 }, async () => {
    const w = workspaces(['a'])
    try {
      const a = w.land('a')
      await w.suiteWaiting(1)
      // 用户在检出 main 的工作区里提交了
      writeFileSync(join(w.repo, 'src', 'user.mjs'), 'export const user = 1\n')
      commit(w.repo, 'user')
      const moved = w.mainCommit()
      w.goAll()
      assert.equal(await a.done, 0, a.out())
      assert.deepEqual(w.order(), ['a', 'a user'])
      assert.equal(w.mainCommit().slice(0, 10), landedTip(a, []))
      assert.equal(sh(w.repo, `git merge-base --is-ancestor ${moved} main && echo yes`).trim(), 'yes', '用户的提交还在')
      assert.deepEqual(w.landed(), ['a', 'user'])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })
})
