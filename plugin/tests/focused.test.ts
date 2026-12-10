// testpace focused 和 testpace files：用一个假的 layermap 命令决定选出哪些测试。

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { BRANCH_CAP, DATA_CAP, fullReasons, INDIRECT_RANK, type LayermapCheck, NEARBY_RANK, outsideNote, parseCheck, select, staleRelatedNote, unreadDataNote } from '../src/pace/focused.ts'
import { matcher } from '../src/base/glob.ts'
import { LAYERMAP_MINIMUM } from '../src/base/layermap.ts'
import { commit, ENV, fakeLayermap, runs, sampleRepo, setConfig, sh, tempDir, testpace } from './helpers.ts'

const check = (partial: Partial<LayermapCheck>): LayermapCheck => ({ files: [], tests: [], unmapped: [], incomplete: [], runBy: { changed: [], truncated: false }, data: { columns: [], tests: [] }, ...partial })

describe('选测', () => {
  // 整组的测试：tests 规则在工作区里找到的，已删除的不在里面
  const suite = new Set(['t/a.test.ts', 't/b.test.ts', 't/s.test.ts', 't/c.test.ts', 'tests/a.test.ts'])
  const inRules = (path: string): boolean => /^(t|tests)\/.*\.test\.ts$/.test(path)
  // t/<前缀>-01.test.ts 起的 n 个测试文件名
  const named = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `t/${prefix}-${String(i + 1).padStart(2, '0')}.test.ts`)
  // 在分支上选测：改了 src/a.ts，候选的相关测试都在整组里
  const onBranch = (tests: LayermapCheck['tests']) => {
    const selection = select(check({ files: [{ path: 'src/a.ts', status: 'MODIFIED' }], tests }), () => false, new Set(tests.map(test => test.path)), inRules, NEARBY_RANK, BRANCH_CAP)
    assert.ok(selection.kind === 'selected')
    return selection
  }

  test('在分支上只选直接相关的（rank 3 以下）：同目录、可能经支持文件用到、间接导入的不选，记成留给合并的；这次改到的测试文件照样选', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 't/c.test.ts', status: 'MODIFIED' },
        ],
        tests: [
          { path: 't/a.test.ts', rank: 0, why: 'calls a' },
          { path: 'tests/a.test.ts', rank: 2, why: 'imports src/a.ts' },
          { path: 't/b.test.ts', rank: 3, why: 'same directory' },
          { path: 't/s.test.ts', rank: 3.5, why: 'may use it through t/support.ts' },
          { path: 't/c.test.ts', rank: 4, why: 'imports' },
        ],
      }),
      () => false,
      suite,
      inRules,
      NEARBY_RANK,
    )
    assert.equal(selection.kind, 'selected')
    if (selection.kind !== 'selected') return
    assert.deepEqual([...selection.tests].sort(), ['t/a.test.ts', 't/c.test.ts', 'tests/a.test.ts'])
    assert.equal(selection.indirect, 2)
  })

  test('在分支上有个数上限：这次改到的测试都跑，其余相关的按远近最多再跑 8 个文件，超出的记成留给合并的；默认分支上不限', () => {
    assert.equal(BRANCH_CAP, 8)
    const many = named('r', 12)
    const big = new Set([...many, 't/mine.test.ts', 't/near.test.ts'])
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 't/mine.test.ts', status: 'MODIFIED' },
        ],
        tests: [
          // 理由各不相同（不牵涉共用多少）；远的那一档排在前面给，调用改动的排在最后给：照样按远近取
          ...many.map((path, i) => ({ path, rank: 2, why: `requests "POST /api/r${i}"` })),
          { path: 't/mine.test.ts', rank: 1, why: 'changed in this diff' },
          { path: 't/near.test.ts', rank: 0, why: 'calls a' },
        ],
      }),
      () => false,
      big,
      inRules,
      NEARBY_RANK,
      BRANCH_CAP,
    )
    assert.equal(selection.kind, 'selected')
    if (selection.kind !== 'selected') return
    // 这次改到的不占名额，最近的先取，剩下 7 个名额给远的那一档
    assert.deepEqual([...selection.tests].sort(), ['t/mine.test.ts', 't/near.test.ts', ...many.slice(0, 7)])
    assert.equal(selection.indirect, 5)
    // 默认分支上不设上限：12 个共用同一条理由，也全取
    const onMain = select(check({ files: [{ path: 'src/a.ts', status: 'MODIFIED' }], tests: many.map(path => ({ path, rank: 2, why: 'requests "POST /api/a"' })) }), () => false, big, inRules)
    assert.equal(onMain.kind === 'selected' && onMain.tests.length, 12)
  })

  test('在分支上同一档里，每条理由先各取一个、共用的测试少的理由先取，再取各条理由的第二个、第三个，和文件名顺序无关；刚好 8 个测试共用的理由不算太多，名额够就接着取', () => {
    // 按文件名排在前面的 8 个都只是拿"新建人员"造数据；专门测"改组织节点"的只有 1 个，排在最后
    const people = named('a-people', 8)
    const status = named('b-status', 3)
    const selection = onBranch([
      ...people.map(path => ({ path, rank: 2, why: 'requests "POST /api/people"' })),
      ...status.map(path => ({ path, rank: 2, why: 'requests "POST /api/org/nodes/:id/biz-status"' })),
      { path: 't/z-patch.test.ts', rank: 2, why: 'requests "PATCH /api/org/nodes/:id"' },
    ])
    // 第一轮：z-patch、b-status-01、a-people-01；第二轮各条的第二个；第三轮；第四轮只剩 a-people-04 补满 8 个
    assert.deepEqual([...selection.tests].sort(), [...people.slice(0, 4), ...status, 't/z-patch.test.ts'])
    assert.equal(selection.indirect, 4)
  })

  test('在分支上一条理由被超过 8 个测试共用时只留一个代表（layermap 给的第一个），名额凑不满也不拿它们填，其余留给合并；选出的照 layermap 给的顺序列出', () => {
    const people = named('a-people', 10)
    const leaders = named('b-leader', 9)
    const status = named('x-status', 2)
    const selection = onBranch([
      ...people.map(path => ({ path, rank: 2, why: 'requests "POST /api/people"' })),
      ...leaders.map(path => ({ path, rank: 2, why: 'requests "PUT /api/people/leaders/:orgId"' })),
      ...status.map(path => ({ path, rank: 2, why: 'requests "POST /api/org/nodes/:id/biz-status"' })),
      { path: 't/y-patch.test.ts', rank: 2, why: 'requests "PATCH /api/org/nodes/:id"' },
    ])
    // 不排序：取的先后是 y-patch、x-status-01、b-leader-01、a-people-01、x-status-02，列出来照 layermap 的顺序
    assert.deepEqual(selection.tests, ['t/a-people-01.test.ts', 't/b-leader-01.test.ts', ...status, 't/y-patch.test.ts'])
    assert.equal(selection.indirect, 17)
  })

  test('在分支上调用改动的测试（rank 1 以下）不受只留一个代表的限制：超过 8 个共用同一条理由也按远近取满 8 个', () => {
    const callers = named('c', 10)
    const selection = onBranch([
      ...callers.map(path => ({ path, rank: 0.5, why: 'calls a' })),
      { path: 't/z-request.test.ts', rank: 2, why: 'requests "PATCH /api/a"' },
    ])
    assert.deepEqual(selection.tests, callers.slice(0, 8))
    assert.equal(selection.indirect, 3)
  })

  test('选 rank 4 以下（含 3.5）而且在整组里的测试文件', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 't/deleted.test.ts', status: 'DELETED' },
        ],
        tests: [
          { path: 't/a.test.ts', rank: 0, why: 'calls a' },
          { path: 't/b.test.ts', rank: 3, why: 'same directory' },
          { path: 't/s.test.ts', rank: 3.5, why: 'may use it through t/support.ts' },
          { path: 't/c.test.ts', rank: 4, why: 'imports' },
        ],
      }),
      () => false,
      suite,
      inRules,
    )
    assert.deepEqual(selection, {
      kind: 'selected',
      changed: ['src/a.ts', 't/deleted.test.ts'],
      nothingToTest: false,
      tests: ['t/a.test.ts', 't/b.test.ts', 't/s.test.ts'],
      byData: [],
      declared: [],
      staleRelated: [],
      unreadData: [],
      untestedData: [],
      indirect: 1,
      outside: [],
      unmapped: [],
      incomplete: [],
      untested: { changed: [], truncated: false },
    })
    assert.deepEqual(fullReasons(selection), [])
  })

  test('选出的测试跑不到的改动，或者确认时追踪被截断，都建议跑整组', () => {
    const selection = select(
      check({ files: [{ path: 'src/a.ts', status: 'MODIFIED' }], tests: [{ path: 't/b.test.ts', rank: 3, why: 'same directory' }] }),
      () => false,
      suite,
      inRules,
    )
    assert.ok(selection.kind === 'selected')
    selection.untested = { changed: [], truncated: false }
    assert.deepEqual(fullReasons(selection), [])
    selection.untested = { changed: ['src/a.ts: a f1-3', 'src/a.ts: b f5-9', 'src/a.ts: c f11-12', 'src/a.ts: d f14-20'], truncated: true }
    assert.deepEqual(fullReasons(selection), [
      '选出的测试跑不到 src/a.ts: a f1-3、src/a.ts: b f5-9、src/a.ts: c f11-12 等 4 处',
      '确认选出的测试跑不跑得到改动时，layermap 追踪到上限就停了',
    ])
    // 选测时已经没做完，确认时的截断不再重复
    selection.incomplete = ['the trace stopped at 8 levels or 2000 declarations; continue with project_explore_map from the last ones']
    assert.deepEqual(fullReasons(selection), [
      'layermap 这次检查没做完，可能漏选测试：the trace stopped at 8 levels or 2000 declarations; continue with project_explore_map from the last ones',
      '选出的测试跑不到 src/a.ts: a f1-3、src/a.ts: b f5-9、src/a.ts: c f11-12 等 4 处',
    ])
  })

  test('改了地图跟不到的文件、layermap 检查没做完、没找到测试，都建议跑整组', () => {
    const selection = select(
      check({ files: [{ path: 'config.yaml', status: 'MODIFIED' }], unmapped: [{ path: 'config.yaml', kind: 'configuration' }], incomplete: ['the trace stopped at 8 levels or 2000 declarations; continue with project_explore_map from the last ones'] }),
      () => false,
      suite,
      inRules,
    )
    assert.deepEqual(fullReasons(selection), [
      '改了 config.yaml（configuration），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace.json 的 related 里写明）',
      'layermap 这次检查没做完，可能漏选测试：the trace stopped at 8 levels or 2000 declarations; continue with project_explore_map from the last ones',
      'layermap 没找到和这次改动相关的测试',
    ])
  })

  test('只改了 ignore 路径时不用跑测试，也不建议整组', () => {
    const selection = select(check({ files: [{ path: 'docs/a.md', status: 'MODIFIED' }] }), matcher(['docs/**']), suite, inRules)
    assert.equal(selection.kind === 'selected' && selection.nothingToTest, true)
    assert.deepEqual(fullReasons(selection), [])
  })

  test('地图跟不到的文件在 ignore 里时不算，其余照样建议跑整组', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 'docs/shot.png', status: 'ADDED' },
          { path: 'scripts/deploy.sh', status: 'MODIFIED' },
        ],
        tests: [{ path: 'tests/a.test.ts', rank: 2, why: 'imports src/a.ts' }],
        unmapped: [
          { path: 'docs/shot.png', kind: 'binary file' },
          { path: 'scripts/deploy.sh', kind: 'shell script' },
        ],
      }),
      matcher(['docs/**']),
      suite,
      inRules,
    )
    assert.deepEqual(selection.kind === 'selected' && selection.unmapped, [{ path: 'scripts/deploy.sh', kind: 'shell script' }])
    assert.deepEqual(fullReasons(selection), ['改了 scripts/deploy.sh（shell script），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace.json 的 related 里写明）'])
  })

  test('规则排除的测试和规则外的练习脚本不选；改到的规则内测试 layermap 认不出也选', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/shared.ts', status: 'MODIFIED' },
          { path: 'checks/db.check.ts', status: 'MODIFIED' },
        ],
        tests: [
          { path: 'messages/send.test.ts', rank: 0, why: 'calls fmt' },
          { path: 'e2e/import/load.spec.ts', rank: 0, why: 'calls fmt' },
          { path: 'src/order.test.ts', rank: 0.1, why: 'calls order' },
          { path: 'messages/far.test.ts', rank: 4, why: 'imports indirectly' },
        ],
      }),
      () => false,
      new Set(['src/order.test.ts', 'checks/db.check.ts']),
      path => ['src/order.test.ts', 'checks/db.check.ts'].includes(path),
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, ['src/order.test.ts', 'checks/db.check.ts'])
    assert.deepEqual(selection.outside, ['messages/send.test.ts', 'e2e/import/load.spec.ts'])
    assert.equal(selection.indirect, 0, '整组外的间接导入不算')
    assert.equal(selection.nothingToTest, false)
  })

  test('只改了规则外的测试（和 ignore 路径）时不用跑测试，也不建议整组', () => {
    const selection = select(
      check({
        files: [
          { path: 'messages/send.test.ts', status: 'MODIFIED' },
          { path: 'docs/a.md', status: 'MODIFIED' },
        ],
        tests: [{ path: 'messages/send.test.ts', rank: 1, why: 'changed in this diff' }],
      }),
      matcher(['docs/**']),
      suite,
      inRules,
    )
    assert.equal(selection.kind === 'selected' && selection.nothingToTest, true)
    assert.deepEqual(fullReasons(selection), [])
  })

  test('只删了整组的测试时不用跑测试；删了规则外的代码文件不算', () => {
    // layermap 不列删掉的文件，靠 tests 规则认出删的是整组的测试
    const removed = select(check({ files: [{ path: 't/old.test.ts', status: 'DELETED' }] }), () => false, suite, inRules)
    assert.equal(removed.kind === 'selected' && removed.nothingToTest, true)
    assert.deepEqual(fullReasons(removed), [])
    const code = select(check({ files: [{ path: 'src/old.ts', status: 'DELETED' }] }), () => false, suite, inRules)
    assert.equal(code.kind === 'selected' && code.nothingToTest, false)
    assert.deepEqual(fullReasons(code), ['layermap 没找到和这次改动相关的测试'])
  })

  test('规则外的测试被整组测试用到时，照样跑整组里相关的那些', () => {
    const selection = select(
      check({
        files: [{ path: 'e2e/helpers/login.spec.ts', status: 'MODIFIED' }],
        tests: [
          { path: 'e2e/helpers/login.spec.ts', rank: 1, why: 'changed in this diff' },
          { path: 'tests/a.test.ts', rank: 2, why: 'imports e2e/helpers/login.spec.ts' },
        ],
      }),
      () => false,
      suite,
      inRules,
    )
    assert.ok(selection.kind === 'selected')
    assert.equal(selection.nothingToTest, false)
    assert.deepEqual(selection.tests, ['tests/a.test.ts'])
  })

  test('相关测试都不在规则里、又改了别的代码时，说明找到的都在规则外，建议跑整组', () => {
    const selection = select(
      check({ files: [{ path: 'src/shared.ts', status: 'MODIFIED' }], tests: [{ path: 'messages/send.test.ts', rank: 0, why: 'calls fmt' }] }),
      () => false,
      suite,
      inRules,
    )
    assert.equal(selection.kind === 'selected' && selection.nothingToTest, false)
    assert.deepEqual(fullReasons(selection), ['layermap 没找到和这次改动相关的测试（它找到的 1 个都不在 tests 规则里，见上）'])
    assert.equal(outsideNote(selection), '不在 tests 规则里、没选的：messages/send.test.ts。是测试的话整组永远跑不到它，该补进 tests 规则；练习脚本、有意排除的不用管。')
  })

  test('layermap 的输出缺字段时读不出来（按版本太旧处理）', () => {
    assert.equal(parseCheck({ files: [], tests: [] }), undefined)
    // 0.1.40 的输出还没有 incomplete
    assert.equal(parseCheck({ files: [], tests: [], unmapped: [], truncated: false }), undefined)
    assert.equal(parseCheck([]), undefined)
    assert.deepEqual(parseCheck(check({})), check({}))
    // 0.1.57 的输出还没有 runBy
    assert.equal(parseCheck({ files: [], tests: [], unmapped: [], incomplete: [], truncated: false }), undefined)
  })

  test('layermap 的输出没有 data（0.1.60 及更早）、data 缺 tests 或 columns、字段缺 users 或 runBy 时读不出来（按版本太旧处理）', () => {
    const base = check({})
    assert.equal(parseCheck({ ...base, data: undefined }), undefined)
    assert.equal(parseCheck({ ...base, data: { columns: [] } }), undefined)
    assert.equal(parseCheck({ ...base, data: { tests: [] } }), undefined)
    assert.equal(parseCheck({ ...base, data: { tests: [], columns: [{ column: 'orders.total', runBy: [] }] } }), undefined)
    assert.equal(parseCheck({ ...base, data: { tests: [], columns: [{ column: 'orders.total', users: [] }] } }), undefined)
    const full = check({ data: { tests: [], columns: [{ column: 'orders.total', users: ['src/report.ts: total f1-5'], runBy: [] }] } })
    assert.deepEqual(parseCheck(full), full)
  })

  test('经数据读写找到的、在整组里的测试也选，排在按调用找到的相关测试后面；已经选上的不重复，整组外的不选', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 't/c.test.ts', status: 'MODIFIED' },
        ],
        tests: [{ path: 't/a.test.ts', rank: 0, why: 'calls a' }],
        data: {
          columns: [],
          tests: [
            { path: 'x/reads.test.ts', why: 'calls readTotal, which reads orders.total' },
            { path: 't/s.test.ts', why: 'calls readTotal, which reads orders.total' },
            { path: 't/c.test.ts', why: 'calls listOrders, which reads orders.paid_at' },
            { path: 't/b.test.ts', why: 'calls listOrders, which reads orders.paid_at' },
          ],
        },
      }),
      () => false,
      suite,
      inRules,
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, ['t/a.test.ts', 't/c.test.ts', 't/s.test.ts', 't/b.test.ts'])
    assert.deepEqual(selection.byData, ['t/s.test.ts', 't/b.test.ts'])
    assert.equal(selection.indirect, 0)
  })

  test('在分支上经数据读写找到的测试另有 3 个名额：按调用找到的用满 8 个时照样再选，按 layermap 给的顺序取，超出的记成留给合并的；默认分支上不限', () => {
    assert.equal(DATA_CAP, 3)
    const calls = named('r', 9)
    const readers = named('d', 5)
    const pick = (...limits: [number?, number?, number?]) =>
      select(
        check({
          files: [{ path: 'src/a.ts', status: 'MODIFIED' }],
          tests: calls.map((path, i) => ({ path, rank: 2, why: `requests "POST /api/r${i}"` })),
          data: { columns: [], tests: readers.map((path, i) => ({ path, why: `calls read${i}, which reads orders.c${i}` })) },
        }),
        () => false,
        new Set([...calls, ...readers]),
        inRules,
        ...limits,
      )
    const branch = pick(NEARBY_RANK, BRANCH_CAP, DATA_CAP)
    assert.ok(branch.kind === 'selected')
    assert.deepEqual(branch.tests, [...calls.slice(0, 8), ...readers.slice(0, 3)])
    assert.deepEqual(branch.byData, readers.slice(0, 3))
    assert.equal(branch.indirect, 3)
    const main = pick()
    assert.ok(main.kind === 'selected')
    assert.deepEqual(main.tests, [...calls, ...readers])
    assert.equal(main.indirect, 0)
  })

  test('在分支上经数据读写找到的测试里，一条理由被超过 3 个测试共用时只留一个代表（layermap 给的第一个），名额凑不满也不拿它们填', () => {
    const shared = named('d-shared', 4)
    const selection = select(
      check({
        files: [{ path: 'src/a.ts', status: 'MODIFIED' }],
        data: {
          columns: [],
          tests: [
            ...shared.map(path => ({ path, why: 'calls createOrder, which reads orders.total' })),
            { path: 't/e-own.test.ts', why: 'calls refund, which reads orders.paid_at' },
          ],
        },
      }),
      () => false,
      new Set([...shared, 't/e-own.test.ts']),
      inRules,
      NEARBY_RANK,
      BRANCH_CAP,
      DATA_CAP,
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.byData, ['t/d-shared-01.test.ts', 't/e-own.test.ts'])
    assert.equal(selection.indirect, 3)
  })

  test('经数据读写选上的测试不用跑得到改动：改动都由按调用找到的测试跑到时，不因此建议跑整组', () => {
    const selection = select(
      check({
        files: [{ path: 'src/a.ts', status: 'MODIFIED' }],
        tests: [{ path: 't/a.test.ts', rank: 0, why: 'calls a' }],
        runBy: { changed: [{ declaration: 'src/a.ts: a f1-3', calls: ['t/a.test.ts'], routes: [] }], truncated: false },
        data: { columns: [], tests: [{ path: 't/b.test.ts', why: 'calls readTotal, which reads orders.total' }] },
      }),
      () => false,
      suite,
      inRules,
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, ['t/a.test.ts', 't/b.test.ts'])
    assert.deepEqual(selection.untested, { changed: [], truncated: false })
    assert.deepEqual(fullReasons(selection), [])
  })

  // 改了 src/a.ts，t/a.test.ts 按调用选上并跑到改动，t/b.test.ts 经数据选上；t/c.test.ts 只是间接导入，在整组里但没选上
  const withColumns = (columns: LayermapCheck['data']['columns']) =>
    select(
      check({
        files: [{ path: 'src/a.ts', status: 'MODIFIED' }],
        tests: [
          { path: 't/a.test.ts', rank: 0, why: 'calls a' },
          { path: 't/c.test.ts', rank: 4, why: 'imports' },
        ],
        runBy: { changed: [{ declaration: 'src/a.ts: a f1-3', calls: ['t/a.test.ts'], routes: [] }], truncated: false },
        data: { columns, tests: [{ path: 't/b.test.ts', why: 'calls refund, which reads orders.paid_at' }] },
      }),
      () => false,
      suite,
      inRules,
    )

  test('改动写的、有代码在读的字段，选出的测试（含经数据选上的）没跑到读它的代码、整组里有测试跑到的，列成没选上的并提示整组会跑；只提示，不建议跑整组', () => {
    const selection = withColumns([
      // 按调用选上的跑到了读者
      { column: 'orders.total', users: ['src/report.ts: total f1-5'], runBy: ['t/a.test.ts', 't/far.test.ts'] },
      // 经数据选上的跑到了读者
      { column: 'orders.paid_at', users: ['src/refund.ts: refund f1-9'], runBy: ['t/b.test.ts'] },
      // 跑到读者的测试在整组里，只是间接导入，没选上
      { column: 'orders.note', users: ['src/print.ts: print f1-4'], runBy: ['t/c.test.ts', 't/far.test.ts'] },
      { column: 'orders.memo', users: ['src/memo.ts: memo f1-2'], runBy: ['t/c.test.ts'] },
    ])
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, ['t/a.test.ts', 't/b.test.ts'])
    assert.deepEqual(selection.unreadData, ['orders.note', 'orders.memo'])
    assert.deepEqual(selection.untestedData, [])
    assert.equal(unreadDataNote(selection), '这次改动写的 orders.note、orders.memo 有代码在读，跑到读它们的代码的测试这次没选上，整组会跑。')
    assert.deepEqual(fullReasons(selection), [])
  })

  test('改动写的、有代码在读的字段，整组里没有测试跑到读它的代码（没有测试跑到，或者跑到的测试都不在整组里）的，列成没测试的并提示；只提示，不建议跑整组', () => {
    const selection = withColumns([
      { column: 'orders.total', users: ['src/report.ts: total f1-5'], runBy: ['t/a.test.ts'] },
      // 没有测试跑到读者
      { column: 'orders.memo', users: ['src/memo.ts: memo f1-2'], runBy: [] },
      // 跑到读者的测试不在整组里
      { column: 'orders.remark', users: ['src/remark.ts: remark f1-3'], runBy: ['t/far.test.ts', 'scripts/try.ts'] },
    ])
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.unreadData, [])
    assert.deepEqual(selection.untestedData, ['orders.memo', 'orders.remark'])
    assert.equal(unreadDataNote(selection), '这次改动写的 orders.memo、orders.remark 有代码在读，读它们的代码没有测试跑到。')
    assert.deepEqual(fullReasons(selection), [])
  })

  test('没选上的和没测试的字段都有时两句都提示，拼成一行，没选上的在前、没测试的在后；没有代码读的字段两种都不算；只提示，不建议跑整组', () => {
    const selection = withColumns([
      { column: 'orders.memo', users: ['src/memo.ts: memo f1-2'], runBy: [] },
      { column: 'orders.note', users: ['src/print.ts: print f1-4'], runBy: ['t/c.test.ts'] },
      // 没有代码读：跑到它的测试没选上、或者没有测试跑到，都不算
      { column: 'orders.audit', users: [], runBy: ['t/c.test.ts'] },
      { column: 'orders.trace', users: [], runBy: [] },
    ])
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.unreadData, ['orders.note'])
    assert.deepEqual(selection.untestedData, ['orders.memo'])
    assert.equal(unreadDataNote(selection), '这次改动写的 orders.note 有代码在读，跑到读它们的代码的测试这次没选上，整组会跑。这次改动写的 orders.memo 有代码在读，读它们的代码没有测试跑到。')
    assert.deepEqual(fullReasons(selection), [])
  })

  test('testpace.json 的 related：改动里匹配上键的路径（删掉的文件也算）把值在整组里找到的测试都选上（值里的排除照算），列在 declared 里；ignore 里的改动匹配上了也不算，没匹配上改动的条目不选', () => {
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 'db/old.sql', status: 'DELETED' },
          { path: 'docs/a.md', status: 'MODIFIED' },
        ],
        tests: [{ path: 't/a.test.ts', rank: 0, why: 'calls a' }],
      }),
      matcher(['docs/**']),
      suite,
      inRules,
      INDIRECT_RANK,
      Infinity,
      Infinity,
      {
        'db/': ['t/*.test.ts', '!t/a.test.ts', '!t/c.test.ts'],
        'docs/**': ['tests/a.test.ts'],
        'lib/**': ['t/c.test.ts'],
      },
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual([...selection.tests].sort(), ['t/a.test.ts', 't/b.test.ts', 't/s.test.ts'])
    assert.deepEqual([...selection.declared].sort(), ['t/b.test.ts', 't/s.test.ts'])
    assert.deepEqual(selection.staleRelated, [])
  })

  test('在分支上 related 写明的测试和这次改到的测试一样都跑，不占 8 个名额：其余相关的照样按远近再取 8 个，超出的记成留给合并的', () => {
    const many = named('r', 10)
    const written = named('d', 3)
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: 'migrations/002.sql', status: 'ADDED' },
        ],
        tests: many.map((path, i) => ({ path, rank: 2, why: `requests "POST /api/r${i}"` })),
      }),
      () => false,
      new Set([...many, ...written]),
      inRules,
      NEARBY_RANK,
      BRANCH_CAP,
      DATA_CAP,
      { 'migrations/': ['t/d-*.test.ts'] },
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual([...selection.tests].sort(), [...written, ...many.slice(0, 8)])
    assert.deepEqual([...selection.declared].sort(), written)
    assert.equal(selection.indirect, 2)
  })

  test('地图跟不到的文件被 related 里有效的条目（值在整组里找得到测试）匹配上的，不算选测靠不住；没被匹配上的照旧建议跑整组', () => {
    const pick = (files: LayermapCheck['files'], unmapped: LayermapCheck['unmapped']) =>
      select(check({ files, tests: [{ path: 't/a.test.ts', rank: 0, why: 'calls a' }], unmapped }), () => false, suite, inRules, INDIRECT_RANK, Infinity, Infinity, {
        'db/': ['t/b.test.ts'],
      })
    const migration = { path: 'db/migrations/001.sql', kind: 'SQL' }
    const covered = pick(
      [
        { path: 'src/a.ts', status: 'MODIFIED' },
        { path: migration.path, status: 'ADDED' },
      ],
      [migration],
    )
    assert.ok(covered.kind === 'selected')
    assert.deepEqual(covered.unmapped, [])
    assert.deepEqual(fullReasons(covered), [])
    assert.equal(staleRelatedNote(covered), undefined)

    const deploy = { path: 'scripts/deploy.sh', kind: 'shell script' }
    const partly = pick(
      [
        { path: 'src/a.ts', status: 'MODIFIED' },
        { path: migration.path, status: 'ADDED' },
        { path: deploy.path, status: 'MODIFIED' },
      ],
      [migration, deploy],
    )
    assert.ok(partly.kind === 'selected')
    assert.deepEqual(partly.unmapped, [deploy])
    assert.deepEqual(fullReasons(partly), ['改了 scripts/deploy.sh（shell script），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace.json 的 related 里写明）'])
  })

  test('related 的条目匹配上了改动、值在整组里一个测试都没找到：列进 staleRelated 并提示，它管的地图跟不到的文件照样算靠不住；没匹配上改动的条目不提示', () => {
    const migration = { path: 'db/migrations/001.sql', kind: 'SQL' }
    const selection = select(
      check({
        files: [
          { path: 'src/a.ts', status: 'MODIFIED' },
          { path: migration.path, status: 'ADDED' },
        ],
        tests: [{ path: 't/a.test.ts', rank: 0, why: 'calls a' }],
        unmapped: [migration],
      }),
      () => false,
      suite,
      inRules,
      INDIRECT_RANK,
      Infinity,
      Infinity,
      {
        // 测试挪走了：规则在整组里找不到文件
        'db/': ['t/db/*.test.ts'],
        // 没匹配上这次的改动
        'lib/': ['t/gone.test.ts'],
      },
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, ['t/a.test.ts'])
    assert.deepEqual(selection.declared, [])
    assert.deepEqual(selection.staleRelated, ['db/'])
    assert.equal(
      staleRelatedNote(selection),
      'testpace.json 的 related 里 "db/" 匹配上了这次的改动，写的测试在整组里一个都没找到（改名、挪走了，或不在 tests 规则里）：照现在的测试改过来。',
    )
    assert.deepEqual(selection.unmapped, [migration])
    assert.deepEqual(fullReasons(selection), ['改了 db/migrations/001.sql（SQL），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace.json 的 related 里写明）'])
  })

  test('没选出测试时没选上的和没测试的字段都不提示，选测结果里照样列出', () => {
    const selection = select(
      check({
        files: [{ path: 'src/a.ts', status: 'MODIFIED' }],
        data: {
          columns: [
            { column: 'orders.note', users: ['src/print.ts: print f1-4'], runBy: ['t/c.test.ts'] },
            { column: 'orders.memo', users: ['src/memo.ts: memo f1-2'], runBy: [] },
          ],
          tests: [],
        },
      }),
      () => false,
      suite,
      inRules,
    )
    assert.ok(selection.kind === 'selected')
    assert.deepEqual(selection.tests, [])
    assert.deepEqual(selection.unreadData, ['orders.note'])
    assert.deepEqual(selection.untestedData, ['orders.memo'])
    assert.equal(unreadDataNote(selection), undefined)
  })
})

const FORMAT_CHANGE = check({
  files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
  tests: [
    { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
    { path: 'tests/price.test.mjs', rank: 4, why: 'imports indirectly' },
  ],
})

describe('testpace focused', () => {
  test('跑 fast，再只跑选出的测试文件，两次都记下来', () => {
    const repo = sampleRepo()
    writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan(amount) {\n  return `¥${amount.toFixed(2)}`\n}\n// 改过\n')
    const layermap = fakeLayermap(FORMAT_CHANGE)
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^fast 通过 · 用时 \d+秒\n相关测试 1 个（对比 [0-9a-f]{10}；另有 1 个只是间接导入改动，没选）：\n {2}tests\/format\.test\.mjs\n相关测试通过 · 用时 \d+秒\n$/)
    const [fast, files] = runs(repo)
    assert.equal(fast!.kind, 'fast')
    assert.equal(files!.kind, 'files')
    assert.deepEqual(files!.files, ['tests/format.test.mjs'])
    assert.match(readFileSync(files!.log as string, 'utf8'), /^# tests 1$/m, '只跑了选出的那个文件')
    // 在默认分支上，对比的就是 HEAD
    const head = sh(repo, 'git rev-parse HEAD').trim()
    assert.deepEqual(layermap.calls(), [['check', '--json', '--base', head]])
  })

  test('经数据读写选上的测试跟在相关测试后面一起跑，"相关测试"一行说其中几个跑到读这次写入的数据的代码；选出的测试没跑到读某个字段的代码时，没选上的和没测试的在同一行提示，退出码 0', () => {
    const repo = sampleRepo()
    writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan(amount) {\n  return `¥${amount.toFixed(2)}`\n}\n// 改过\n')
    // 整组里有、这次没选上的测试
    writeFileSync(join(repo, 'tests', 'report.test.mjs'), "import { test } from 'node:test'\ntest('report', () => {})\n")
    const layermap = fakeLayermap(
      check({
        files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
        tests: [{ path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' }],
        data: {
          columns: [
            { column: 'orders.total', users: ['src/report.mjs: total f1-5'], runBy: ['tests/report.test.mjs'] },
            { column: 'orders.memo', users: ['src/memo.mjs: memo f1-2'], runBy: [] },
          ],
          tests: [{ path: 'tests/price.test.mjs', why: 'calls price, which reads orders.total' }],
        },
      }),
    )
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 0, r.out)
    assert.match(
      r.out,
      /^fast 通过 · 用时 \d+秒\n相关测试 2 个（对比 [0-9a-f]{10}，其中 1 个跑到读这次写入的数据的代码）：\n {2}tests\/format\.test\.mjs\n {2}tests\/price\.test\.mjs\n相关测试通过 · 用时 \d+秒\n这次改动写的 orders\.total 有代码在读，跑到读它们的代码的测试这次没选上，整组会跑。这次改动写的 orders\.memo 有代码在读，读它们的代码没有测试跑到。\n$/,
    )
    assert.deepEqual(runs(repo).at(-1)!.files, ['tests/format.test.mjs', 'tests/price.test.mjs'])
  })

  // 改了 src/format.mjs 和一个迁移（地图跟不到）；tests/format.test.mjs 按调用选上，dataTests 是经数据读写找到的
  const migrationChange = (dataTests: LayermapCheck['data']['tests'] = []): LayermapCheck =>
    check({
      files: [
        { path: 'src/format.mjs', status: 'MODIFIED' },
        { path: 'db/migrations/001.sql', status: 'ADDED' },
      ],
      tests: [{ path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' }],
      unmapped: [{ path: 'db/migrations/001.sql', kind: 'SQL' }],
      data: { columns: [], tests: dataTests },
    })

  test('改动匹配上 testpace.json 的 related：写明的测试一起跑，"相关测试"一行说其中几个是 related 写明的，和经数据读写选上的用"、"连起来；有写明的测试管着的地图跟不到的文件不再建议跑整组，退出码 0', () => {
    const repo = sampleRepo()
    writeFileSync(join(repo, 'tests', 'report.test.mjs'), "import { test } from 'node:test'\ntest('report', () => {})\n")
    setConfig(repo, { related: { 'db/': ['tests/price.test.mjs'] } })
    const layermap = fakeLayermap(migrationChange([{ path: 'tests/report.test.mjs', why: 'calls report, which reads orders.total' }]))
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 0, r.out)
    assert.match(
      r.out,
      /^fast 通过 · 用时 \d+秒\n相关测试 3 个（对比 [0-9a-f]{10}，其中 1 个是 testpace\.json 的 related 写明的、1 个跑到读这次写入的数据的代码）：\n {2}tests\/format\.test\.mjs\n {2}tests\/price\.test\.mjs\n {2}tests\/report\.test\.mjs\n相关测试通过 · 用时 \d+秒\n$/,
    )
    assert.deepEqual([...(runs(repo).at(-1)!.files as string[])].sort(), ['tests/format.test.mjs', 'tests/price.test.mjs', 'tests/report.test.mjs'])
  })

  test('related 的条目匹配上了改动、写的测试在整组里一个都没找到：提示照现在的测试改过来，它管的地图跟不到的文件照样建议跑整组', () => {
    const repo = sampleRepo()
    setConfig(repo, { related: { 'db/': ['tests/db/*.test.mjs'] } })
    const r = testpace(repo, ['focused'], fakeLayermap(migrationChange()).env)
    assert.equal(r.code, 4, r.out)
    assert.match(
      r.out,
      /相关测试 1 个（对比 [0-9a-f]{10}）：\n {2}tests\/format\.test\.mjs\n相关测试通过 · 用时 \d+秒\ntestpace\.json 的 related 里 "db\/" 匹配上了这次的改动，写的测试在整组里一个都没找到（改名、挪走了，或不在 tests 规则里）：照现在的测试改过来。\n建议跑整组（testpace full）：改了 db\/migrations\/001\.sql（SQL），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace\.json 的 related 里写明）。\n$/,
    )
  })

  test('在工作分支上对比和默认分支的分叉点，分支上已提交的改动也算', () => {
    const repo = sampleRepo()
    const fork = sh(repo, 'git rev-parse HEAD').trim()
    sh(repo, 'git checkout -qb feature')
    writeFileSync(join(repo, 'src', 'extra.mjs'), 'export const x = 1\n')
    commit(repo, 'extra')
    const layermap = fakeLayermap(FORMAT_CHANGE)
    assert.equal(testpace(repo, ['focused'], layermap.env).code, 0)
    assert.deepEqual(layermap.calls()[0], ['check', '--json', '--base', fork])
    testpace(repo, ['focused', '--base', 'HEAD~1'], layermap.env)
    assert.deepEqual(layermap.calls()[1], ['check', '--json', '--base', 'HEAD~1'])
  })

  test('相关测试失败时给出节选，退出码 1', () => {
    const repo = sampleRepo()
    writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan(amount) {\n  return `¥${amount}`\n}\n')
    const r = testpace(repo, ['focused'], fakeLayermap(FORMAT_CHANGE).env)
    assert.equal(r.code, 1)
    assert.match(r.out, /相关测试失败（退出码 1）· 用时 \d+秒\n--- 输出节选 ---\n/)
    assert.match(r.out, /not ok 1 - yuan shows two decimals/)
  })

  test('fast 失败时不再跑测试', () => {
    const repo = sampleRepo()
    writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan( {\n')
    const r = testpace(repo, ['focused'], fakeLayermap(FORMAT_CHANGE).env)
    assert.equal(r.code, 1)
    assert.match(r.out, /^fast 失败（退出码 1）/)
    assert.deepEqual(runs(repo).map(run => run.kind), ['fast'])
  })

  test('改了地图跟不到的文件：跑完选出的测试，再建议跑整组，退出码 4', () => {
    const repo = sampleRepo()
    const layermap = fakeLayermap({ ...FORMAT_CHANGE, unmapped: [{ path: 'package.json', kind: 'build or dependency file' }] })
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n建议跑整组（testpace full）：改了 package\.json（build or dependency file），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace\.json 的 related 里写明）。\n$/)
  })

  test('选出的测试跑不到某处改动：跑完选出的测试，再建议跑整组，退出码 4', () => {
    const repo = sampleRepo()
    const layermap = fakeLayermap({ ...FORMAT_CHANGE, runBy: { changed: [{ declaration: 'src/format.mjs: yuan f1-3', calls: [], routes: [] }], truncated: false } })
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n建议跑整组（testpace full）：选出的测试跑不到 src\/format\.mjs: yuan f1-3。\n$/)
  })

  test('每处改动看选出的测试在不在它的 calls 或 routes 里：只经请求路由跑到的算跑到，只有没选上的测试跑到的算跑不到', () => {
    const repo = sampleRepo()
    // tests/format.test.mjs 选上了；tests/price.test.mjs 只是间接导入（rank 4），没选
    const byFormat = [
      { declaration: 'src/format.mjs: yuan f1-3', calls: ['tests/format.test.mjs'], routes: [] },
      { declaration: 'src/format.mjs: cents f5-7', calls: [], routes: ['tests/format.test.mjs'] },
    ]
    const covered = testpace(repo, ['focused'], fakeLayermap({ ...FORMAT_CHANGE, runBy: { changed: byFormat, truncated: false } }).env)
    assert.equal(covered.code, 0, covered.out)
    assert.match(covered.out, /相关测试通过 · 用时 \d+秒\n$/)

    const byPrice = { declaration: 'src/format.mjs: round f9-11', calls: ['tests/price.test.mjs'], routes: [] }
    const r = testpace(repo, ['focused'], fakeLayermap({ ...FORMAT_CHANGE, runBy: { changed: [...byFormat, byPrice], truncated: false } }).env)
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n建议跑整组（testpace full）：选出的测试跑不到 src\/format\.mjs: round f9-11。\n$/)
  })

  test('在分支上按分支选出的测试核对：只有没选上的同目录测试跑到的改动算跑不到，只提示选测不可靠，退出码 0；默认分支上同一份结果都跑得到', () => {
    const nearby = check({
      files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
      tests: [
        { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
        { path: 'tests/price.test.mjs', rank: 3, why: 'same directory' },
      ],
      runBy: {
        changed: [
          { declaration: 'src/format.mjs: yuan f1-3', calls: ['tests/format.test.mjs'], routes: [] },
          { declaration: 'src/format.mjs: cents f5-7', calls: ['tests/price.test.mjs'], routes: [] },
        ],
        truncated: false,
      },
    })
    const repo = sampleRepo()
    const onMain = testpace(repo, ['focused'], fakeLayermap(nearby).env)
    assert.equal(onMain.code, 0, onMain.out)
    assert.match(onMain.out, /相关测试 2 个[\s\S]*相关测试通过 · 用时 \d+秒\n$/)

    sh(repo, 'git checkout -qb feature')
    const r = testpace(repo, ['focused'], fakeLayermap(nearby).env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n这次选测不完全可靠：选出的测试跑不到 src\/format\.mjs: cents f5-7。在分支上不用现在跑整组，合回 main 时的整组会覆盖。\n$/)
  })

  test('layermap 追踪到上限就停了（runBy.truncated）只在有跑不到的改动时说：选出的测试都跑得到时不提，也不因此建议整组', () => {
    const repo = sampleRepo()
    const yuan = (calls: string[]) => ({ ...FORMAT_CHANGE, runBy: { changed: [{ declaration: 'src/format.mjs: yuan f1-3', calls, routes: [] }], truncated: true } })
    const covered = testpace(repo, ['focused'], fakeLayermap(yuan(['tests/format.test.mjs'])).env)
    assert.equal(covered.code, 0, covered.out)
    assert.match(covered.out, /相关测试通过 · 用时 \d+秒\n$/)

    const r = testpace(repo, ['focused'], fakeLayermap(yuan([])).env)
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n建议跑整组（testpace full）：选出的测试跑不到 src\/format\.mjs: yuan f1-3；确认选出的测试跑不跑得到改动时，layermap 追踪到上限就停了。\n$/)
  })

  test('layermap 的输出没有 runBy（0.1.57 及更早）时按版本太旧：不跑相关测试，说要升到最低版本以上，建议跑整组', () => {
    const repo = sampleRepo()
    // runBy 为 undefined 的字段写进 JSON 时去掉，输出里就没有 runBy
    const old = { ...FORMAT_CHANGE, runBy: undefined } as unknown as LayermapCheck
    const r = testpace(repo, ['focused'], fakeLayermap(old).env)
    assert.equal(r.code, 4, r.out)
    assert.ok(r.out.startsWith(`fast 通过`), r.out)
    assert.ok(r.out.includes(`\n建议跑整组（testpace full）：layermap 版本太旧，要 ${LAYERMAP_MINIMUM} 以上：`), r.out)
    assert.doesNotMatch(r.out, /相关测试/)
    assert.deepEqual(runs(repo).map(run => run.kind), ['fast'])
  })

  test('testpace.json 固定了 LayerMap 版本、layermap 说跑的不是这一版或没说版本（旧启动器）：不跑相关测试，说启动器太旧，建议跑整组；说的是这一版时照常选测', () => {
    const repo = sampleRepo()
    setConfig(repo, { layermap: '0.1.62' })
    commit(repo, '固定 LayerMap')
    writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan(amount) {\n  return `¥${amount.toFixed(2)}`\n}\n// 改过\n')
    const ranBy = (version: string): LayermapCheck => ({ layermap: { version, analyzer: 'typescript', schema: 1 }, ...FORMAT_CHANGE }) as LayermapCheck

    const unsaid = testpace(repo, ['focused'], fakeLayermap(FORMAT_CHANGE).env)
    assert.equal(unsaid.code, 4, unsaid.out)
    assert.ok(unsaid.out.includes('\n建议跑整组（testpace full）：testpace.json 固定用 LayerMap 0.1.62，跑的却是没说版本的旧版：layermap 命令的启动器太旧，不认固定的版本。'), unsaid.out)
    assert.doesNotMatch(unsaid.out, /相关测试/)

    const other = testpace(repo, ['focused'], fakeLayermap(ranBy('0.1.61')).env)
    assert.equal(other.code, 4, other.out)
    assert.ok(other.out.includes('\n建议跑整组（testpace full）：testpace.json 固定用 LayerMap 0.1.62，跑的却是 0.1.61：layermap 命令的启动器太旧'), other.out)
    assert.doesNotMatch(other.out, /相关测试/)
    assert.deepEqual(runs(repo).map(run => run.kind), ['fast', 'fast'])

    const same = testpace(repo, ['focused'], fakeLayermap(ranBy('0.1.62')).env)
    assert.equal(same.code, 0, same.out)
    assert.match(same.out, /相关测试 1 个[^\n]*\n {2}tests\/format\.test\.mjs\n相关测试通过/)
  })

  test('有意偏严：这次改到的、在 tests 规则里但不按惯例命名的测试，layermap 不当相关测试、runBy 里没有它，它跑到的改动也算跑不到，在默认分支上建议跑整组', () => {
    const repo = sampleRepo()
    setConfig(repo, { tests: ['tests/**/*.test.mjs', 'checks/*.check.mjs'] })
    commit(repo, '配置')
    mkdirSync(join(repo, 'checks'))
    writeFileSync(
      join(repo, 'checks', 'yuan.check.mjs'),
      "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { yuan } from '../src/format.mjs'\n\ntest('yuan keeps two decimals', () => {\n  assert.equal(yuan(1), '¥1.00')\n})\n",
    )
    // layermap 认不出 checks/yuan.check.mjs 是测试：相关测试里没有它，runBy 也不列它
    const layermap = fakeLayermap(check({
      files: [
        { path: 'src/format.mjs', status: 'MODIFIED' },
        { path: 'checks/yuan.check.mjs', status: 'ADDED' },
      ],
      runBy: { changed: [{ declaration: 'src/format.mjs: yuan f1-3', calls: [], routes: [] }], truncated: false },
    }))
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /相关测试 1 个（对比 [0-9a-f]{10}）：\n {2}checks\/yuan\.check\.mjs\n相关测试通过 · 用时 \d+秒\n建议跑整组（testpace full）：选出的测试跑不到 src\/format\.mjs: yuan f1-3。\n$/)
    assert.deepEqual(runs(repo).at(-1)!.files, ['checks/yuan.check.mjs'])
    assert.equal(layermap.calls().length, 1, '不为认不出的测试再调一次 layermap')
  })

  test('没有 layermap 或它出错时不跑测试，建议跑整组', () => {
    const repo = sampleRepo()
    // 只留 node 和系统命令的 PATH：没有 layermap
    const node = sh(repo, 'dirname "$(command -v node)"').trim()
    const noLayermap = testpace(repo, ['focused'], { ...ENV, PATH: `${node}:/usr/bin:/bin` })
    assert.equal(noLayermap.code, 4, noLayermap.out)
    assert.match(noLayermap.out, /^fast 通过 · 用时 \d+秒\n建议跑整组（testpace full）：找不到 layermap 命令，没法按改动选测试。\n装上 layermap 插件并开新会话（Codex 和终端里还要跑一次 npx layermap setup command，在 ~\/\.local\/bin 放上 layermap 命令），focused 就会只跑和改动相关的测试。\n$/)

    const failing = fakeLayermap(FORMAT_CHANGE)
    const r = testpace(repo, ['focused'], { ...failing.env, FAKE_LAYERMAP_FAIL: '1' })
    assert.equal(r.code, 4)
    assert.match(r.out, /layermap 出错了：layermap: map build failed/)
    // 装了但出错：不提示去装
    assert.doesNotMatch(r.out, /装上 layermap 插件/)
  })

  test('在分支上只跑直接相关的测试：同目录那一档不跑，说明留给合并时的整组；在默认分支上照旧跑', () => {
    const nearby = check({
      files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
      tests: [
        { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
        { path: 'tests/price.test.mjs', rank: 3, why: 'same directory' },
      ],
    })
    const repo = sampleRepo()
    const onMain = testpace(repo, ['focused'], fakeLayermap(nearby).env)
    assert.equal(onMain.code, 0, onMain.out)
    assert.match(onMain.out, /相关测试 2 个/)

    sh(repo, 'git checkout -qb feature')
    const r = testpace(repo, ['focused'], fakeLayermap(nearby).env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /相关测试 1 个（对比 [0-9a-f]{10}；另有 1 个相关的留给合并时的整组）：\n {2}tests\/format\.test\.mjs\n相关测试通过/)
    assert.deepEqual(runs(repo).at(-1)!.files, ['tests/format.test.mjs'])
  })

  test('在分支上选测靠不住时不建议现在跑整组，退出码 0；合并时的整组会覆盖', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feature')
    const layermap = fakeLayermap({ ...FORMAT_CHANGE, unmapped: [{ path: 'package.json', kind: 'build or dependency file' }] })
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /相关测试通过 · 用时 \d+秒\n这次选测不完全可靠：改了 package\.json（build or dependency file），地图跟不到它们影响哪些测试（有测试管着它们的，在 testpace\.json 的 related 里写明）。在分支上不用现在跑整组，合回 main 时的整组会覆盖。\n$/)
    assert.doesNotMatch(r.out, /建议跑整组/)

    // 分离的 HEAD 也不在默认分支上
    sh(repo, 'git checkout -q --detach')
    const node = sh(repo, 'dirname "$(command -v node)"').trim()
    const noLayermap = testpace(repo, ['focused'], { ...ENV, PATH: `${node}:/usr/bin:/bin` })
    assert.equal(noLayermap.code, 0, noLayermap.out)
    assert.match(noLayermap.out, /这次选测不完全可靠：找不到 layermap 命令，没法按改动选测试。在分支上不用现在跑整组，合回 main 时的整组会覆盖。\n装上 layermap 插件/)
  })

  test('status 说明有没有 layermap', () => {
    const repo = sampleRepo()
    const node = sh(repo, 'dirname "$(command -v node)"').trim()
    const missing = testpace(repo, ['status'], { ...ENV, PATH: `${node}:/usr/bin:/bin` })
    assert.match(missing.out, /\nlayermap：找不到，focused 没法按改动选测试，每次都会建议跑整组。装上 layermap 插件并开新会话（Codex 和终端里还要跑一次 npx layermap setup command，在 ~\/\.local\/bin 放上 layermap 命令），focused 就会只跑和改动相关的测试。\n$/)
    const found = testpace(repo, ['status'], fakeLayermap(FORMAT_CHANGE).env)
    assert.match(found.out, /\nlayermap：找到\n$/)
  })

  test('多余的参数报用法错误', () => {
    const repo = sampleRepo()
    assert.equal(testpace(repo, ['focused', 'extra']).code, 2)
    assert.equal(testpace(repo, ['focused', '--base']).code, 2)
    assert.equal(testpace(repo, ['focused', '--base', 'HEAD', 'x']).code, 2)
  })

  test('只交给 files 规则里的测试；规则外的说一句没选', () => {
    const repo = sampleRepo()
    mkdirSync(join(repo, 'scratch'))
    writeFileSync(join(repo, 'scratch', 'try.test.mjs'), "throw new Error('不该跑')\n")
    const layermap = fakeLayermap(check({
      files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
      tests: [
        { path: 'scratch/try.test.mjs', rank: 0, why: 'calls yuan' },
        { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
      ],
    }))
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /相关测试 1 个（对比 [0-9a-f]{10}）：\n {2}tests\/format\.test\.mjs\n/)
    assert.match(r.out, /\n不在 tests 规则里、没选的：scratch\/try\.test\.mjs。是测试的话整组永远跑不到它，该补进 tests 规则/)
    assert.deepEqual(runs(repo).at(-1)!.files, ['tests/format.test.mjs'])

    // 核对跑不跑得到改动也只算规则里的：只有规则外的测试跑到的改动，算选出的测试跑不到
    const onlyOutside = fakeLayermap(check({
      files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
      tests: [
        { path: 'scratch/try.test.mjs', rank: 0, why: 'calls yuan' },
        { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
      ],
      runBy: { changed: [{ declaration: 'src/format.mjs: yuan f1-3', calls: ['scratch/try.test.mjs'], routes: [] }], truncated: false },
    }))
    const checked = testpace(repo, ['focused'], onlyOutside.env)
    assert.equal(checked.code, 4, checked.out)
    assert.match(checked.out, /建议跑整组（testpace full）：选出的测试跑不到 src\/format\.mjs: yuan f1-3。/)
  })

  test('只改了规则外的测试时说明不用跑测试，点出是哪个（规则可能漏了它）', () => {
    const repo = sampleRepo()
    const r = testpace(repo, ['focused'], fakeLayermap(check({
      files: [{ path: 'scratch/try.test.mjs', status: 'ADDED' }],
      tests: [{ path: 'scratch/try.test.mjs', rank: 1, why: 'changed in this diff' }],
    })).env)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /改动里没有整组要跑的东西（只有 ignore 里的路径、tests 规则外或删掉的测试），不用跑测试。\n不在 tests 规则里、没选的：scratch\/try\.test\.mjs。.+\n$/)
    assert.deepEqual(runs(repo).map(run => run.kind), ['fast'])
  })

  test('tests 规则写坏了时不跑，说明原因', () => {
    const repo = sampleRepo()
    const config = JSON.parse(readFileSync(join(repo, 'testpace.json'), 'utf8'))
    delete config.tests
    writeFileSync(join(repo, 'testpace.json'), JSON.stringify(config))
    const r = testpace(repo, ['focused'], fakeLayermap(FORMAT_CHANGE).env)
    assert.equal(r.code, 2, r.out)
    assert.match(r.out, /没法跑 focused：缺少 "tests"/)
  })

  test('只改了 ignore 路径时说明不用跑测试', () => {
    const repo = sampleRepo()
    const r = testpace(repo, ['focused'], fakeLayermap(check({ files: [{ path: 'docs/README.md', status: 'MODIFIED' }] })).env)
    assert.equal(r.code, 0)
    assert.match(r.out, /改动只涉及 ignore 里的路径，不用跑测试。\n$/)
  })
})

describe('testpace files', () => {
  test('跑给定的测试文件并记录，失败时给节选', () => {
    const repo = sampleRepo()
    const ok = testpace(repo, ['files', 'tests/price.test.mjs'])
    assert.equal(ok.code, 0, ok.out)
    assert.match(ok.out, /^1 个测试文件通过 · 用时 \d+秒\n$/)
    const missing = testpace(repo, ['files', 'tests/nope.test.mjs'])
    assert.equal(missing.code, 1)
    assert.match(missing.out, /^1 个测试文件失败（退出码 2）/)
    assert.match(missing.out, /测试文件不存在：tests\/nope\.test\.mjs/)
    assert.deepEqual(runs(repo).map(run => [run.kind, run.result, run.files]), [
      ['files', 'pass', ['tests/price.test.mjs']],
      ['files', 'fail', ['tests/nope.test.mjs']],
    ])
    assert.equal(testpace(repo, ['files']).code, 2)
  })
})

/** 示例项目，files 换成 command（在默认分支上提交，是项目本来就这样配）。 */
const withFiles = (command: string): string => {
  const repo = sampleRepo()
  setConfig(repo, { files: command })
  commit(repo, '配置')
  return repo
}
/** 只有路径里带 format 的经 testpace run 跑（交回结果），别的去掉行号直接 node --test 跑（不交）。 */
const ONLY_FORMAT = 'f() { for t; do case "$t" in *format*) testpace run node-test "$t" ;; *) node --test "${t%%:*}" ;; esac || return 1; done; }; f'
/** 分批跑，一批没过后面的就不跑。 */
const BATCHES = 'f() { for t; do testpace run node-test "$t" || return 1; done; }; f'
/** 弄坏 format：tests/format.test.mjs 第 5 行的测试没过。 */
const breakFormat = (repo: string): void => writeFileSync(join(repo, 'src', 'format.mjs'), 'export function yuan(amount) {\n  return `¥${amount}`\n}\n')

describe('files、focused 跑完核对：交给 files 的每个测试文件都交回了结果', () => {
  const HOW = /经 testpace run 跑（它会交回结果）；别的跑法自己往环境变量 TESTPACE_RESULTS 给的文件里/

  test('files 命令通过、有测试文件一条结果都没交回：这次算没过，点名这些文件（相对仓库根目录），说怎么交结果，记录里有 notRun', () => {
    const repo = withFiles(ONLY_FORMAT)
    const r = testpace(join(repo, 'tests'), ['files', 'format.test.mjs', 'price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^2 个测试文件没通过：命令通过了，跑完核对出有测试文件没跑到（见下）· 用时 \d+秒\n完整日志：/)
    assert.match(r.out, /交给 files 命令（.+）的测试文件里，这些一条结果都没交回：tests\/price\.test\.mjs。/)
    assert.match(r.out, HOW)
    assert.doesNotMatch(r.out, /format\.test\.mjs。|输出节选/)
    const record = runs(repo).at(-1)!
    assert.deepEqual([record.exitCode, record.result, record.notRun], [0, 'fail', ['tests/price.test.mjs']])
  })

  test('按 文件:行号 给的，按那个文件算有没有交回结果', () => {
    const repo = withFiles(ONLY_FORMAT)
    const r = testpace(repo, ['files', 'tests/format.test.mjs:5', 'tests/price.test.mjs:9'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^2 处测试没通过：命令通过了/)
    assert.match(r.out, /这些一条结果都没交回：tests\/price\.test\.mjs。/)
    assert.deepEqual(runs(repo).at(-1)!.notRun, ['tests/price.test.mjs'])
  })

  test('files 命令通过、一个结果都没交回：这次算没过，说一个测试结果都没交回', () => {
    const repo = withFiles('node --test')
    const r = testpace(repo, ['files', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^1 个测试文件没通过：命令通过了，跑完核对出有测试文件没跑到（见下）/)
    assert.match(r.out, /\nfiles 命令（node --test）跑完，一个测试结果都没交回，核对不了跑到了哪些测试。/)
    assert.match(r.out, HOW)
    const record = runs(repo).at(-1)!
    assert.deepEqual([record.exitCode, record.result, record.notRun], [0, 'fail', ['tests/price.test.mjs']])
  })

  test('files 命令没过、有的文件交回了结果有的没有（分批跑，一批没过后面的不跑）：照常算没过，另外点名没交回的', () => {
    const repo = withFiles(BATCHES)
    breakFormat(repo)
    const r = testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^2 个测试文件失败（退出码 1）· 用时 \d+秒\n--- 输出节选 ---\n/)
    assert.match(r.out, /\n交给 files 命令（.+）的测试文件里，这些一条结果都没交回：tests\/price\.test\.mjs。这次没验证到它们：上面的输出没说原因的，多半是跑到一半停了（比如分批跑，一批没过后面的就不跑）。\n/)
    const record = runs(repo).at(-1)!
    assert.equal(record.result, 'fail')
    assert.deepEqual(record.notRun, ['tests/price.test.mjs'])
    assert.deepEqual((record.failed as Array<{ file: string }>).map(test => test.file), ['tests/format.test.mjs'])
  })

  test('files 命令没过、一个结果都没交回：不加没交回结果的提示', () => {
    const repo = withFiles('node --test')
    breakFormat(repo)
    const r = testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^2 个测试文件失败（退出码 1）/)
    assert.doesNotMatch(r.out, /没交回|命令通过了/)
  })

  test('focused 跑相关测试：files 命令通过、有选出的文件没交回结果，相关测试算没过，点名这些文件', () => {
    const repo = withFiles(ONLY_FORMAT)
    const layermap = fakeLayermap(check({
      files: [{ path: 'src/format.mjs', status: 'MODIFIED' }],
      tests: [
        { path: 'tests/format.test.mjs', rank: 0, why: 'calls yuan' },
        { path: 'tests/price.test.mjs', rank: 0, why: 'calls yuan' },
      ],
    }))
    const r = testpace(repo, ['focused'], layermap.env)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /\n相关测试没通过：命令通过了，跑完核对出有测试文件没跑到（见下）· 用时 \d+秒\n完整日志：.+\n交给 files 命令（.+）的测试文件里，这些一条结果都没交回：tests\/price\.test\.mjs。/)
    assert.doesNotMatch(r.out, /相关测试通过/)
    const record = runs(repo).at(-1)!
    assert.deepEqual([record.kind, record.exitCode, record.result, record.notRun], ['files', 0, 'fail', ['tests/price.test.mjs']])
  })
})

describe('files 没过时记下没验证到的测试，testpace files --unverified 一起补跑', () => {
  /** 记录里这次没验证到的测试。 */
  const unverified = (repo: string): unknown => runs(repo).at(-1)!.unverified

  test('命令没过、有结果交回：记下没过的测试（文件:行号）和一条结果都没交回的文件', () => {
    const repo = withFiles(BATCHES)
    breakFormat(repo)
    assert.equal(testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs']).code, 1)
    assert.deepEqual(unverified(repo), ['tests/format.test.mjs:5', 'tests/price.test.mjs'])
  })

  test('没过的测试没有行号的记文件；只有没过的、没有别的没验证到的，不提 --unverified', () => {
    // 示例项目自己的 files 交回结果时不带行号
    const repo = sampleRepo()
    breakFormat(repo)
    const r = testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(unverified(repo), ['tests/format.test.mjs'])
    assert.doesNotMatch(r.out, /--unverified/)
  })

  test('同名分不清的没过测试：记它所在的整个文件，不再单列这个文件里别的没过的测试', () => {
    const repo = withFiles('testpace run node-test')
    writeFileSync(
      join(repo, 'tests', 'twins.test.mjs'),
      "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('同名', () => {})\ntest('同名', () => assert.equal(1, 2))\ntest('另一个', () => assert.equal(1, 2))\n",
    )
    assert.equal(testpace(repo, ['files', 'tests/twins.test.mjs', 'tests/price.test.mjs']).code, 1)
    assert.deepEqual(runs(repo).at(-1)!.failed, [{ file: 'tests/twins.test.mjs', line: 5, name: '另一个' }])
    assert.deepEqual(unverified(repo), ['tests/twins.test.mjs'])
  })

  test('命令没过、一个结果都没交回（多半是命令自己没起来）：不记没验证到的测试，不提 --unverified', () => {
    const repo = withFiles('node --test')
    breakFormat(repo)
    const r = testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.equal(unverified(repo), undefined)
    assert.doesNotMatch(r.out, /--unverified/)
  })

  test('命令通过的不记：都过了的，命令通过、跑完核对出有文件没交回结果的', () => {
    const passed = sampleRepo()
    assert.equal(testpace(passed, ['files', 'tests/price.test.mjs']).code, 0)
    assert.equal(unverified(passed), undefined)
    const silent = withFiles(ONLY_FORMAT)
    const r = testpace(silent, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    assert.deepEqual(runs(silent).at(-1)!.notRun, ['tests/price.test.mjs'])
    assert.equal(unverified(silent), undefined)
  })

  /** 分批跑的项目：format 没过、price 没轮到，停下；返回那次运行的编号，format 已修好。 */
  const stopped = (): { repo: string; id: string } => {
    const repo = withFiles(BATCHES)
    breakFormat(repo)
    const r = testpace(repo, ['files', 'tests/format.test.mjs', 'tests/price.test.mjs'])
    assert.equal(r.code, 1, r.out)
    const id = String(runs(repo).at(-1)!.id)
    assert.ok(r.out.includes(`testpace files --unverified ${id}`), r.out)
    sh(repo, 'git checkout -- src/format.mjs')
    return { repo, id }
  }

  test('--unverified 编号：那次没验证到的测试和同时给的路径（按当前目录算）一起交给 files，去掉重复的；可以和 --repeat 一起用', () => {
    const { repo, id } = stopped()
    const before = runs(repo).length
    const r = testpace(join(repo, 'tests'), ['files', '--repeat', '2', 'price.test.mjs', '--unverified', id])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^2 处测试连跑 2 次都通过/)
    assert.deepEqual(
      runs(repo).slice(before).map(run => [run.files, run.repeat]),
      [1, 2].map(index => [['tests/format.test.mjs:5', 'tests/price.test.mjs'], { index, of: 2 }]),
    )
  })

  test('--unverified 编号：那次记下的测试文件现在删掉了的不交给 files；全删了、又没给别的路径，报错不跑', () => {
    const { repo, id } = stopped()
    rmSync(join(repo, 'tests', 'price.test.mjs'))
    const r = testpace(repo, ['files', '--unverified', id])
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(runs(repo).at(-1)!.files, ['tests/format.test.mjs:5'])

    rmSync(join(repo, 'tests', 'format.test.mjs'))
    const before = runs(repo).length
    const none = testpace(repo, ['files', '--unverified', id])
    assert.equal(none.code, 2, none.out)
    assert.match(none.out, new RegExp(`${id} 那次没验证到的测试文件都已经删掉了。`))
    assert.equal(runs(repo).length, before)
  })

  test('--unverified 找不到编号、那次运行没有没验证到的、后面没跟编号：用法错误，不跑', () => {
    const repo = sampleRepo()
    assert.equal(testpace(repo, ['files', 'tests/price.test.mjs']).code, 0)
    const passed = String(runs(repo).at(-1)!.id)
    const before = runs(repo).length

    const unknown = testpace(repo, ['files', '--unverified', 'nope', 'tests/price.test.mjs'])
    assert.equal(unknown.code, 2, unknown.out)
    assert.match(unknown.out, /找不到编号是 nope 的运行记录。/)
    const nothing = testpace(repo, ['files', '--unverified', passed, 'tests/price.test.mjs'])
    assert.equal(nothing.code, 2, nothing.out)
    assert.match(nothing.out, new RegExp(`${passed} 这次运行没有没验证到的测试。`))
    const bare = testpace(repo, ['files', 'tests/price.test.mjs', '--unverified'])
    assert.equal(bare.code, 2, bare.out)
    assert.match(bare.out, /--unverified 要跟一个运行编号/)
    assert.equal(runs(repo).length, before)
  })

  test('--unverified 按编号取记录：在同一个仓库的别的 worktree 里也能补跑（批量合并时整组在别的工作区跑）', () => {
    const { repo, id } = stopped()
    const other = join(tempDir('testpace-wt-'), 'wt')
    sh(repo, `git worktree add -q -b fix '${other}'`)
    const r = testpace(other, ['files', '--unverified', id])
    assert.equal(r.code, 0, r.out)
    const record = runs(repo).at(-1)!
    assert.deepEqual([record.files, record.result], [['tests/format.test.mjs:5', 'tests/price.test.mjs'], 'pass'])
    assert.ok(String(record.worktree).endsWith('/wt'), String(record.worktree))
  })
})
