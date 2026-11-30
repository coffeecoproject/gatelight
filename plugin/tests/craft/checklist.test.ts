import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareVersions, VERSION } from '../../src/base/version.ts'
import { DEFAULT_SINCE } from '../../src/craft/defaults.ts'
import { hook, sampleRepo, testcraft, write } from './helpers.ts'

const edit = (repo: string, path: string, from: string, to: string): void => {
  const file = join(repo, path)
  const text = readFileSync(file, 'utf8')
  assert.ok(text.includes(from), `${path} 里没有 ${from}`)
  writeFileSync(file, text.replace(from, to))
}

const COUPON_ITEM = `# 改了满减的算法，结算页的提示要跟着改

## 触发

- \`src/price.mjs\` 改到 \`coupon\`

## 怎么查

结算页提示的减免金额和 applyCoupon 算出来的一样。

## 来由

fix/coupon-hint：满减改了，结算页提示还是旧的金额。
`

const ITEM_PATH = '.testcraft/checklist/coupon-hint.md'
const withItem = (): string => sampleRepo(dir => write(dir, ITEM_PATH, COUPON_ITEM))

describe('testcraft checklist', () => {
  test('改到了条目触发条件写的文件和文字：列出这条和怎么查，只是提醒，不算没通过，也不用写下怎么查的', () => {
    const repo = withItem()
    edit(repo, 'src/price.mjs', 'return amount - coupon.off', 'return amount - coupon.off * 2')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /这次改动命中 1 条/)
    assert.match(r.out, /· coupon-hint：改了满减的算法/)
    assert.match(r.out, /改到了：src\/price\.mjs/)
    assert.match(r.out, /怎么查：结算页提示的减免金额/)
    assert.match(r.out, /来由：fix\/coupon-hint/)
    assert.match(testcraft(repo, ['status']).out, /清单（\.testcraft\/checklist\/）：1 条，这次命中 1 条：coupon-hint/)
  })

  test('改到了触发条件写的文件、增删的行里却没有那段文字：不命中', () => {
    const repo = withItem()
    edit(repo, 'src/price.mjs', 'sum += item.price * item.quantity', 'sum = sum + item.price * item.quantity')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /一条也没命中/)
  })

  test('按分叉点那一版的清单提醒：分支里新加的条目这次不生效，分支里删了的照旧提醒', () => {
    const repo = withItem()
    write(repo, '.testcraft/checklist/total.md', COUPON_ITEM.replace('`src/price.mjs` 改到 `coupon`', '`src/**`'))
    rmSync(join(repo, ITEM_PATH))
    edit(repo, 'src/price.mjs', 'return amount - coupon.off', 'return amount - coupon.off * 2')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /· coupon-hint/)
    assert.doesNotMatch(r.out, /total/)
  })

  test('触发写的文字只出现在删掉的行、或只出现在新加的行：也命中', () => {
    const removedOnly = withItem()
    edit(removedOnly, 'src/price.mjs', 'if (amount >= coupon.threshold) {', 'if (amount >= 100) {')
    assert.match(testcraft(removedOnly, ['checklist']).out, /· coupon-hint/)

    const addedOnly = withItem()
    edit(addedOnly, 'src/price.mjs', 'export function applyCoupon', "export const NOTE = 'coupon'\n\nexport function applyCoupon")
    assert.match(testcraft(addedOnly, ['checklist']).out, /· coupon-hint/)
  })

  test('这次加的条目没写怎么查、来由，或触发条件写坏了：不算通过', () => {
    const repo = sampleRepo()
    write(repo, '.testcraft/checklist/broken.md', '# 有个坑\n\n## 触发\n\n- `src/**` 改到 `(`\n- 价格文件\n')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /`\(` 不是合法的正则/)
    assert.match(r.out, /"价格文件"没写路径/)
    assert.match(r.out, /没写怎么查/)
    assert.match(r.out, /没写来由/)
  })

  test('分叉点上原有的条目写坏了：这次改动不拦，只提醒', () => {
    const repo = sampleRepo(dir => {
      write(dir, ITEM_PATH, COUPON_ITEM)
      write(dir, '.testcraft/checklist/broken.md', '# 有个坑\n\n## 触发\n\n- `src/**`\n')
    })
    edit(repo, 'src/price.mjs', 'return amount - coupon.off', 'return amount - coupon.off * 2')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /分叉点上这几条写得不对[\s\S]*broken\.md 没写怎么查/)
    assert.match(r.out, /· coupon-hint/)
  })

  test('条目的文件名是中文：照样按它提醒', () => {
    const repo = sampleRepo(dir => write(dir, '.testcraft/checklist/满减提示.md', COUPON_ITEM))
    edit(repo, 'src/price.mjs', 'return amount - coupon.off', 'return amount - coupon.off * 2')
    assert.match(testcraft(repo, ['checklist']).out, /· 满减提示：改了满减的算法/)
  })

  test('在 .gitattributes 里把文件标成二进制：照样按增删的行判断命中', () => {
    const repo = withItem()
    write(repo, '.gitattributes', '*.mjs -diff\n')
    edit(repo, 'src/price.mjs', 'return amount - coupon.off', 'return amount - coupon.off * 2')
    assert.match(testcraft(repo, ['checklist']).out, /· coupon-hint/)
  })

  test('testcraft status：pending.md 有条目时写条数和每条标题，一级标题不算；没有文件、或没有 `## ` 标题时写"还没定的：没有"', () => {
    const repo = sampleRepo(dir =>
      write(dir, '.testcraft/pending.md', '# 还没定的\n\n## 结算过的项目能不能撤销？\n现在照：不能撤\n\n## 超额退款要不要拦？\n现在照：拦\n'),
    )
    const out = testcraft(repo, ['status']).out
    assert.match(out, /还没定的（\.testcraft\/pending\.md）：2 条\n  - 结算过的项目能不能撤销？\n  - 超额退款要不要拦？/)
    assert.doesNotMatch(out, /还没定的：没有/)
    assert.doesNotMatch(out, /  - 还没定的\n/)

    assert.match(testcraft(sampleRepo(), ['status']).out, /还没定的：没有/)
    const headingOnly = sampleRepo(dir => write(dir, '.testcraft/pending.md', '# 还没定的\n\n暂时没有。\n'))
    assert.match(testcraft(headingOnly, ['status']).out, /还没定的：没有/)
  })

  test('只改了 .testcraft/pending.md：不触发清单条目，哪怕文字里有"作废""取消"；改到别的文件照样触发', () => {
    const trigger = '# 作废、取消以后读同一份数据的地方要跟上\n\n## 触发\n\n- `.testcraft/**`、`**/*.md` 改到 `作废|取消`\n\n## 怎么查\n\n读到的地方逐处看。\n\n## 来由\n\n测试用。\n'
    const repo = sampleRepo(dir => write(dir, '.testcraft/checklist/undo-chain.md', trigger))
    write(repo, '.testcraft/pending.md', '# 还没定的\n\n## 结算过的项目能不能作废、取消？\n现在照：不能\n要定的：分红要不要冲回\n')
    const r = testcraft(repo, ['checklist'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /一条也没命中/)
    assert.doesNotMatch(r.out, /· undo-chain/)
    assert.match(testcraft(repo, ['status']).out, /这次命中 0 条|没命中/)

    write(repo, 'NOTES.md', '订单作废以后\n')
    assert.match(testcraft(repo, ['checklist']).out, /· undo-chain/)
  })

  test('没有证明、放水检查、复查这些命令：testcraft 只有 checklist 和 status', () => {
    const repo = withItem()
    for (const gone of ['prove', 'weaken', 'review', 'check']) {
      const r = testcraft(repo, [gone])
      assert.equal(r.code, 2, gone)
      assert.match(r.out, new RegExp(`不认识的命令：${gone}`))
    }
  })
})

describe('默认清单条目', () => {
  /** gatelight 自带的默认条目（setup-testcraft 接入时放进项目）。 */
  const DEFAULTS = fileURLToPath(new URL('../../skills/setup-testcraft/checklist', import.meta.url))
  const defaults = (): string[] => readdirSync(DEFAULTS).filter(file => file.endsWith('.md')).sort()
  const titleOf = (file: string): string => /^# (.+)$/m.exec(readFileSync(join(DEFAULTS, file), 'utf8'))![1]!
  const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = (file: string): RegExp => new RegExp(`默认清单条目这个仓库还没有：[^。]*${escaped(`${file.replace(/\.md$/, '')}（${titleOf(file)}）`)}`)
  /** 三处说给 agent 的话：testcraft checklist、testcraft status、会话说明。 */
  const told = (repo: string): Array<[string, string]> => [
    ['testcraft checklist', testcraft(repo, ['checklist']).out],
    ['testcraft status', testcraft(repo, ['status']).out],
    ['会话说明', hook(repo, 'SessionStart', { session_id: 'd' })?.hookSpecificOutput.additionalContext as string],
  ]

  test('每条默认条目都登记了加入时的版本，和 setup-testcraft 带的条目文件一一对应', () => {
    assert.deepEqual(Object.keys(DEFAULT_SINCE).sort(), defaults(), '加了默认条目要在 DEFAULT_SINCE 里登记版本，删了的要去掉')
    for (const [file, since] of Object.entries(DEFAULT_SINCE)) {
      assert.match(since, /^\d+\.\d+\.\d+$/, file)
      assert.ok(compareVersions(since, VERSION) <= 0, `${file} 登记的版本 ${since} 比现在的 ${VERSION} 还新`)
    }
  })

  test('.testcraft/defaults 记的版本之后加的、项目清单里又没有同名文件的：checklist、status、会话说明都点名，说照 setup-testcraft 补、补完写成当前版本', () => {
    const repo = sampleRepo(dir => write(dir, '.testcraft/defaults', '0.21.1\n'))
    for (const [where, out] of told(repo)) {
      assert.match(out, named('same-number.md'), where)
      assert.doesNotMatch(out, /dev-login/, `${where}：版本不比记的新的不点名`)
      assert.match(out, /照 gatelight:setup-testcraft 技能/, where)
      assert.ok(out.includes(`把 .testcraft/defaults 写成 ${VERSION}`), `${where}：${out}`)
    }
    // 比记的版本新、项目里已有同名文件的不点名；另一条比记的版本新的照样点名
    const has = sampleRepo(dir => {
      write(dir, '.testcraft/defaults', '0.16.0\n')
      write(dir, '.testcraft/checklist/same-number.md', readFileSync(join(DEFAULTS, 'same-number.md'), 'utf8'))
    })
    for (const [where, out] of told(has)) {
      assert.match(out, named('dev-login.md'), where)
      assert.doesNotMatch(out, /same-number/, where)
    }
  })

  test('same-number（钱的数）只认像钱的词：小写的 amount、fee、tax 这些要在词头，大写开头的驼峰里也算；no-restricted-syntax、SyntaxError、coffee 不算', () => {
    const repo = (lines: string): string => {
      const dir = sampleRepo(root => {
        write(root, '.testcraft/checklist/same-number.md', readFileSync(join(DEFAULTS, 'same-number.md'), 'utf8'))
        write(root, 'src/rules.ts', 'export const base = 1\n')
      })
      write(dir, 'src/rules.ts', `export const base = 1\n${lines}\n`)
      return dir
    }
    const lookalike = ["export const rules = { 'no-restricted-syntax': 'error' }", "throw new SyntaxError('bad')", "export const coffee = 'Coffee'"].join('\n')
    assert.doesNotMatch(testcraft(repo(lookalike), ['checklist']).out, /· same-number/)
    for (const word of ['serviceFee', 'fees', 'taxRate', 'totalTax', 'subTotal', 'unitPrice']) {
      assert.match(testcraft(repo(`export const ${word} = 0`), ['checklist']).out, /· same-number/, word)
    }
  })

  describe('undo-chain（往回走的动作）', () => {
    /** 放好 undo-chain 条目、各种后缀的文件都先提交一版的仓库；改哪个文件写成哪样，返回 checklist 的输出。 */
    const repo = sampleRepo(root => {
      write(root, '.testcraft/checklist/undo-chain.md', readFileSync(join(DEFAULTS, 'undo-chain.md'), 'utf8'))
      for (const ext of ['ts', 'js', 'mjs', 'py', 'go', 'java', 'sql', 'tsx']) write(root, `src/undo.${ext}`, 'base\n')
    })
    const changed = (path: string, line: string): string => {
      for (const ext of ['ts', 'js', 'mjs', 'py', 'go', 'java', 'sql', 'tsx']) write(repo, `src/undo.${ext}`, 'base\n')
      write(repo, path, `base\n${line}\n`)
      return testcraft(repo, ['checklist']).out
    }

    test('后台代码（.ts/.js/.mjs/.py/.go/.java/.sql）增删的行里出现往回走的词：命中', () => {
      const hits: Array<[string, string]> = [
        ['src/undo.ts', "order.status = '已作废'"],
        ['src/undo.py', "STATUS = '撤回'"],
        ['src/undo.go', 'state := "停用"'],
        ['src/undo.java', 'String s = "暂停";'],
        ['src/undo.sql', "UPDATE entry SET note = '冲掉';"],
        ['src/undo.ts', 'export async function cancelOrder() {}'],
        ['src/undo.js', 'const canCancel = true'],
        ['src/undo.mjs', 'export const onCancel = () => {}'],
        ['src/undo.ts', 'const isVoid = false'],
        ['src/undo.sql', 'ALTER TABLE orders ADD COLUMN voidedAt timestamp;'],
        ['src/undo.ts', 'const voidReason = null'],
        ['src/undo.ts', "type S = 'open' | 'void'"],
        ['src/undo.java', 'void reverseEntry() {}'],
        ['src/undo.ts', 'export function markReversed() {}'],
        ['src/undo.py', "if status == 'terminated': pass"],
        ['src/undo.go', 'const withdrawn = "withdrawn"'],
        ['src/undo.ts', 'const rejectReason = ""'],
        ['src/undo.js', 'const isRejected = false'],
        ['src/undo.ts', 'export function sendBack() {}'],
        ['src/undo.py', 'def undo(): pass'],
        ['src/undo.ts', 'export function reopen() {}'],
        ['src/undo.go', 'func suspend() {}'],
      ]
      for (const [path, line] of hits) assert.match(changed(path, line), /· undo-chain/, `${path}：${line}`)
    })

    test('长得像、不是往回走的：TS 的 void 关键字、数组 reverse、事务 rollback、terminal、avoid 不命中', () => {
      const lookalikes = [
        'export async function save(): Promise<void> {}',
        'function log(): void {}',
        'const nothing = void 0',
        'const list = [1, 2].reverse()',
        'await tx.rollback()',
        "await db.query('ROLLBACK')",
        "const terminal = 'tty'",
        'export function openTerminal() {}',
        "// avoid double counting",
      ]
      for (const line of lookalikes) assert.doesNotMatch(changed('src/undo.ts', line), /· undo-chain/, line)
    })

    test('页面文件（.tsx）里写取消（比如弹窗按钮）不命中，同样的字写在 .ts 里命中', () => {
      const line = "export const label = '取消'"
      assert.doesNotMatch(changed('src/undo.tsx', line), /· undo-chain/)
      assert.match(changed('src/undo.ts', line), /· undo-chain/)
    })
  })

  test('undo-chain 是 0.40.14 加的：.testcraft/defaults 记 0.40.13、项目里没有 undo-chain.md 的点名，记 0.40.14 的不点名', () => {
    const before = sampleRepo(dir => write(dir, '.testcraft/defaults', '0.40.13\n'))
    for (const [where, out] of told(before)) {
      assert.match(out, named('undo-chain.md'), where)
      assert.doesNotMatch(out, /same-number|dev-login/, `${where}：更早加的不点名`)
    }
    const synced = sampleRepo(dir => write(dir, '.testcraft/defaults', '0.40.14\n'))
    for (const [where, out] of told(synced)) assert.doesNotMatch(out, /undo-chain/, where)
  })

  test('没有 .testcraft/defaults、或写的不是版本号：当作一条都没补过，项目没有的默认条目都点名', () => {
    for (const setup of [undefined, (dir: string) => write(dir, '.testcraft/defaults', 'v0.22\n')]) {
      const repo = sampleRepo(setup)
      const out = testcraft(repo, ['checklist']).out
      for (const file of defaults()) assert.match(out, named(file))
    }
  })

  test('默认条目都不缺时不说这一段：记的是当前版本，或项目里都有同名文件', () => {
    const synced = sampleRepo(dir => write(dir, '.testcraft/defaults', `${VERSION}\n`))
    const copied = sampleRepo(dir => {
      for (const file of defaults()) write(dir, `.testcraft/checklist/${file}`, readFileSync(join(DEFAULTS, file), 'utf8'))
    })
    for (const repo of [synced, copied]) {
      for (const [where, out] of told(repo)) assert.doesNotMatch(out, /默认清单条目/, where)
    }
  })

  test('testcraft status 第一行写着 gatelight 的版本号', () => {
    const first = testcraft(sampleRepo(), ['status']).out.split('\n')[0]!
    assert.ok(first.startsWith(`gatelight ${VERSION}。`), first)
  })
})
