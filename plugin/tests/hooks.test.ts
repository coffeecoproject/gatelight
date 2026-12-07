// 合并门（git 钩子，真实执行 git 命令）、停止门和软提示（调 hook 的判断）：都在示例项目的副本上。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { handle, sessionBrief } from '../src/base/hook.ts'
import { GATE_REJECT, HOOK_COMMAND } from '../src/base/gate.ts'
import type { AgentKind } from '../src/base/agent.ts'
import { Store } from '../src/base/store.ts'
import { agent, commit, ENV, fakeLayermap, gatedRepo, globalGitConfig, runs, sampleRepo, setConfig, sh, tempDir, testpace } from './helpers.ts'

/** PATH 上没有 testpace、但有测试用的 git（合并门要 git 2.54 以上，不一定是 /usr/bin 里那个）。 */
const NO_TESTPACE_PATH = `${dirname(sh(tempDir('testpace-git-'), 'command -v git').trim())}:/usr/bin:/bin`

const ENTRY = fileURLToPath(new URL('../hooks/testpace.ts', import.meta.url))
// Claude Code 给 hook 的插件数据目录：会话碰过哪些仓库记在这里。
process.env.CLAUDE_PLUGIN_DATA = tempDir('testpace-data-')

type Output = { hookSpecificOutput?: Record<string, unknown>; decision?: string; reason?: string; systemMessage?: string } | undefined

// 会话在 cwd 里开始：SessionStart 已经说过节奏（cwd 是接入的仓库时），PreToolUse 不再补说。
function pre(cwd: string, command: string, session = 's1'): Output {
  handle({ hook_event_name: 'SessionStart', session_id: session, cwd }, Date.now(), 'claude')
  return handle({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'Bash', tool_input: { command } }, Date.now(), 'claude') as Output
}

function stop(cwd: string, session = 's1'): Output {
  return handle({ hook_event_name: 'Stop', session_id: session, cwd }, Date.now(), 'claude') as Output
}

// 停止门每次整组只拦一次。要看"现在还算不算没看结果"时，先清掉这个会话拦过的记录再问。
function stopAgain(repo: string, session: string): Output {
  const store = new Store(join(repo, '.git'))
  store.saveSession(session, { ...store.session(session, Date.now()), blocked: [], blockedActs: {} })
  return stop(repo, session)
}

// 在这个会话里起整组：Claude Code 给 agent 的命令带着会话号。
function fullIn(repo: string, session: string): number | null {
  return testpace(repo, ['full'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session }).code
}

function change(repo: string, text = '// 改过\n'): void {
  writeFileSync(join(repo, 'src', 'price.mjs'), `${sh(repo, 'cat src/price.mjs')}${text}`)
}

/** 会话要用改文件的工具改 repo 里的 file（发 Edit 的 PreToolUse）：停止门只为会话自己动过手的内容拦。cwd 是 hook 给的目录。 */
function editing(repo: string, session: string, file = 'src/price.mjs', cwd = repo): void {
  handle({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'Edit', tool_input: { file_path: join(repo, file), new_string: '' } }, Date.now(), 'claude')
}

/** 会话用改文件的工具往 src/price.mjs 末尾加一行。 */
function edit(repo: string, session: string, text?: string): void {
  editing(repo, session)
  change(repo, text)
}

/** 跑一次 testpace focused：假的 layermap 给出的结果就是 layermap（默认选不出相关测试，只跑 fast）。返回它的输出。 */
function focused(repo: string, layermap = fakeLayermap({ files: [], tests: [], unmapped: [], incomplete: [], runBy: { changed: [], truncated: false }, data: { columns: [], tests: [] } })): { code: number | null; out: string } {
  const r = testpace(repo, ['focused'], layermap.env)
  assert.match(r.out, /^fast (通过|失败)/m, r.out)
  return r
}

const NOT_FOCUSED = /当前内容还没跑过 testpace focused/

describe('合并门（git 钩子）', () => {
  const head = (repo: string, ref = 'main'): string => sh(repo, `git rev-parse ${ref}`).trim()

  /** 装好钩子的仓库，另有一个比 main 多一次（没测过的）提交的分支 feature。 */
  function withFeature(): string {
    const repo = gatedRepo()
    sh(repo, 'git checkout -qb feature')
    change(repo)
    commit(repo, 'feature')
    sh(repo, 'git checkout -q main')
    return repo
  }

  test('没测过的提交被取消，main 不动；跑过整组再提交就落地', () => {
    const repo = gatedRepo()
    const before = head(repo)
    change(repo)
    const r = agent(repo, 'git commit -qam 改价格')
    assert.notEqual(r.code, 0)
    assert.match(r.out, /testpace 合并门：这次要把 main 更新到 [0-9a-f]{10}，那份代码（[0-9a-f]{10}）没有整组通过记录，main 没有更新。\n先在要落地的这份代码上跑 testpace full/)
    assert.equal(head(repo), before)
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.equal(agent(repo, 'git commit -qam 改价格').code, 0)
    assert.notEqual(head(repo), before)
  })

  test('工作区测过、但提交的内容和工作区不一样时说明差在哪', () => {
    const repo = gatedRepo()
    change(repo)
    writeFileSync(join(repo, 'src', 'extra.mjs'), 'export const x = 1\n')
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.match(agent(repo, 'git commit -qam m').out, /工作区的整组通过了，但要落地的内容和工作区不一样/)
    assert.equal(agent(repo, 'git add -A && git commit -qm m').code, 0)
  })

  test('不管命令怎么写，按要落地的提交判断', () => {
    const repo = withFeature()
    const before = head(repo)
    writeFileSync(join(repo, 'land.sh'), 'git merge -q feature\n')
    const ways = [
      'git merge -q feature',
      '{ git merge -q feature; }',
      'if true; then git merge -q feature; fi',
      'sh land.sh',
      'git cherry-pick feature',
      'git reset -q --hard feature',
      'git update-ref refs/heads/main feature',
    ]
    for (const way of ways) {
      const r = agent(repo, way)
      assert.notEqual(r.code, 0, way)
      assert.match(r.out, /testpace 合并门：这次要把 main 更新到/, way)
      assert.equal(head(repo), before, way)
      sh(repo, 'git cherry-pick --abort 2>/dev/null; git reset -q --hard main')
    }
    // 在别的 worktree 里移动 main 也一样（钩子所有 worktree 共用）
    const other = join(tempDir('testpace-wt-'), 'wt')
    sh(repo, `git worktree add -q --detach '${other}' feature`)
    assert.notEqual(agent(other, 'git update-ref refs/heads/main feature').code, 0)
    assert.equal(head(repo), before)
  })

  test('有冲突时 -X theirs 自动合出来的结果、在 main 上 rebase 出来的结果，没测过都不落地', () => {
    const repo = withFeature()
    change(repo, '// main 上也改了这一行\n')
    commit(repo, 'main side')
    const before = head(repo)
    assert.match(agent(repo, 'git merge -q -X theirs --no-edit feature').out, /testpace 合并门：这次要把 main 更新到/)
    assert.equal(head(repo), before)
    sh(repo, 'git merge --abort 2>/dev/null; git reset -q --hard main')
    assert.match(agent(repo, 'git rebase -q -X theirs feature').out, /testpace 合并门：这次要把 main 更新到/)
    sh(repo, 'git rebase --abort 2>/dev/null; git checkout -q main')
    assert.equal(head(repo), before)
  })

  test('快进到测过的合并分支放行；同步远程已有的提交、退回以前的提交都不算新落地', () => {
    const repo = withFeature()
    sh(repo, 'git checkout -q feature')
    assert.equal(testpace(repo, ['full']).code, 0)
    sh(repo, 'git checkout -q main')
    assert.equal(agent(repo, 'git merge -q --ff-only feature').code, 0)
    assert.equal(agent(repo, 'git reset -q --hard HEAD~1').code, 0, '退回以前的提交')
    // 远程的 main 多一个提交：用 refs/remotes/origin/main 模拟 fetch 之后的状态
    change(repo, '// 远程的提交\n')
    commit(repo, 'remote work')
    sh(repo, 'git update-ref refs/remotes/origin/main HEAD && git reset -q --hard HEAD~1')
    assert.equal(agent(repo, 'git merge -q --ff-only origin/main').code, 0)
  })

  test('分支上的提交、用户在终端里的操作、没接入的仓库都不管', () => {
    const repo = gatedRepo()
    change(repo)
    assert.equal(agent(repo, 'git checkout -qb fix && git commit -qam m').code, 0, '先开分支再提交')
    sh(repo, 'git checkout -q main')
    change(repo, '// 用户自己改\n')
    assert.doesNotThrow(() => commit(repo, '用户在终端里提交'))
    sh(repo, 'git rm -q testpace.json')
    commit(repo, '不接入了')
    change(repo, '// 没接入\n')
    assert.equal(agent(repo, 'git commit -qam m').code, 0)
  })

  test('管不管、按哪些 ignore 判断都看提交里的 testpace.json，工作区里的文件不影响', () => {
    const repo = gatedRepo()
    assert.equal(testpace(repo, ['full']).code, 0)
    const before = head(repo)
    const blocked = (script: string, why: string): string => {
      const r = agent(repo, script)
      assert.match(r.out, /testpace 合并门：这次要把 main 更新到/, why)
      assert.equal(head(repo), before, why)
      sh(repo, 'git reset -q --hard main')
      return r.out
    }
    change(repo)
    writeFileSync(join(repo, 'testpace.json'), '{')
    blocked('git add src && git commit -qm m', '工作区里的 testpace.json 写坏了')
    change(repo)
    rmSync(join(repo, 'testpace.json'))
    blocked('git add src && git commit -qm m', '工作区里删了 testpace.json，没提交这个删除')
    change(repo)
    setConfig(repo, { ignore: ['**'] })
    blocked('git add src && git commit -qm m', '工作区里把 ignore 改成了全部，没提交')
    // 改 ignore 的提交本身也要测过：testpace.json 自己不算忽略路径，通过记录不沿用到约定不一样的代码
    change(repo)
    setConfig(repo, { ignore: ['**'] })
    blocked('git commit -qam m', '把 ignore 改成全部，和没测过的改动一起提交')
    change(repo)
    assert.match(
      blocked('git rm -q testpace.json && git commit -qam m', '删掉 testpace.json 的提交'),
      /要落地的提交删掉了 testpace\.json，拿不到整组通过记录。要退出接入，由用户自己在终端里提交；不是要退出，就把它恢复回来。/,
    )
    change(repo)
    writeFileSync(join(repo, 'testpace.json'), '{')
    assert.match(
      blocked('git commit -qam m', '提交了写坏的 testpace.json'),
      /要落地的代码里的 testpace\.json 有问题：testpace\.json 不是合法的 JSON：.*。testpace full 跑不了，拿不到整组通过记录：先修好它/,
    )
    // 接入之前分出去的老分支（和 main 后来的提交不在一条线上，也没有 testpace.json）：在它的工作区里移动 main 也一样
    sh(repo, 'git checkout -q --orphan old && git rm -qf testpace.json')
    change(repo)
    commit(repo, 'old')
    sh(repo, 'git checkout -q main')
    const other = join(tempDir('testpace-wt-'), 'wt')
    sh(repo, `git worktree add -q '${other}' old`)
    assert.match(
      agent(other, 'git update-ref refs/heads/main old').out,
      /要落地的代码里没有 testpace\.json（main 上有），拿不到整组通过记录：这个分支是接入之前分出去的。把 main 合进这个分支再测。/,
    )
    assert.equal(head(repo), before)
  })

  test('只改了 ignore 路径的提交放行；分支上给 ignore 新加的路径落地以后才生效，落地前只改那些路径照样要测', () => {
    const repo = gatedRepo()
    assert.equal(testpace(repo, ['full']).code, 0)
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'note.md'), '说明\n')
    assert.equal(agent(repo, 'git add -A && git commit -qm docs').code, 0, '示例约定里 ignore 是 docs/**')
    // main 上的约定还没有 notes/**：分支上新加的这条，这次改动自己用不上（改动改不了评判它的检查）
    const main = head(repo)
    sh(repo, 'git checkout -qb feature')
    setConfig(repo, { ignore: ['docs/**', 'notes/**'] })
    mkdirSync(join(repo, 'notes'))
    writeFileSync(join(repo, 'notes', 'a.md'), '一\n')
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.match(testpace(repo, ['status']).out, /\n  ignore: docs\/\*\*\n  ignore 里新加的 notes\/\*\* 合并后才生效，这次改动仍按没有它判\n/)
    commit(repo, '加 notes，记进 ignore')
    writeFileSync(join(repo, 'notes', 'a.md'), '一\n二\n')
    commit(repo, '只改 notes')
    sh(repo, 'git checkout -q main')
    const early = agent(repo, 'git merge -q --ff-only feature')
    assert.notEqual(early.code, 0, '新加的 ignore 还没落地，只改 notes 的提交没有通过记录')
    assert.match(early.out, /没有整组通过记录/)
    assert.equal(head(repo), main)
    // 工作区里的整组也不认它：不会说"有通过记录，不重跑"
    sh(repo, 'git checkout -q feature')
    assert.match(testpace(repo, ['full']).out, /^整组通过/)
    sh(repo, 'git checkout -q main')
    const landed = agent(repo, 'git merge -q --ff-only feature')
    assert.equal(landed.code, 0, landed.out)
    assert.equal(head(repo), head(repo, 'feature'))
    // 落地以后这条规则生效：只改 notes 的提交放行
    writeFileSync(join(repo, 'notes', 'a.md'), '一\n二\n三\n')
    assert.equal(agent(repo, 'git add -A && git commit -qm notes').code, 0, 'notes/** 已经在默认分支的约定里')
    // 删掉的规则马上生效：这次提交去掉了 docs/**，同时改了 docs 下的文件，要测
    setConfig(repo, { ignore: ['notes/**'] })
    writeFileSync(join(repo, 'docs', 'note.md'), '说明改了\n')
    assert.notEqual(agent(repo, 'git add -A && git commit -qm drop').code, 0, '去掉 docs/** 的提交里改了 docs，没有通过记录')
  })

  test('同步远程：远程跟踪分支和本地默认分支在同一次更新里一起动时放行；不经过远程跟踪分支的照样拦，说明同步的写法', () => {
    const repo = gatedRepo()
    const up = join(tempDir('testpace-up-'), 'up')
    sh(repo, `git clone -q . '${up}' && git remote add origin '${up}' && git fetch -q origin`)
    change(up)
    commit(up, '远程的新提交')
    const tip = head(up)
    sh(repo, 'git checkout -q --detach')
    const direct = agent(repo, `git fetch -q '${up}' main:main`)
    assert.match(direct.out, /只是同步远程的 main 的话：先 git fetch <远程>，再把 main 快进到 <远程>\/main。/)
    assert.notEqual(head(repo), tip)
    const synced = agent(repo, 'git fetch -q --atomic origin main:main')
    assert.equal(synced.code, 0, synced.out)
    assert.equal(head(repo), tip)
  })

  test('钩子找不到 testpace 命令（插件没启用）时说一句，不挡', () => {
    const repo = gatedRepo()
    change(repo)
    const r = agent(repo, 'git commit -qam m', { PATH: NO_TESTPACE_PATH })
    assert.equal(r.code, 0)
    assert.match(r.out, /^testpace 合并门：testpace 没有给出检查结论（退出码 127），这次没有检查。/)
    // 钩子配在全局、所有仓库都跑：没接入 testpace 的仓库里不说
    const plain = tempDir('testpace-plain-')
    sh(plain, 'git init -q -b main && git config hook.testpace.event reference-transaction')
    spawnSync('git', ['config', 'hook.testpace.command', HOOK_COMMAND], { cwd: plain, env: ENV })
    const quiet = agent(plain, 'git commit -q --allow-empty -m m', { PATH: NO_TESTPACE_PATH })
    assert.deepEqual(quiet, { code: 0, out: '' })
    // 对照：同一个仓库有了 testpace.json 就说，钩子确实在这里跑
    writeFileSync(join(plain, 'testpace.json'), '{}')
    assert.match(agent(plain, 'git commit -q --allow-empty -m m', { PATH: NO_TESTPACE_PATH }).out, /testpace 没有给出检查结论/)
  })

  test('钩子找不到 testpace 命令时只说那一句：要交给它的内容交不出去，也不在前面多出别的报错', () => {
    const repo = gatedRepo()
    // 一次动几百个分支：要交给 testpace 的内容比管道一次装得下的多，对面没人接，一定交不完
    // （内容少时只有交的一方慢了半拍才交不出去，时有时无）
    const updates = Array.from({ length: 400 }, (_, i) => `create refs/heads/many/${'x'.repeat(180)}-${i} ${head(repo)}\n`)
    const file = join(tempDir('testpace-refs-'), 'updates')
    writeFileSync(file, updates.join(''))
    const r = agent(repo, `git update-ref --stdin < '${file}'`, { PATH: NO_TESTPACE_PATH })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^testpace 合并门：testpace 没有给出检查结论（退出码 127），这次没有检查。/)
    assert.equal(sh(repo, 'git for-each-ref refs/heads/many').trim().split('\n').length, 400)
  })

  test('没有分支要动（只是远程跟踪分支）时钩子不调用 testpace', () => {
    const repo = gatedRepo()
    const fake = tempDir('testpace-fake-')
    const calls = join(fake, 'calls')
    writeFileSync(join(fake, 'testpace'), `#!/bin/sh\ncat >> '${calls}'\n`, { mode: 0o755 })
    const env = { PATH: `${fake}:${NO_TESTPACE_PATH}` }
    assert.equal(agent(repo, 'git update-ref refs/remotes/origin/main HEAD', env).code, 0)
    assert.equal(sh(repo, `cat '${calls}' 2>/dev/null || true`), '')
    assert.equal(agent(repo, 'git branch x', env).code, 0)
    assert.match(sh(repo, `cat '${calls}'`), / refs\/heads\/x$/m, '有分支要动时调用，引用更新原样交给它')
  })

  test('testpace 没给出检查结论（插件没装全、旧版本、崩了）时说一句、附上它的输出，不挡；只有明确拒绝才拦', () => {
    const repo = gatedRepo()
    const fake = tempDir('testpace-broken-')
    const env = { PATH: `${fake}:${NO_TESTPACE_PATH}` }
    // 插件缓存缺 src/ 时 node 报找不到模块、退出码 1；还没有 gate 命令的旧版本是用法错误、退出码 2
    for (const [code, said] of [[1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find module /x/src/cli.ts"], [2, '不认识的命令 "gate"']] as const) {
      writeFileSync(join(fake, 'testpace'), `#!/bin/sh\necho '${said}' >&2\nexit ${code}\n`, { mode: 0o755 })
      change(repo, `// ${code}\n`)
      const r = agent(repo, 'git commit -qam m', env)
      assert.equal(r.code, 0, r.out)
      assert.equal(
        r.out.trim(),
        `testpace 合并门：testpace 没有给出检查结论（退出码 ${code}），这次没有检查。可能是找不到 testpace 命令、插件没装全、找不到能运行它的 node，或会话里的 testpace 是旧版本（插件更新后，开着的会话要重开才换成新版本）。\n${said}`,
      )
    }
    // 对照：同一个假 testpace 明确拒绝（GATE_REJECT），提交被拦，原样转达它的理由
    writeFileSync(join(fake, 'testpace'), `#!/bin/sh\necho '不放' >&2\nexit ${GATE_REJECT}\n`, { mode: 0o755 })
    const before = head(repo)
    change(repo, '// 拒绝\n')
    const refused = agent(repo, 'git commit -qam m', env)
    assert.notEqual(refused.code, 0)
    assert.match(refused.out, /^不放$/m)
    assert.equal(head(repo), before)
  })

  test('gate 检查时出错（读不到要落地的提交）照样拒绝，用钩子认的退出码', () => {
    const repo = gatedRepo()
    const missing = '1'.repeat(40)
    const r = agent(repo, `printf '%s\\n' "$(git rev-parse main) ${missing} refs/heads/main" | testpace gate`)
    assert.equal(r.code, GATE_REJECT, r.out)
    assert.match(r.out, new RegExp(`^testpace 合并门：没能确认要落地的代码测过（读不到提交 ${missing}.*），这次不更新。$`, 'm'))
  })

  test('install 把合并门配进全局 git 配置：所有仓库、所有工作区都把关，不碰项目自己的钩子；status 和会话开始时说出没在把关的原因', () => {
    // 固定命令入口放在 ~/.local/bin：换成测试自己的 HOME，不碰用户真实的
    const env = { ...ENV, GIT_CONFIG_GLOBAL: globalGitConfig(), HOME: tempDir('testpace-home-') }
    // agent() 只给要改的变量：整份 ENV 会连 PATH 一起换掉，用到机器上别处装的 testpace
    const agentEnv = { GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL, HOME: env.HOME }
    const repo = sampleRepo()
    const missing = /合并门：合并门没配（用户自己删掉了，或还没配过），提交、合并到默认分支时不会检查。用户要的话，跑 testpace install 在全局 git 配置里配上。/
    assert.match(testpace(repo, ['status'], env).out, missing)

    // 项目自己的钩子：git 自己的钩子目录里有一个，core.hooksPath 指向一个还不存在的目录（husky 装依赖前的 .husky/_）
    const seen = join(tempDir('testpace-seen-'), 'refs')
    writeFileSync(join(repo, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\n[ "$1" = prepared ] && cat >> '${seen}'\nexit 0\n`, { mode: 0o755 })
    const installed = testpace(repo, ['install'], env)
    assert.equal(installed.code, 0, installed.out)
    assert.equal(
      installed.out,
      '合并门已配好：全局 git 配置里的 hook.testpace，这台机器上 agent 在所有仓库里移动默认分支时都检查（只管接入了 testpace 的仓库）。\n' +
        `固定命令入口已放好：${join(env.HOME, '.local', 'bin')} 下的 testpace、modwall、testcraft、codekeep，运行时转给这台机器上装着的最高版本的插件里同名的命令。\n`,
    )
    assert.equal(sh(repo, `git config --file '${env.GIT_CONFIG_GLOBAL}' --get hook.testpace.command`).trim(), HOOK_COMMAND)
    assert.equal(sh(repo, 'git status --porcelain --untracked-files=all'), '', '仓库里什么都没写')
    assert.match(testpace(repo, ['status'], env).out, /合并门：已装上/)
    change(repo)
    assert.match(agent(repo, 'git commit -qam m', agentEnv).out, /testpace 合并门：这次要把 main 更新到/)
    assert.equal(agent(repo, 'git checkout -qb fix && git commit -qam m', agentEnv).code, 0, '分支上的提交照常放行')
    assert.match(sh(repo, `cat '${seen}'`), /^[0-9a-f]+ [0-9a-f]+ refs\/heads\/fix$/m, '项目自己的钩子照常跑，读得到引用更新')
    sh(repo, 'git config core.hooksPath .husky/_')
    assert.match(agent(repo, 'git update-ref refs/heads/main fix', agentEnv).out, /testpace 合并门：这次要把 main 更新到/, 'core.hooksPath 不影响')

    // 别的仓库、别的工作区不用再装
    const other = sampleRepo()
    const wt = join(tempDir('testpace-wt-'), 'wt')
    sh(other, `git branch old && git worktree add -q '${wt}' old`)
    change(wt)
    commit(wt, 'old 上没测过的提交')
    assert.match(testpace(wt, ['status'], env).out, /合并门：已装上/)
    assert.match(agent(wt, 'git update-ref refs/heads/main old', agentEnv).out, /testpace 合并门：这次要把 main 更新到/)

    // 命令不是这一版的：提示更新，install 改回来
    sh(repo, `git config --file '${env.GIT_CONFIG_GLOBAL}' hook.testpace.command 'testpace gate'`)
    assert.match(testpace(repo, ['status'], env).out, /合并门：git 配置里合并门的钩子命令（hook\.testpace\.command）不是这一版的，跑 testpace install 更新。/)
    assert.equal(testpace(repo, ['install'], env).code, 0)
    assert.match(testpace(repo, ['status'], env).out, /合并门：已装上/)
    // 仓库自己的配置把它关了：说出来，install 也说配好了但没生效
    sh(other, 'git config hook.testpace.enabled false')
    assert.match(testpace(other, ['status'], env).out, /合并门：git 配置把合并门的钩子关掉了（hook\.testpace\.enabled = false），合并门没有生效。/)
    const off = testpace(other, ['install'], env)
    assert.equal(off.code, 2)
    assert.match(off.out, /^没有配好：全局 git 配置里配好了，但在这个仓库里没有生效：git 配置把合并门的钩子关掉了/)

    // git 太旧，不认配置里的钩子：说清楚，不配
    const oldGit = tempDir('testpace-oldgit-')
    const realGit = sh(repo, 'command -v git').trim()
    writeFileSync(join(oldGit, 'git'), `#!/bin/sh\n[ "$1" = hook ] && { echo "error: unknown subcommand: \\\`list'" >&2; exit 129; }\n[ "$1" = --version ] && { echo 'git version 2.49.0'; exit 0; }\nexec '${realGit}' "$@"\n`, { mode: 0o755 })
    const oldEnv = { ...ENV, GIT_CONFIG_GLOBAL: globalGitConfig(), PATH: `${oldGit}:${ENV.PATH}` }
    assert.match(testpace(repo, ['status'], oldEnv).out, /合并门：这台机器的 git（2\.49\.0）不认配置里声明的钩子，合并门没有生效。要 git 2\.54 以上：告诉用户升级 git（比如 brew upgrade git），不要自己装。/)
    const refused = testpace(repo, ['install'], oldEnv)
    assert.equal(refused.code, 2)
    assert.match(refused.out, /^没有配好：这台机器的 git（2\.49\.0）/)
    assert.equal(sh(repo, `cat '${oldEnv.GIT_CONFIG_GLOBAL}'`).includes('hook'), false)

    const trunk = tempDir('testpace-trunk-')
    sh(trunk, `cp -R ${join(repo, 'src')} ${join(repo, 'testpace.json')} . && git init -q -b trunk && git add -A && git -c user.name=t -c user.email=t@t commit -qm i`)
    assert.match(testpace(trunk, ['status'], env).out, /合并门：找不到默认分支（没有 origin\/HEAD，本地和 origin 上也没有 main、master），合并门没有生效。/)
  })

  test('origin/HEAD 指着不存在的分支时不信它：照样守 main，status 说明；指着的分支在 origin 上有才按它算', () => {
    // 远程把默认分支从 master 改名成 main 之后，本地的 origin/HEAD 还指着 origin/master，本地的旧分支 master 也还在
    const repo = gatedRepo()
    sh(repo, 'git branch master && git update-ref refs/remotes/origin/main HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/master')
    const before = head(repo)
    change(repo)
    const r = agent(repo, 'git commit -qam 改价格')
    assert.notEqual(r.code, 0)
    assert.match(r.out, /testpace 合并门：这次要把 main 更新到/)
    assert.equal(head(repo), before)
    assert.match(
      testpace(repo, ['status']).out,
      /合并门：已装上，agent 移动默认分支时检查\n  origin\/HEAD 指着不存在的分支 master（远程可能改了默认分支的名字），默认分支按 main 算。用 git remote set-head origin --auto 更新。/,
    )

    // origin 上真有 trunk、origin/HEAD 指着它：默认分支是 trunk，main 上的提交不归合并门管
    const other = gatedRepo()
    sh(other, 'git update-ref refs/remotes/origin/trunk HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk')
    assert.doesNotMatch(testpace(other, ['status']).out, /origin\/HEAD 指着/)
    change(other)
    assert.equal(agent(other, 'git commit -qam 改价格').code, 0)
    sh(other, 'git checkout -qb trunk HEAD~1')
    change(other, '// 另一处\n')
    assert.match(agent(other, 'git commit -qam 改价格').out, /testpace 合并门：这次要把 trunk 更新到/)

    // 哪儿都认不出来：说清原因，不当成在把关
    const lost = gatedRepo()
    sh(lost, 'git branch -m main work && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/gone')
    assert.match(testpace(lost, ['status']).out, /合并门：找不到默认分支（origin\/HEAD 指着不存在的分支 gone，本地和 origin 上也没有 main、master），合并门没有生效。/)
  })

  test('认不出默认分支时建出 main（没有远程，main 删了再建）：不拦，当场说这次没有检查；那份代码测过的不说', () => {
    const repo = gatedRepo()
    sh(repo, 'git checkout -qb work')
    change(repo)
    commit(repo, 'work')
    sh(repo, 'git branch -qD main')
    const created = agent(repo, 'git branch main work')
    assert.equal(created.code, 0, '不拦')
    assert.equal(head(repo), head(repo, 'work'))
    assert.match(
      created.out,
      /^testpace 合并门：这次建出了 main，建之前认不出默认分支（没有 origin\/HEAD，本地和 origin 上也没有 main、master），这次没有检查。它指向的代码（[0-9a-f]{10}）没有整组通过记录：在这份代码上跑 testpace full。\n$/,
    )

    // 那份代码有整组通过记录：没有要说的
    sh(repo, 'git branch -qD main')
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.equal(agent(repo, 'git branch main work').out, '')

    // 建别的分支不说：认不出默认分支的仓库里，平时的提交、开分支不打扰
    sh(repo, 'git branch -qD main')
    change(repo, '// 又改\n')
    assert.equal(agent(repo, 'git commit -qam 又改 && git branch other').out, '')
  })
})

describe('会话开始', () => {
  test('自动配上合并门，只告诉用户一声；用户删掉后不再配回去', () => {
    const saved = process.env.GIT_CONFIG_GLOBAL
    const global = globalGitConfig()
    process.env.GIT_CONFIG_GLOBAL = global
    try {
      const repo = sampleRepo()
      const first = handle({ hook_event_name: 'SessionStart', session_id: 'auto-1', cwd: repo }, Date.now(), 'claude') as Output
      assert.match(String(first?.systemMessage), /^testpace：在全局 git 配置里配上了合并门/)
      assert.equal(sh(repo, `git config --file '${global}' --get hook.testpace.command`).trim(), HOOK_COMMAND)
      assert.doesNotMatch(String(first?.hookSpecificOutput?.additionalContext), /合并门没配/)
      const second = handle({ hook_event_name: 'SessionStart', session_id: 'auto-2', cwd: repo }, Date.now(), 'claude') as Output
      assert.equal(second?.systemMessage, undefined, '配好了不再说')

      // 照说明删掉
      const remove = String(first?.systemMessage).match(/git config --global --remove-section (\S+)，/)![1]
      sh(repo, `git config --file '${global}' --remove-section ${remove}`)
      const removed = handle({ hook_event_name: 'SessionStart', session_id: 'auto-3', cwd: repo }, Date.now(), 'claude') as Output
      assert.equal(removed?.systemMessage, undefined)
      assert.equal(sh(repo, `git config --file '${global}' --get-all hook.testpace.command || true`), '', '用户删掉的不配回去')
      assert.match(String(removed?.hookSpecificOutput?.additionalContext), /合并门没配（用户自己删掉了，或还没配过）/)
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved
    }
  })

  test('新仓库还没接入：提出照接入说明配好；提交多的老仓库、不是仓库的目录不提', () => {
    const saved = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = globalGitConfig()
    try {
      const fresh = tempDir('testpace-new-')
      sh(fresh, 'git init -qb main')
      const start = handle({ hook_event_name: 'SessionStart', session_id: 'new-1', cwd: fresh }, Date.now(), 'claude') as Output
      assert.match(String(start?.hookSpecificOutput?.additionalContext), /^这是个新仓库，还没接入 testpace[\s\S]*不用问用户/)

      const old = tempDir('testpace-old-')
      sh(old, 'git init -qb main && for i in $(seq 21); do git -c user.name=t -c user.email=t@t commit --allow-empty -qm "$i"; done')
      assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 'old-1', cwd: old }, Date.now(), 'claude'), undefined)
      assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 'none-1', cwd: tempDir('testpace-plain-') }, Date.now(), 'claude'), undefined)
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved
    }
  })
})

describe('软提示', () => {
  test('会话开始时注入节奏说明，没接入约定的仓库不注入', () => {
    const repo = gatedRepo()
    const output = handle({ hook_event_name: 'SessionStart', session_id: 's', cwd: repo }, Date.now(), 'claude') as Output
    assert.deepEqual(output, { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: sessionBrief() } })
    assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 's-none', cwd: tempDir('testpace-none-') }, Date.now(), 'claude'), undefined)
  })

  test('会话不在接入的仓库里开始时，第一条碰到那个仓库的命令补说一次节奏，写上是哪个仓库', () => {
    const repo = gatedRepo()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const parent = tempDir('testpace-parent-')
    const run = (cwd: string, command: string): Output =>
      handle({ hook_event_name: 'PreToolUse', session_id: 'p', cwd, tool_name: 'Bash', tool_input: { command } }, Date.now(), 'claude') as Output
    assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 'p', cwd: parent }, Date.now(), 'claude'), undefined)
    assert.equal(run(parent, 'ls'), undefined, '没碰到接入的仓库不说')
    const told = run(parent, `cd ${repo} && git status`)?.hookSpecificOutput?.additionalContext
    assert.equal(told, sessionBrief(`${root} 这个仓库`))
    assert.equal(run(parent, `cd ${repo} && git status`), undefined, '同一会话只说一次')
    assert.equal(run(repo, 'git status'), undefined, '会话后来在仓库里也不再说')
    assert.match(String(run(repo, 'node scripts/full.mjs')?.hookSpecificOutput?.additionalContext), /^这是 testpace.json 里 full 的检查/)
    // 压缩、恢复后会话重新开始：碰过的仓库再说一次，之后的命令不再说
    const again = handle({ hook_event_name: 'SessionStart', session_id: 'p', cwd: parent }, Date.now(), 'claude') as Output
    assert.equal(again?.hookSpecificOutput?.additionalContext, sessionBrief(`${root} 这个仓库`))
    assert.equal(run(parent, `cd ${repo} && git status`), undefined)
    // 换一个会话，补说和别的提示一起出
    const both = handle({ hook_event_name: 'PreToolUse', session_id: 'q', cwd: repo, tool_name: 'Bash', tool_input: { command: 'node scripts/full.mjs' } }, Date.now(), 'claude') as Output
    assert.match(String(both?.hookSpecificOutput?.additionalContext), /用 testpace 管测试节奏[\s\S]*\n\n这是 testpace.json 里 full 的检查/)
  })

  test('testpace.json 写坏了照样说明节奏并讲出问题，停止门和合并门的状态照常', () => {
    const repo = gatedRepo()
    assert.equal(fullIn(repo, 'k'), 0)
    writeFileSync(join(repo, 'testpace.json'), '{')
    const start = handle({ hook_event_name: 'SessionStart', session_id: 'k', cwd: repo }, Date.now(), 'claude') as Output
    assert.match(
      String(start?.hookSpecificOutput?.additionalContext),
      /用 testpace 管测试节奏[\s\S]*\ntestpace\.json 有问题：testpace\.json 不是合法的 JSON：.+。$/,
    )
    assert.match(stop(repo, 'k')?.reason ?? '', /^这个会话跑的整组已经结束（通过），还没看结果/)
    const status = testpace(repo, ['status'])
    assert.equal(status.code, 2)
    assert.match(status.out, /配置（testpace\.json）：testpace\.json 不是合法的 JSON[\s\S]*合并门：已装上/)
  })

  test('直接跑配置里的 full 时提示改用 testpace full', () => {
    const repo = sampleRepo()
    assert.match(String(pre(repo, 'node scripts/full.mjs 2>&1 | tail')?.hookSpecificOutput?.additionalContext), /改用 testpace full/)
    assert.equal(pre(repo, 'testpace full'), undefined)
    assert.equal(pre(repo, 'node scripts/check.mjs'), undefined)
    assert.ok(pre(repo, 'CI=1 node scripts/full.mjs > out.log')?.hookSpecificOutput, '环境变量前缀和重定向不影响')
    assert.equal(pre(repo, 'node scripts/full.mjs --watch'), undefined, '参数不一样就不是那条命令')
  })
})

describe('停止门', () => {
  test('这个会话起的整组跑完还没看结果时拦一次；看过（testpace status）就放行', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'a', cwd: repo }, Date.now(), 'claude')
    assert.equal(stop(repo, 'a'), undefined)
    assert.equal(fullIn(repo, 'a'), 0)
    const first = stop(repo, 'a')
    assert.match(first?.reason ?? '', /^这个会话跑的整组已经结束（通过），还没看结果。先跑 testpace status/)
    assert.equal(first?.decision, 'block')
    assert.equal(stop(repo, 'a'), undefined, '同一次整组只拦一次：停止门自己记着，不靠 agent 给的 stop_hook_active')
    testpace(repo, ['status'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'z' })
    assert.ok(stopAgain(repo, 'a')?.reason, '别的会话看了结果不算')
    testpace(repo, ['status'])
    assert.ok(stopAgain(repo, 'a')?.reason, '用户在终端里看了也不算')
    testpace(repo, ['status'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'a' })
    assert.equal(stopAgain(repo, 'a'), undefined)
    change(repo)
    assert.equal(fullIn(repo, 'a'), 0)
    assert.ok(stop(repo, 'a')?.reason, '新的一次整组又拦一次')
  })

  test('会话从仓库外开始时，也查它碰过的仓库，话里写上是哪个仓库', () => {
    const repo = sampleRepo()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const parent = tempDir('testpace-parent-')
    handle({ hook_event_name: 'SessionStart', session_id: 'o', cwd: parent }, Date.now(), 'claude')
    handle({ hook_event_name: 'PreToolUse', session_id: 'o', cwd: parent, tool_name: 'Bash', tool_input: { command: `cd ${repo} && testpace full` } }, Date.now(), 'claude')
    assert.equal(fullIn(repo, 'o'), 0)
    assert.equal(stop(parent, 'o')?.reason, `这个会话在 ${root} 跑的整组已经结束（通过），还没看结果。先跑 testpace status 看结果，再收尾。`)
    testpace(repo, ['status'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'o' })
    assert.equal(stop(parent, 'o'), undefined)
    // 没有插件数据目录（不在 Claude Code 里跑）时只认会话所在目录
    const data = process.env.CLAUDE_PLUGIN_DATA
    delete process.env.CLAUDE_PLUGIN_DATA
    try {
      handle({ hook_event_name: 'PreToolUse', session_id: 'o2', cwd: parent, tool_name: 'Bash', tool_input: { command: `cd ${repo} && ls` } }, Date.now(), 'claude')
      assert.equal(fullIn(repo, 'o2'), 0)
      assert.equal(stop(parent, 'o2'), undefined)
    } finally {
      process.env.CLAUDE_PLUGIN_DATA = data
    }
  })

  test('前台跑完 testpace full 算看过，失败的（Claude Code 发 PostToolUseFailure）也算；放到后台的不算', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'b', cwd: repo }, Date.now(), 'claude')
    assert.equal(fullIn(repo, 'b'), 0)
    const post = (event: string, input: Record<string, unknown>, response?: unknown): unknown =>
      handle({ hook_event_name: event, session_id: 'b', cwd: repo, tool_name: 'Bash', tool_input: { command: 'testpace full', ...input }, tool_response: response }, Date.now(), 'claude')
    post('PostToolUse', {}, { backgroundTaskId: 'task1' })
    assert.ok(stopAgain(repo, 'b')?.reason)
    post('PostToolUse', { run_in_background: true }, {})
    assert.ok(stopAgain(repo, 'b')?.reason)
    post('PostToolUse', {}, { stdout: '整组通过' })
    assert.equal(stopAgain(repo, 'b'), undefined)

    // 让整组失败：加一个过不了的测试（不改命令：改命令要用户同意后整组才跑）
    writeFileSync(join(repo, 'tests', 'broken.test.mjs'), "import { test } from 'node:test'\ntest('过不了', () => { throw new Error('坏的') })\n")
    assert.equal(fullIn(repo, 'b'), 1)
    assert.match(stopAgain(repo, 'b')?.reason ?? '', /^这个会话跑的整组已经结束（失败），还没看结果/)
    post('PostToolUseFailure', {})
    assert.equal(stopAgain(repo, 'b'), undefined)
  })

  test('整组还在跑时拦下来', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'c', cwd: repo }, Date.now(), 'claude')
    const store = new Store(join(repo, '.git'))
    // 和 testpace full 一样按 git 给的根目录登记（macOS 上临时目录的真实路径在 /private 下）
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    assert.equal(store.claim({ id: 'r1', kind: 'full', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), session: 'c', log: '/dev/null' }), undefined)
    try {
      assert.match(stop(repo, 'c')?.reason ?? '', /^这个工作区的整组还在跑（开始于 .+，已 \d+秒）/)
      assert.equal(stop(repo, 'c'), undefined, '还在跑时只拦一次')
      // 别的会话想跑整组，发现已经在跑：它等着用这次的结果，也要拦
      handle({ hook_event_name: 'SessionStart', session_id: 'c2', cwd: repo }, Date.now(), 'claude')
      assert.equal(testpace(repo, ['full'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'c2' }).code, 3)
      assert.match(stop(repo, 'c2')?.reason ?? '', /^这个工作区的整组还在跑/)
      handle({ hook_event_name: 'SessionStart', session_id: 'c3', cwd: repo }, Date.now(), 'claude')
      assert.equal(stop(repo, 'c3'), undefined, '没起也没等的会话不管')
    } finally {
      store.release(root, 'r1')
    }
  })

  // Claude Code 里 testpace full 这条命令跑完（或放到后台）时发的 PostToolUse
  const ranFull = (repo: string, session: string, command: string, input: Record<string, unknown> = {}, response: unknown = {}): unknown =>
    handle({ hook_event_name: 'PostToolUse', session_id: session, cwd: repo, tool_name: 'Bash', tool_input: { command, ...input }, tool_response: response }, Date.now(), 'claude')
  // Claude Code 的 Stop 带着这时还在的后台任务；先清掉拦过的记录，看这时拦不拦
  const stopWithTasks = (repo: string, session: string, types: string[]): Output => {
    const store = new Store(join(repo, '.git'))
    store.saveSession(session, { ...store.session(session, Date.now()), blocked: [], blockedActs: {} })
    return handle({ hook_event_name: 'Stop', session_id: session, cwd: repo, background_tasks: types.map(type => ({ type })) }, Date.now(), 'claude') as Output
  }

  test('会话把 testpace full 放到 Claude Code 后台、那条后台命令还在：整组还在跑也不拦，改了代码没跑 focused 也先不问；后台命令已经不在了照拦整组还在跑', () => {
    const repo = sampleRepo()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const store = new Store(join(repo, '.git'))
    // 放到后台的两种：agent 要的 run_in_background，Claude Code 自己转到后台（tool_response 里有后台任务号）
    const ways: Array<[string, Record<string, unknown>, unknown]> = [
      ['bg-in', { run_in_background: true }, {}],
      ['bg-task', {}, { backgroundTaskId: 'task1' }],
    ]
    for (const [session, input, response] of ways) {
      handle({ hook_event_name: 'SessionStart', session_id: session, cwd: repo }, Date.now(), 'claude')
      edit(repo, session, `// ${session} 改的\n`)
      ranFull(repo, session, 'testpace full > /tmp/full.log 2>&1', input, response)
      assert.equal(store.claim({ id: `r-${session}`, kind: 'full', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), session, log: '/dev/null' }), undefined)
      try {
        assert.equal(stopWithTasks(repo, session, ['shell']), undefined, session)
        // 命令里自己又 & 到后台、或后台命令先退出了：整组结束时没人叫醒会话
        assert.match(stopWithTasks(repo, session, [])?.reason ?? '', /^这个工作区的整组还在跑（开始于 .+，已 \d+秒）/, session)
        assert.match(stopWithTasks(repo, session, ['monitor'])?.reason ?? '', /^这个工作区的整组还在跑/, `${session}：只有监视器不算`)
      } finally {
        store.release(root, `r-${session}`)
      }
    }
  })

  test('最近一次在前台起整组的（比如 nohup testpace full &）、等着用别人整组结果的会话：Stop 时有别的后台命令也照拦整组还在跑', () => {
    const repo = sampleRepo()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const store = new Store(join(repo, '.git'))
    handle({ hook_event_name: 'SessionStart', session_id: 'fg', cwd: repo }, Date.now(), 'claude')
    ranFull(repo, 'fg', 'testpace full', { run_in_background: true })
    ranFull(repo, 'fg', 'nohup testpace full > /tmp/full.log 2>&1 &')
    assert.equal(store.claim({ id: 'r1', kind: 'full', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), session: 'fg', log: '/dev/null' }), undefined)
    try {
      // 后台的是开发服务这类别的命令，整组结束时不会叫醒会话
      assert.match(stopWithTasks(repo, 'fg', ['shell'])?.reason ?? '', /^这个工作区的整组还在跑/)

      // 等别人整组的会话：它那条 testpace full 发现已经在跑就退出了（退出码 3），放在后台也不会等到整组结束
      handle({ hook_event_name: 'SessionStart', session_id: 'wt', cwd: repo }, Date.now(), 'claude')
      assert.equal(testpace(repo, ['full'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'wt' }).code, 3)
      ranFull(repo, 'wt', 'testpace full', { run_in_background: true })
      assert.match(stopWithTasks(repo, 'wt', ['shell'])?.reason ?? '', /^这个工作区的整组还在跑/)
    } finally {
      store.release(root, 'r1')
    }
  })

  test('放到 Claude Code 后台的整组跑完、会话还没看结果：后台命令还在也拦一次', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'bg-done', cwd: repo }, Date.now(), 'claude')
    ranFull(repo, 'bg-done', 'testpace full', { run_in_background: true })
    assert.equal(fullIn(repo, 'bg-done'), 0)
    const stopShell = (): Output =>
      handle({ hook_event_name: 'Stop', session_id: 'bg-done', cwd: repo, background_tasks: [{ type: 'shell' }] }, Date.now(), 'claude') as Output
    assert.match(stopShell()?.reason ?? '', /^这个会话跑的整组已经结束（通过），还没看结果/)
    assert.equal(stopShell(), undefined, '同一次整组只拦一次')
  })

  test('等着用别人整组结果的会话：跑完还没看结果时也拦', () => {
    const repo = sampleRepo()
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    handle({ hook_event_name: 'SessionStart', session_id: 'w', cwd: repo }, Date.now(), 'claude')
    new Store(join(repo, '.git')).appendRun({
      id: 'r2', kind: 'full', worktree: root, tree: 't', treeAtEnd: 't', startedAt: Date.now() - 2000, durationMs: 1000,
      exitCode: 0, result: 'pass', session: 'a', waiting: ['w'], log: '/dev/null',
    })
    assert.match(stop(repo, 'w')?.reason ?? '', /^这个会话等的整组已经结束（通过），还没看结果/)
    testpace(repo, ['status'], { ...ENV, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'w' })
    assert.equal(stop(repo, 'w'), undefined)
  })

  test('这个会话登记的批量合并（testpace land）在等结果：收尾拦一次，说要等 testpace land 的结果；放到 Claude Code 后台、后台命令还在时不拦；别的会话不管', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const store = new Store(join(repo, '.git'))
    handle({ hook_event_name: 'SessionStart', session_id: 'land-s', cwd: repo }, Date.now(), 'claude')
    handle({ hook_event_name: 'SessionStart', session_id: 'land-s2', cwd: repo }, Date.now(), 'claude')
    // 和 testpace land 登记的一样（测试进程自己当作等着的那个进程）
    const marker = { id: 'land1', kind: 'land', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), session: 'land-s', branch: 'feat', commit: 'c0ffee', log: '/dev/null' }
    assert.equal(store.claim(marker), undefined)
    try {
      assert.match(stop(repo, 'land-s')?.reason ?? '', /^这个工作区的分支 feat 登记了批量合并，还在等结果（登记于 .+，已等 \d+秒）。结论要等 testpace land 的结果/)
      assert.equal(stop(repo, 'land-s'), undefined, '只拦一次')
      assert.equal(stop(repo, 'land-s2'), undefined, '别的会话登记的不管')

      ranFull(repo, 'land-s', 'testpace land', { run_in_background: true })
      assert.equal(stopWithTasks(repo, 'land-s', ['shell']), undefined, '结束时 Claude Code 会叫醒会话')
      assert.match(stopWithTasks(repo, 'land-s', [])?.reason ?? '', /^这个工作区的分支 feat 登记了批量合并，还在等结果/, '后台命令已经不在了')
    } finally {
      store.release(root, 'land1')
    }
  })

  test('别的会话、或不在 Claude Code 里起的整组不管', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'd', cwd: repo }, Date.now(), 'claude')
    assert.equal(fullIn(repo, 'other'), 0)
    assert.equal(stop(repo, 'd'), undefined)
    change(repo)
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.equal(stop(repo, 'd'), undefined)
    assert.match(stop(repo, 'other')?.reason ?? '', /^这个会话跑的整组已经结束/)
  })

  test('这个会话改了代码、当前内容没跑过 focused：收尾时拦一次，让跑 testpace focused，说明"留到合并"说的是改没过的测试；同一份内容只拦一次，改了又没跑再拦', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p1', cwd: repo }, Date.now(), 'claude')
    assert.equal(stop(repo, 'p1'), undefined, '没改东西不拦')
    edit(repo, 'p1')
    const first = stop(repo, 'p1')
    assert.equal(first?.decision, 'block')
    assert.match(first?.reason ?? '', /^这个会话改了代码，当前内容还没跑过 testpace focused。向用户汇报之前跑一次。/)
    assert.match(first?.reason ?? '', /因为这次改了需求才不过的留到合并时改，focused 照样每轮跑；"留到合并"说的是改那些没过的测试，不是不跑测试。/)
    assert.equal(stop(repo, 'p1'), undefined, '同一份内容只拦一次')
    edit(repo, 'p1', '// 又改了\n')
    assert.match(stop(repo, 'p1')?.reason ?? '', NOT_FOCUSED, '改了以后又没跑，再拦')
  })

  test('和会话起点比只改了 ignore 里的路径，不拦', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p2', cwd: repo }, Date.now(), 'claude')
    writeFileSync(join(repo, 'docs', 'more.md'), '说明\n')
    assert.equal(stop(repo, 'p2'), undefined)
  })

  test('当前内容跑过 focused（fast 没过也算）或整组的不拦；只单独跑了 testpace files 的照样拦；相对跑过的内容只改了 ignore 路径的不拦', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p3', cwd: repo }, Date.now(), 'claude')
    edit(repo, 'p3')
    assert.equal(focused(repo).code, 0)
    assert.equal(stop(repo, 'p3'), undefined)
    writeFileSync(join(repo, 'docs', 'more.md'), '说明\n')
    assert.equal(stop(repo, 'p3'), undefined, '相对跑过的内容只改了 ignore 路径')

    edit(repo, 'p3', '// 只跑 files\n')
    assert.equal(testpace(repo, ['files', 'tests/price.test.mjs']).code, 0)
    assert.match(stop(repo, 'p3')?.reason ?? '', NOT_FOCUSED, '单独跑的 testpace files 不算')

    edit(repo, 'p3', 'export const = 1\n')
    const failed = focused(repo)
    assert.equal(failed.code, 1, failed.out)
    assert.match(failed.out, /^fast 失败/m)
    assert.equal(stop(repo, 'p3'), undefined, 'fast 没过也算跑过')

    sh(repo, 'git checkout -q src/price.mjs')
    edit(repo, 'p3', '// 跑整组\n')
    assert.equal(testpace(repo, ['full']).code, 0)
    assert.equal(stop(repo, 'p3'), undefined, '整组跑过的不拦')
  })

  test('测试写出了没被 git 忽略的文件：focused 里相关测试跑完时的内容、整组跑完时的内容也算跑过；单独跑 testpace files 跑完时的内容不算', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p4', cwd: repo }, Date.now(), 'claude')
    editing(repo, 'p4', 'tests/writes.test.mjs')
    writeFileSync(join(repo, 'tests', 'writes.test.mjs'), "import { writeFileSync } from 'node:fs'\nimport { test } from 'node:test'\ntest('写出一个文件', () => writeFileSync('written.txt', '写出来的\\n'))\n")
    const layermap = fakeLayermap({
      files: [{ path: 'tests/writes.test.mjs', status: 'ADDED' }],
      tests: [{ path: 'tests/writes.test.mjs', rank: 0, why: 'changed in this diff' }],
      unmapped: [],
      incomplete: [],
      runBy: { changed: [], truncated: false },
      data: { columns: [], tests: [] },
    })
    assert.equal(focused(repo, layermap).code, 0)
    const related = runs(repo).at(-1)!
    assert.deepEqual([related.kind, related.files], ['files', ['tests/writes.test.mjs']])
    assert.notEqual(related.treeAtEnd, related.tree, '测试写出了文件，跑完时的内容和开始时不一样')
    assert.equal(stop(repo, 'p4'), undefined)

    rmSync(join(repo, 'written.txt'))
    edit(repo, 'p4')
    assert.equal(testpace(repo, ['files', 'tests/writes.test.mjs']).code, 0)
    assert.match(stop(repo, 'p4')?.reason ?? '', NOT_FOCUSED)

    rmSync(join(repo, 'written.txt'))
    edit(repo, 'p4', '// 跑整组\n')
    // 跑的过程中内容变了，整组不算通过；停止门只看跑没跑
    const whole = testpace(repo, ['full'])
    assert.match(whole.out, /跑的过程中代码改过，这次不算通过记录。变了的文件：written\.txt/)
    const full = runs(repo).at(-1)!
    assert.equal(full.kind, 'full')
    assert.notEqual(full.treeAtEnd, full.tree)
    assert.equal(stop(repo, 'p4'), undefined)
  })

  test('没有这个会话在这里的起点（会话是装上新版之前开始的）：不拦，从这时算起；之后再改又没跑照常拦', () => {
    const repo = sampleRepo()
    change(repo)
    assert.equal(stop(repo, 'late'), undefined)
    edit(repo, 'late', '// 又改了\n')
    assert.match(stop(repo, 'late')?.reason ?? '', NOT_FOCUSED)
  })

  test('没接入 testpace、或 testpace.json 写坏了：这一项不管', () => {
    const broken = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p5', cwd: broken }, Date.now(), 'claude')
    change(broken)
    writeFileSync(join(broken, 'testpace.json'), '{')
    assert.equal(stop(broken, 'p5')?.decision, undefined)

    const outside = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'p6', cwd: outside }, Date.now(), 'claude')
    change(outside)
    rmSync(join(outside, 'testpace.json'))
    assert.equal(stop(outside, 'p6'), undefined)
  })

  test('本地或远程默认分支在会话里有了没测过的提交，提示用户一次', () => {
    const repo = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'e', cwd: repo }, Date.now(), 'claude')
    change(repo)
    commit(repo, '用户在终端里提交')
    // 这份内容跑过 focused：停止门里"跑测试"那一项不拦，这里只看给用户的提示
    focused(repo)
    const head = sh(repo, 'git rev-parse --short=10 HEAD').trim()
    const first = stop(repo, 'e')
    assert.equal(first?.systemMessage, `testpace：main 的最新提交 ${head} 没有整组通过记录（可能不是 agent 提交的（合并门只管 agent 的命令），或者合并门没装上）。`)
    assert.equal(first?.decision, undefined, '只提示，不拦')
    assert.equal(stop(repo, 'e'), undefined, '同一个提交只提示一次')
    // 推送别的分支到默认分支、在 GitHub 上合并 PR：本地 main 没动，fetch 之后 origin/main 有了没测过的提交
    sh(repo, 'git checkout -qb feature')
    change(repo, '// 推到远程\n')
    commit(repo, 'pushed')
    focused(repo)
    sh(repo, 'git update-ref refs/remotes/origin/main HEAD')
    const pushed = sh(repo, 'git rev-parse --short=10 HEAD').trim()
    assert.equal(stop(repo, 'e')?.systemMessage, `testpace：origin/main 的最新提交 ${pushed} 没有整组通过记录（可能是推送了别的分支到默认分支，或者在 GitHub 上合并了 PR）。`)
    assert.equal(testpace(repo, ['full']).code, 0)
    change(repo, '// 测过再推\n')
    commit(repo, 'tested')
    assert.equal(testpace(repo, ['full']).code, 0)
    sh(repo, 'git update-ref refs/remotes/origin/main HEAD')
    assert.equal(stop(repo, 'e'), undefined, '测过的不提示')
  })

  test('默认分支的新提交和合并门一样按提交里的 testpace.json 判断，工作区里的文件不影响', () => {
    const repo = sampleRepo()
    assert.equal(testpace(repo, ['full']).code, 0)
    handle({ hook_event_name: 'SessionStart', session_id: 'f', cwd: repo }, Date.now(), 'claude')
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'note.md'), '说明\n')
    commit(repo, '只改了提交里 ignore 的路径')
    writeFileSync(join(repo, 'testpace.json'), '{')
    assert.equal(stop(repo, 'f'), undefined, '工作区里的 testpace.json 写坏了，照样按提交里的 ignore 算')
    // 提交里去掉、工作区里留着（记进 .git/info/exclude，git add -A 不再带上它）
    sh(repo, 'git checkout -q testpace.json && git rm -q --cached testpace.json && echo testpace.json >> .git/info/exclude')
    commit(repo, '提交里去掉了 testpace.json')
    assert.match(stop(repo, 'f')?.systemMessage ?? '', /^testpace：main 的最新提交 [0-9a-f]{10} 没有整组通过记录/, '会话开始时提交里还有')

    // 提交里从来没有 testpace.json（工作区里刚写好还没提交）：合并门不管，这里也不提示
    const fresh = sampleRepo()
    sh(fresh, 'git rm -q --cached testpace.json && echo testpace.json >> .git/info/exclude')
    commit(fresh, '还没接入')
    handle({ hook_event_name: 'SessionStart', session_id: 'g', cwd: fresh }, Date.now(), 'claude')
    change(fresh)
    sh(fresh, `git add src && git -c user.name=t -c user.email=t@t commit -qm '只提交代码'`)
    focused(fresh)
    assert.equal(stop(fresh, 'g'), undefined)
  })
})

describe('停止门：提交了还没合', () => {
  const NUDGE = '这些改动都还没经过合并时的整组，接入了 testcraft 的，测试也要合并时才写'

  /** 示例项目副本，切到分支 branch 上再开始会话。 */
  function onBranch(session: string, branch = 'feat'): string {
    const repo = sampleRepo()
    sh(repo, `git checkout -qb ${branch}`)
    handle({ hook_event_name: 'SessionStart', session_id: session, cwd: repo }, Date.now(), 'claude')
    return repo
  }

  /** 往文件末尾加一行（没有就新建）。 */
  function touch(repo: string, file: string, text = '// 改过\n'): void {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    appendFileSync(join(repo, file), text)
  }

  /** 会话跑 git commit：先发这条命令的 PreToolUse（会话在这里动了手），再真的提交。 */
  function commitBy(repo: string, session: string, message: string, kind: AgentKind = 'claude'): void {
    handle({ hook_event_name: 'PreToolUse', session_id: session, cwd: repo, tool_name: 'Bash', tool_input: { command: `git commit -qam '${message}'` } }, Date.now(), kind)
    commit(repo, message)
  }

  /** 改 src/price.mjs，会话再提交。 */
  function commitChange(repo: string, session: string, message: string, kind: AgentKind = 'claude'): void {
    touch(repo, 'src/price.mjs', `// ${message}\n`)
    commitBy(repo, session, message, kind)
  }

  /** 第一个提交那天（git 按提交时的时区写出来的日期）。 */
  const firstDay = (repo: string, base = 'main'): string => sh(repo, `git log --reverse --format=%cd --date=short ${base}..HEAD`).split('\n')[0]!

  /** "该合了"那一项摆出来的事实。 */
  const facts = (branch: string, count: number, since: string, files: number, list: string): string =>
    `分支 ${branch} 攒了 ${count} 个提交没合进 main（从 ${since} 起，改了 ${files} 个文件）：${list}`

  /** 停止门给出的、和"该合了"那一项有关的：拦不拦、给 agent 的话里事实那一段（到固定的说明之前）、给用户的话里"gatelight："那一行。 */
  function told(output: Output): { decision?: string; reason?: string; notice?: string } {
    return {
      decision: output?.decision,
      reason: output?.reason?.split(NUDGE)[0],
      // 默认分支动了时给用户的话里另有 testpace 的提示
      notice: output?.systemMessage?.split('\n').find(line => line.startsWith('gatelight：')),
    }
  }

  /** 提醒该合了：给 agent 的话以"这个会话提交了。"开头摆出事实，给用户的那一行以"gatelight："开头、同样的事实、以"每件事做完就合。"结尾。 */
  const nudge = (said: string): ReturnType<typeof told> => ({
    decision: 'block',
    reason: `这个会话提交了。${said}。`,
    notice: `gatelight：${said}。${NUDGE}。每件事做完就合。`,
  })

  /** 这一项没提醒：不拦，给用户的话里也没有"gatelight："那一行。 */
  const quiet = (output: Output): unknown[] => [output?.reason, told(output).notice]

  test('会话在功能分支上提交了改代码的提交、工作区干净、没合进默认分支：拦一次，摆出分支、个数、从哪天起、改了几个文件、各提交说明开头；同时给用户看一行；只改 ignore 路径的文件不算进文件数', () => {
    const repo = onBranch('u1')
    assert.equal(stop(repo, 'u1'), undefined, '还没提交')
    commitChange(repo, 'u1', '改价格：第一步')
    touch(repo, 'src/price.mjs')
    touch(repo, 'src/discount.mjs')
    touch(repo, 'docs/more.md', '说明\n')
    commitBy(repo, 'u1', '加折扣，顺便写说明')
    focused(repo)
    assert.deepEqual(told(stop(repo, 'u1')), nudge(facts('feat', 2, firstDay(repo), 2, '改价格、加折扣')))
  })

  test('同一个 HEAD 只拦一次；再提交一个又拦一次，个数跟着变多', () => {
    const repo = onBranch('u2')
    commitChange(repo, 'u2', '改价格')
    focused(repo)
    assert.deepEqual(told(stop(repo, 'u2')), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
    assert.equal(stop(repo, 'u2'), undefined, '同一个 HEAD 只拦一次')
    commitChange(repo, 'u2', '再改一处')
    focused(repo)
    assert.deepEqual(told(stop(repo, 'u2')), nudge(facts('feat', 2, firstDay(repo), 1, '改价格、再改一处')))
  })

  test('提交了、当前内容又没跑过 focused：先拦跑 focused，下一次才轮到该合了，再下一次不拦', () => {
    const repo = onBranch('u3')
    commitChange(repo, 'u3', '改价格')
    const first = stop(repo, 'u3')
    assert.match(first?.reason ?? '', NOT_FOCUSED)
    assert.equal(first?.systemMessage, undefined, '跑 focused 那一项没有给用户的那一行')
    assert.deepEqual(told(stop(repo, 'u3')), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
    assert.equal(stop(repo, 'u3'), undefined)
  })

  test('不提醒：在默认分支上、在 merge/ 开头的合并分支上、detached HEAD、提交只改了 ignore 路径', () => {
    const main = sampleRepo()
    handle({ hook_event_name: 'SessionStart', session_id: 'q1', cwd: main }, Date.now(), 'claude')
    commitChange(main, 'q1', '直接在 main 上改')
    focused(main)
    assert.deepEqual(quiet(stop(main, 'q1')), [undefined, undefined], '默认分支上')

    const merging = onBranch('q2', 'merge/20261127-feat')
    commitChange(merging, 'q2', '合并分支上的提交')
    focused(merging)
    assert.equal(stop(merging, 'q2'), undefined, '合并分支上')

    const detached = onBranch('q3')
    commitChange(detached, 'q3', '改价格')
    focused(detached)
    sh(detached, 'git checkout -q --detach')
    assert.equal(stop(detached, 'q3'), undefined, 'detached HEAD')
    sh(detached, 'git checkout -q feat')
    assert.deepEqual(told(stop(detached, 'q3')), nudge(facts('feat', 1, firstDay(detached), 1, '改价格')))

    const docs = onBranch('q4')
    touch(docs, 'docs/more.md', '说明\n')
    commitBy(docs, 'q4', '只写说明')
    assert.equal(stop(docs, 'q4'), undefined, '提交只改了 ignore 路径')
  })

  test('工作区还有没提交的代码改动时不提醒；没提交的只有 ignore 路径的照样提醒', () => {
    const repo = onBranch('w1')
    commitChange(repo, 'w1', '改价格')
    touch(repo, 'src/price.mjs', '// 还在改\n')
    focused(repo)
    assert.equal(stop(repo, 'w1'), undefined, '这件事还在做')
    sh(repo, 'git checkout -q src/price.mjs')
    touch(repo, 'docs/more.md', '说明\n')
    focused(repo)
    assert.deepEqual(told(stop(repo, 'w1')), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
  })

  test('这个工作区登记着批量合并（testpace land）、在等结果：不提醒该合了；登记没了照常提醒', () => {
    const repo = onBranch('land-u')
    commitChange(repo, 'land-u', '改价格')
    focused(repo)
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const store = new Store(join(repo, '.git'))
    const marker = { id: 'land1', kind: 'land', pid: process.pid, worktree: root, tree: 't', startedAt: Date.now(), branch: 'feat', commit: 'c0ffee', log: '/dev/null' }
    assert.equal(store.claim(marker), undefined)
    try {
      assert.deepEqual(quiet(stop(repo, 'land-u')), [undefined, undefined])
    } finally {
      store.release(root, 'land1')
    }
    assert.deepEqual(told(stop(repo, 'land-u')), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
  })

  test('会话起点以来 HEAD 没动不提醒：分支上的提交时间晚于会话开始也一样', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    touch(repo, 'src/price.mjs')
    // 提交时间排在会话开始以后（比如别的会话刚提交的）：只靠 HEAD 没动认出不是这个会话提交的
    sh(repo, `git add -A && GIT_COMMITTER_DATE=@${Math.floor(Date.now() / 1000) + 3600} git commit -qm '会话开始前就在的提交'`)
    handle({ hook_event_name: 'SessionStart', session_id: 'h1', cwd: repo }, Date.now(), 'claude')
    assert.equal(stop(repo, 'h1'), undefined)
  })

  test('合进本地默认分支或 origin 上默认分支的提交算合了：只推到 origin 也算', () => {
    const repo = onBranch('m1')
    commitChange(repo, 'm1', '第一件')
    commitChange(repo, 'm1', '第二件')
    focused(repo)
    sh(repo, 'git update-ref refs/heads/main HEAD~1')
    assert.deepEqual(told(stop(repo, 'm1')), nudge(facts('feat', 1, sh(repo, 'git log -1 --format=%cd --date=short').trim(), 1, '第二件')))
    sh(repo, 'git update-ref refs/remotes/origin/main HEAD')
    assert.deepEqual(quiet(stopAgain(repo, 'm1')), [undefined, undefined], '推到了 origin/main')
  })

  test('照合并技能在另一个 worktree 建 merge/ 分支、--no-ff 合进功能分支后，从功能分支收尾不提醒；别的分支上有这些提交不算', () => {
    const repo = onBranch('m2')
    commitChange(repo, 'm2', '改价格')
    focused(repo)
    sh(repo, 'git branch backup')
    assert.deepEqual(told(stop(repo, 'm2')), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
    const merging = join(tempDir('testpace-merge-'), 'merge')
    sh(repo, `git worktree add -q -b merge/20261127-feat ${merging} main && cd ${merging} && git merge -q --no-ff --no-edit feat`)
    assert.equal(stopAgain(repo, 'm2'), undefined)
  })

  test('会话只是换到一个分支、分支上的提交都早于会话开始：不提醒；会话自己再提交一个后提醒，旧提交一起列出、算进个数，从最早那个旧提交那天起', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb other')
    touch(repo, 'src/price.mjs')
    sh(repo, "git add -A && GIT_COMMITTER_DATE=2026-11-01T10:00:00 GIT_AUTHOR_DATE=2026-11-01T10:00:00 git commit -qm '旧的：别的会话做的'")
    touch(repo, 'src/price.mjs', '// 第二个旧的\n')
    sh(repo, "git add -A && GIT_COMMITTER_DATE=2026-11-02T10:00:00 GIT_AUTHOR_DATE=2026-11-02T10:00:00 git commit -qm '又一个旧的'")
    sh(repo, 'git checkout -q main')
    handle({ hook_event_name: 'SessionStart', session_id: 'o1', cwd: repo }, Date.now(), 'claude')
    handle({ hook_event_name: 'PreToolUse', session_id: 'o1', cwd: repo, tool_name: 'Bash', tool_input: { command: 'git checkout -q other' } }, Date.now(), 'claude')
    sh(repo, 'git checkout -q other')
    focused(repo)
    assert.equal(stop(repo, 'o1'), undefined, '只是换了分支')
    touch(repo, 'src/new.mjs')
    commitBy(repo, 'o1', '我的')
    focused(repo)
    assert.deepEqual(told(stop(repo, 'o1')), nudge(facts('other', 3, '2026-11-01', 2, '旧的、又一个旧的、我的')))
  })

  test('超过 8 个提交时只列前 8 个说明开头、后面写"等 N 个"，从旧到新', () => {
    const repo = onBranch('l1')
    for (let i = 1; i <= 10; i++) commitChange(repo, 'l1', `第 ${i} 件：细节`)
    focused(repo)
    const list = `${Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 件`).join('、')} 等 10 个`
    assert.deepEqual(told(stop(repo, 'l1')), nudge(facts('feat', 10, firstDay(repo), 1, list)))
  })

  test('说明开头取到第一个冒号、逗号、句号、分号为止（全角半角都算），超过 24 个字截断加"…"', () => {
    const repo = onBranch('t1')
    const exactly24 = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯'
    const subjects = ['fix(price): rounding', '加折扣，顺便改文案', 'v1.2.3, bump', '整理。再说', '拆文件；补注释', 'lint; format', exactly24, `${exactly24}辰`]
    for (const subject of subjects) commitChange(repo, 't1', subject)
    focused(repo)
    const list = ['fix(price)', '加折扣', 'v1.2.3', '整理', '拆文件', 'lint', exactly24, `${exactly24}…`].join('、')
    assert.deepEqual(told(stop(repo, 't1')), nudge(facts('feat', 8, firstDay(repo), 1, list)))
  })

  test('会话从仓库外开始、用改文件的工具改过那个仓库时提醒，话里带仓库路径；只 cd 进去看过的不提醒', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    const root = sh(repo, 'git rev-parse --show-toplevel').trim()
    const parent = tempDir('testpace-parent-')
    handle({ hook_event_name: 'SessionStart', session_id: 'r1', cwd: parent }, Date.now(), 'claude')
    handle({ hook_event_name: 'PreToolUse', session_id: 'r1', cwd: parent, tool_name: 'Bash', tool_input: { command: `cd ${repo} && ls` } }, Date.now(), 'claude')
    touch(repo, 'src/price.mjs', '// 改价格\n')
    commit(repo, '改价格')
    focused(repo)
    assert.equal(stop(parent, 'r1'), undefined, '只 cd 进去看过')
    handle({ hook_event_name: 'PreToolUse', session_id: 'r1', cwd: parent, tool_name: 'Edit', tool_input: { file_path: join(repo, 'src', 'price.mjs'), new_string: '// x' } }, Date.now(), 'claude')
    assert.deepEqual(told(stop(parent, 'r1')), nudge(`${root} 的${facts('feat', 1, firstDay(repo), 1, '改价格')}`))
  })

  test('Codex 和 Claude Code 用同一种格式：拦下来的同时也有给用户的那一行', () => {
    const repo = sampleRepo()
    sh(repo, 'git checkout -qb feat')
    handle({ hook_event_name: 'SessionStart', session_id: 'x1', cwd: repo }, Date.now(), 'codex')
    commitChange(repo, 'x1', '改价格', 'codex')
    focused(repo)
    assert.deepEqual(told(handle({ hook_event_name: 'Stop', session_id: 'x1', cwd: repo }, Date.now(), 'codex') as Output), nudge(facts('feat', 1, firstDay(repo), 1, '改价格')))
  })
})

describe('停止门：只为会话自己干的活拦', () => {
  const bash = (cwd: string, command: string, session: string): unknown =>
    handle({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'Bash', tool_input: { command } }, Date.now(), 'claude')
  const start = (cwd: string, session: string): unknown => handle({ hook_event_name: 'SessionStart', session_id: session, cwd }, Date.now(), 'claude')

  /** 示例项目副本和它的另一个工作区（git worktree，分支 other）。 */
  function twoWorktrees(): { home: string; other: string; otherRoot: string } {
    const home = sampleRepo()
    const other = join(tempDir('testpace-wt-'), 'other')
    sh(home, `git worktree add -q -b other ${other}`)
    return { home, other, otherRoot: sh(other, 'git rev-parse --show-toplevel').trim() }
  }

  test('会话所在目录按第一次见到时 hook 给的目录认：cd 进别的工作区后、压缩恢复后 SessionStart 带着那里的目录也不变；只在那里看过、那里后来被别人改了不拦，在那里用改文件的工具改过的照拦', () => {
    const { home, other, otherRoot } = twoWorktrees()
    start(home, 'home-1')
    bash(home, `cd ${other}`, 'home-1')
    // Claude Code 里 cd 会留住：之后 hook 给的 cwd 是另一个工作区
    bash(other, 'ls src && git status', 'home-1')
    change(other, '// 别的会话改的\n')
    assert.equal(stop(other, 'home-1'), undefined, '只 cd 进去看过')
    start(other, 'home-1')
    change(other, '// 压缩后别的会话又改了\n')
    assert.equal(stop(other, 'home-1'), undefined, '压缩、恢复后再来的 SessionStart 不改所在目录')

    // 所在目录照旧是第一次的工作区：在那里改了没跑，hook 给的 cwd 是别处也按所在目录问，话里不写仓库路径
    editing(home, 'home-1', 'src/price.mjs', other)
    change(home)
    assert.match(stop(other, 'home-1')?.reason ?? '', /^这个会话改了代码，当前内容还没跑过 testpace focused/)

    editing(other, 'home-1', 'src/price.mjs', other)
    change(other, '// 会话自己用 Edit 改的\n')
    assert.match(stop(other, 'home-1')?.reason ?? '', new RegExp(`^这个会话在 ${otherRoot} 改了代码，当前内容还没跑过 testpace focused`), '用改文件的工具改过的工作区照拦')
  })

  test('Codex 的 apply_patch 也算改文件：会话在自己的目录里，用补丁改了别的工作区，收尾时为那边拦', () => {
    const { home, other, otherRoot } = twoWorktrees()
    handle({ hook_event_name: 'SessionStart', session_id: 'cx', cwd: home }, Date.now(), 'codex')
    // 补丁里的路径相对会话所在目录，也可以写绝对路径；一段补丁里可以有几个文件
    const patch = ['*** Begin Patch', '*** Add File: notes.md', '+说明', `*** Update File: ${join(other, 'src/price.mjs')}`, '@@', '+// 改过', '*** End Patch', ''].join('\n')
    assert.equal(handle({ hook_event_name: 'PreToolUse', session_id: 'cx', cwd: home, tool_name: 'apply_patch', tool_input: { command: patch } }, Date.now(), 'codex'), undefined)
    change(other)
    const out = handle({ hook_event_name: 'Stop', session_id: 'cx', cwd: home }, Date.now(), 'codex') as Output
    assert.equal(out?.decision, 'block')
    assert.match(out?.reason ?? '', new RegExp(`^这个会话在 ${otherRoot} 改了代码，当前内容还没跑过 testpace focused`))
  })

  test('会话在工作区没动过手：同一个工作区里别的会话、用户改了内容不拦它；会话在那里跑了不只是看的命令后照拦', () => {
    const repo = sampleRepo()
    start(repo, 'idle-1')
    start(repo, 'idle-2')
    edit(repo, 'idle-1', '// idle-1 改的\n')
    change(repo, '// 用户改的\n')
    assert.equal(stop(repo, 'idle-2'), undefined)
    assert.match(stop(repo, 'idle-1')?.reason ?? '', NOT_FOCUSED, '改的那个会话照拦')
    bash(repo, 'npm install', 'idle-2')
    assert.match(stop(repo, 'idle-2')?.reason ?? '', NOT_FOCUSED)
  })

  test('只看的命令不算动手（读文件、搜索、只看的 git 子命令、gatelight 只做检查的子命令，写到 /dev/null 的重定向）；一条命令里有一部分不只是看、往文件里写的重定向、会写配置的命令算动手', () => {
    const repo = sampleRepo()
    let n = 0
    /** 新会话在仓库里只跑这一条命令，之后别人改了内容：停止门拦不拦它。 */
    const blocksAfter = (command: string): boolean => {
      const session = `look-${n++}`
      start(repo, session)
      bash(repo, command, session)
      change(repo, `// 别人改的 ${n}\n`)
      return NOT_FOCUSED.test(stop(repo, session)?.reason ?? '')
    }
    const reads = [
      'ls src && cat src/price.mjs | head -3 | wc -l',
      'rg price src; grep -rn price . | tail -5',
      'find . -name "*.mjs" -type f',
      "sed -n '1,5p' src/price.mjs | sort",
      'git status && git -C . log -1 --oneline && git --no-pager diff --stat',
      'git -c core.pager=cat show HEAD && git blame src/price.mjs',
      'testpace focused 2>&1 | tail -5',
      'testpace files tests/price.test.mjs; testpace status; testpace report',
      'modwall check && modwall status && modwall db check',
      'codekeep check; testcraft checklist; testcraft status',
      'ls > /dev/null 2>&1',
    ]
    for (const command of reads) assert.equal(blocksAfter(command), false, command)
    const acts = [
      'git status && npm install',
      "sed -i '' 's/a/b/' src/price.mjs",
      'echo x > src/new.mjs',
      'echo x >> notes.txt',
      'cat <<EOF > src/n.mjs\nhi\nEOF',
      'git log > log.txt',
      'find . -name x -delete',
      'find . -name x -exec rm {} +',
      'sort -o a.txt a.txt',
      'git commit -qm x',
      'modwall init',
      'npm install',
    ]
    for (const command of acts) assert.equal(blocksAfter(command), true, command)
  })

  test('为一项拦过之后会话没再动手：同一项内容变了也不再拦；会话再动手后内容又没跑过照拦', () => {
    const repo = sampleRepo()
    start(repo, 'again-1')
    edit(repo, 'again-1')
    assert.match(stop(repo, 'again-1')?.reason ?? '', NOT_FOCUSED)
    // 被拦后只跑了检查，别人接着改
    bash(repo, 'testpace focused 2>&1 | tail -5', 'again-1')
    change(repo, '// 别人改的\n')
    assert.equal(stop(repo, 'again-1'), undefined)
    edit(repo, 'again-1', '// 会话又改了\n')
    assert.match(stop(repo, 'again-1')?.reason ?? '', NOT_FOCUSED)
  })

  test('Claude Code 的 Stop 里有后台的子代理、workflow、队友还在跑时不问模块；只有后台命令、监视器的照问', () => {
    const repo = sampleRepo()
    start(repo, 'bg-1')
    edit(repo, 'bg-1')
    const stopWith = (types: string[]): Output =>
      handle({ hook_event_name: 'Stop', session_id: 'bg-1', cwd: repo, background_tasks: types.map(type => ({ type })) }, Date.now(), 'claude') as Output
    for (const type of ['subagent', 'workflow', 'teammate']) assert.equal(stopWith(['shell', type]), undefined, type)
    assert.match(stopWith(['shell', 'monitor'])?.reason ?? '', NOT_FOCUSED)
  })
})

test('hook 入口：从标准输入读事件，把判断写到标准输出', () => {
  const repo = gatedRepo()
  const run = (input: unknown): string =>
    spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'claude'], { input: JSON.stringify(input), env: ENV, encoding: 'utf8' }).stdout
  const pre = (command: string): string => run({ hook_event_name: 'PreToolUse', session_id: 'x', cwd: repo, tool_name: 'Bash', tool_input: { command } })
  const output = JSON.parse(pre('node scripts/full.mjs'))
  assert.match(output.hookSpecificOutput.additionalContext, /用 testpace 管测试节奏[\s\S]*改用 testpace full/)
  assert.equal(pre('ls'), '', '节奏只说一次')
  // 输入坏了也不挡 agent，但要让人看到出了错
  const broken = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'claude'], { input: '{', env: ENV, encoding: 'utf8' })
  assert.equal(broken.status, 0)
  assert.match(JSON.parse(broken.stdout).systemMessage, /^testpace hook 出错，这次没有检查：/)
  // 没说是哪个 agent：hook 配置写错了，同样不挡但说出来
  const unnamed = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY], { input: '{}', env: ENV, encoding: 'utf8' })
  assert.equal(unnamed.status, 0)
  assert.equal(JSON.parse(unnamed.stdout).systemMessage, 'testpace hook 出错，这次没有检查：不认识的 agent "undefined"')
})

test('hooks.json 把用到的事件都交给入口：工具调用前看执行命令和改文件的工具，调用后只看 Bash', () => {
  const { hooks } = JSON.parse(readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8')) as {
    hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>
  }
  const registered = Object.fromEntries(Object.entries(hooks).map(([event, entries]) => [event, entries.map(entry => entry.matcher ?? '')]))
  assert.deepEqual(registered, { SessionStart: [''], PreToolUse: ['Bash|Edit|Write|MultiEdit'], PostToolUse: ['Bash'], PostToolUseFailure: ['Bash'], Stop: [''] })
  for (const entries of Object.values(hooks)) {
    for (const entry of entries) assert.match(entry.hooks[0]!.command, /"\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/testpace\.ts" claude$/, '说明是 Claude Code')
  }
})
