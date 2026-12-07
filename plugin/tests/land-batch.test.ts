// testpace land（批量合并）：几个分支一批合。共用的搭法见 land-helpers.ts。

import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { sampleRepo, sh, tempDir } from './helpers.ts'
import { ENV, escape, FAILING, type Land, landedTip, original, until, workspaces, type Workspaces } from './land-helpers.ts'
describe('testpace land：一批', () => {
  test('合的时候再登记的归下一批；一批里的分支一起合上默认分支、跑一次整组，一起落地，各自说和谁一起', { timeout: 90_000 }, async () => {
    const w = workspaces(['a', 'b', 'c'])
    try {
      const a = w.land('a')
      await w.suiteWaiting(1)
      const [b, c] = await w.queue('b', 'c')
      assert.match(b!.out(), new RegExp(`^工作区 ${escape(w.roots.a!)} 正在合一批（.+ 开始），这个分支等它合完，归下一批。$`, 'm'))

      w.goAll()
      assert.deepEqual(await Promise.all([a.done, b!.done, c!.done]), [0, 0, 0], [a.out(), b!.out(), c!.out()].join('\n'))
      assert.deepEqual(w.order(), ['a', 'a b c'])
      landedTip(a, [])
      const tip = landedTip(b!, ['c'])
      assert.equal(landedTip(c!, ['b']), tip)
      assert.equal(w.mainCommit().slice(0, 10), tip)
      assert.deepEqual(sh(w.repo, 'git log --first-parent --format=%s main').trim().split('\n').slice(0, 4), [
        "Merge branch 'c'",
        "Merge branch 'b'",
        "Merge branch 'a'",
        '配置',
      ])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('一批没过：拆成两半（前一半向上取整）各自合上当时的默认分支再跑，过了的先落地，找出单个没过的分支；合出同一份已经没过的代码不再跑', { timeout: 90_000 }, async () => {
    const w = workspaces(['g1', 'bad', 'g2'], { extra: { bad: { 'tests/bad.test.mjs': FAILING } } })
    try {
      w.goAll()
      w.hold()
      const lands = await w.queue('g1', 'bad', 'g2')
      const [g1, bad, g2] = lands
      w.release()
      assert.deepEqual(await Promise.all(lands.map(land => land.done)), [0, 1, 0], lands.map(land => land.out()).join('\n'))
      // 三个一起 → 前两个 → g1 单独（落地）→ bad 合上 g1 落地后的 main 和"前两个"那次是同一份代码，不再跑 → g2 合上那时的 main
      assert.deepEqual(w.order(), ['bad g1 g2', 'bad g1', 'g1', 'g1 g2'])
      landedTip(g1!, [])
      assert.equal(w.mainCommit().slice(0, 10), landedTip(g2!, []))
      assert.deepEqual(w.landed(), ['g1', 'g2'])
      assert.match(bad!.out(), /^没合：分支 bad（[0-9a-f]{10}）合上 main 后整组没过，只重跑没过的测试也没过。它和 g1、g2 一批合在一起整组没过，拆开重跑找出的是它/m)
      const leader = await w.leader(lands)
      assert.match(leader.out(), /^没过，拆开重跑：g1、bad \| g2$/m)
      assert.match(leader.out(), /^bad 合出的代码（[0-9a-f]{10}）这一批里跑过整组、没过，不再跑$/m)
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('冲突的先放着，这一批别的处理完后合上那时的默认分支再试；还冲突的没合，退出码 1，说冲突的文件、让它合进最新的默认分支解决；结果等这一批合完才交', { timeout: 90_000 }, async () => {
    const repo = sampleRepo()
    const format = original(repo, 'src/format.mjs')
    const w = workspaces(['c1', 'c2'], { repo, extra: { c1: { 'src/format.mjs': `${format}// c1\n` }, c2: { 'src/format.mjs': `${format}// c2\n` } } })
    try {
      w.hold()
      const lands = await w.queue('c1', 'c2')
      const [c1, c2] = lands
      w.release()
      const leader = await w.leader(lands)
      await until('c2 冲突、放着', () => /^c2 冲突（src\/format\.mjs），先放着$/m.test(leader.out()))
      await w.suiteWaiting(1)
      const results = join(w.repo, '.git', 'testpace', 'landing')
      assert.deepEqual(existsSync(results) ? readdirSync(results) : [], [], '这一批还没合完，没有交出结果')

      w.goAll()
      assert.deepEqual(await Promise.all(lands.map(land => land.done)), [0, 1], lands.map(land => land.out()).join('\n'))
      assert.equal(w.mainCommit().slice(0, 10), landedTip(c1!, []))
      assert.match(c2!.out(), /^没合：分支 c2（[0-9a-f]{10}）和 main冲突：src\/format\.mjs。$/m)
      assert.match(c2!.out(), /在这个分支上把最新的 main 合进来、解决冲突/)
      assert.match(leader.out(), /^冲突的合上现在的 main 再试一次：c2$/m)
      assert.deepEqual(w.order(), ['c1'])
      assert.deepEqual(w.landed(), ['c1'])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('和冲突的分支没落地：再试时不冲突了，照常合', { timeout: 90_000 }, async () => {
    const repo = sampleRepo()
    const format = original(repo, 'src/format.mjs')
    const w = workspaces(['c1', 'c2'], {
      repo,
      extra: { c1: { 'src/format.mjs': `${format}// c1\n`, 'tests/bad.test.mjs': FAILING }, c2: { 'src/format.mjs': `${format}// c2\n` } },
    })
    try {
      w.goAll()
      w.hold()
      const lands = await w.queue('c1', 'c2')
      const [c1, c2] = lands
      w.release()
      assert.deepEqual(await Promise.all(lands.map(land => land.done)), [1, 0], lands.map(land => land.out()).join('\n'))
      assert.match(c1!.out(), /^没合：分支 c1（[0-9a-f]{10}）合上 main 后整组没过/m)
      assert.equal(w.mainCommit().slice(0, 10), landedTip(c2!, []))
      assert.deepEqual(w.order(), ['c1', 'c2'])
      assert.deepEqual(w.landed(), ['c2'])
      assert.match(sh(w.repo, 'git show main:src/format.mjs'), /\/\/ c2\n$/)
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('没过不算代码的问题（大面积没过）：不拆，这一批停下，合的进程退出码 1；别的分支留着登记，下一个来合的接着合', { timeout: 90_000 }, async () => {
    // 默认分支上的 20 个测试：BROKEN 指的文件在时都没过（环境坏了）
    const env = `import assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\nimport { test } from 'node:test'\n\nfor (let i = 1; i <= 20; i++) test(\`环境 \${i}\`, () => assert.ok(!(process.env.BROKEN && existsSync(process.env.BROKEN))))\n`
    const broken = join(tempDir('testpace-broken-'), 'broken')
    const w = workspaces(['a', 'b'], { main: { 'tests/env.test.mjs': env } })
    try {
      w.go(1)
      w.hold()
      const lands = await Promise.all(['a', 'b'].map(async name => {
        const land = w.land(name, { ...ENV, BROKEN: broken })
        await until(`${name} 登记`, () => land.out().includes('归下一批'))
        return land
      }))
      writeFileSync(broken, '')
      w.release()
      const leader = await w.leader(lands)
      const other = lands.find(land => land !== leader)!
      assert.equal(await leader.done, 1, leader.out())
      assert.match(leader.out(), /^这一批停下了，没过不算哪个分支的问题：这次大面积没过（20 个测试），多半是环境出了问题/m)
      assert.doesNotMatch(leader.out(), /拆开/)
      assert.deepEqual(w.order(), ['a b'], '没有拆开再跑')
      assert.deepEqual(w.landed(), [])

      // 环境修好了：留着登记的那个分支自己来合（它这一批只有它）
      rmSync(broken)
      w.go(2)
      assert.equal(await other.done, 0, other.out())
      landedTip(other, [])
      assert.deepEqual(w.order(), ['a b', other.name])
      assert.deepEqual(w.landed(), [other.name])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  /** 两个分支进同一批，合的那个跑整组时停在放行文件前。 */
  async function batchRunning(w: Workspaces): Promise<{ lands: Land[]; leader: Land; other: Land }> {
    w.hold()
    const lands = await w.queue('a', 'b')
    w.release()
    const leader = await w.leader(lands)
    await w.suiteWaiting(1)
    return { lands, leader, other: lands.find(land => land !== leader)! }
  }

  test('一批里等着的分支在跑整组时被中断：取消登记、退出码 130；落地前发现，去掉它再跑，不替它落地', { timeout: 90_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const { leader, other } = await batchRunning(w)
      other.child.kill('SIGINT')
      assert.equal(await other.done, 130, other.out())
      assert.match(other.out(), /^被中断：登记取消了，这个分支没合。$/m)

      w.goAll()
      assert.equal(await leader.done, 0, leader.out())
      assert.match(leader.out(), new RegExp(`^${other.name} 跑整组的时候取消了登记，去掉再跑$`, 'm'))
      assert.equal(w.mainCommit().slice(0, 10), landedTip(leader, []))
      assert.deepEqual(w.order(), ['a b', leader.name])
      assert.deepEqual(w.landed(), [leader.name])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })

  test('合这一批的进程被中断：切回自己的分支、删掉临时分支、默认分支不动，退出码 130；别的分支留着登记，接着合', { timeout: 90_000 }, async () => {
    const w = workspaces(['a', 'b'])
    try {
      const main = w.mainCommit()
      const { leader, other } = await batchRunning(w)
      leader.child.kill('SIGINT')
      assert.equal(await leader.done, 130, leader.out())
      assert.match(leader.out(), /^被中断：登记取消了，这个分支没合。$/m)
      assert.equal(w.mainCommit(), main)
      assert.equal(sh(w.dirs[leader.name]!, 'git rev-parse --abbrev-ref HEAD').trim(), leader.name)

      w.goAll()
      assert.equal(await other.done, 0, other.out())
      assert.equal(w.mainCommit().slice(0, 10), landedTip(other, []))
      assert.deepEqual(w.order(), ['a b', other.name])
      assert.deepEqual(w.landed(), [other.name])
      w.restored()
    } finally {
      await w.cleanup()
    }
  })
})
