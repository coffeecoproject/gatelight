// testpace checks：只跑整组里测试以外的各段（接入了的模块检查、项目的 full），一段没过就停；不跑测试、不留记录、不算整组通过。
// 模块检查用"测试写法"的清单（examples/craft-sample 接入了 testcraft），合并门用示例项目（examples/sample）。

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { sampleRepo as craftRepo, write } from './craft/helpers.ts'
import { agent, commit, gatedRepo, runs, setConfig, tempDir, testpace } from './helpers.ts'

/** 接入了 testcraft 的示例项目，项目的 full 换成 full（在默认分支上，是项目本来就这样配）。 */
const withFull = (full: string): string => craftRepo(repo => setConfig(repo, { full }))

describe('testpace checks', () => {
  test('按整组里的顺序跑测试以外的各段（接入了的模块检查，再是项目的 full），都过了退出码 0', () => {
    const repo = withFull('echo 项目的检查')
    const r = testpace(repo, ['checks'])
    assert.equal(r.code, 0, r.out)
    const said = /^检查都过了：清单（testcraft checklist）、整组的检查（full） · 用时 \d+秒\n日志：(.+)\n$/.exec(r.out)
    assert.ok(said, r.out)
    const log = readFileSync(said[1]!, 'utf8')
    assert.match(log, /===== testpace 清单：testcraft checklist\n[\s\S]*===== testpace 整组的检查（full）：echo 项目的检查\n项目的检查\n/)
  })

  test('一段没过：后面的段不跑，退出码非 0，说是哪一段没过、给出它的输出节选', () => {
    const ran = join(tempDir('testpace-checks-'), 'ran')
    const repo = withFull(`touch '${ran}'`)
    write(repo, '.testcraft/checklist/broken.md', '# 有个坑\n\n## 触发\n\n- `src/**`\n')
    const r = testpace(repo, ['checks'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^检查没通过：清单（testcraft checklist），后面的没有跑（退出码 \d+）/)
    assert.match(r.out, /--- 输出节选 ---\n[\s\S]*broken\.md/)
    assert.equal(existsSync(ran), false, '项目的 full 没跑')
  })

  test('最后一段（项目的 full）没过：退出码非 0，说是它没过、给出它的输出节选', () => {
    const repo = withFull('echo 规范没过 && exit 3')
    const r = testpace(repo, ['checks'])
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^检查没通过：整组的检查（full）（退出码 3）/)
    assert.match(r.out, /--- 输出节选 ---\n[\s\S]*规范没过/)
  })

  test('不跑测试（不调用 files）、不留运行记录、不算整组通过：status 照旧说没有整组通过记录，合并门照旧拦', () => {
    const ran = join(tempDir('testpace-checks-'), 'ran')
    const repo = gatedRepo()
    setConfig(repo, { files: `touch '${ran}'; node scripts/test-files.mjs` })
    commit(repo, '配置')
    writeFileSync(join(repo, 'src', 'extra.mjs'), 'export const x = 1\n')
    const r = testpace(repo, ['checks'])
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^检查都过了：整组的检查（full） · /)
    assert.equal(existsSync(ran), false, 'files 没被调用')
    assert.deepEqual(runs(repo), [])
    assert.match(testpace(repo, ['status']).out, /^当前代码（[0-9a-f]{10}）：没有整组通过记录\n/)
    assert.match(agent(repo, 'git add -A && git commit -qm 加代码').out, /testpace 合并门：这次要把 main 更新到/)
  })
})
