// 调 LayerMap：只在这里碰它的命令。找命令、跑、读 JSON、出了问题怎么说都在这一处；
// 输出里要哪些事实由用的模块自己读（各模块要的不一样），读不到要的字段就按版本太旧说（tooOld）。
// 不看版本号，按能力判断：没有要的命令、输出不是 JSON 或缺字段，就是版本太旧。版本下限只有这里的一个（固定的版本能写多低归 contract.ts）。
// testpace.json 写了 "layermap" 的，跑那一版（LAYERMAP_VERSION），同一份代码今天明天查出来一样；旧的启动器不认这个变量，
// 所以要核对输出里说的版本，对不上就是拿不到事实。
//
// 出问题时的规则只有一条：命令找不到、没跑成、版本太旧，都拿不到事实，用的模块要退回更严的一边
// （选测试退回跑整组，别的检查算没做完），不能当成"没有问题"。所以这里的结果要么是事实，要么是说明了原因的失败，没有空值。
//
// 底座不自己做代码分析：要 LayerMap 新出的事实，向它提需求、等它发版。

import { spawnSync } from 'node:child_process'
import { contractAt } from './contract.ts'
import { forkPoint } from './git.ts'
import { compareVersions } from './version.ts'

export const LAYERMAP_MINIMUM = '0.1.61'

/**
 * 插件不把命令放进 PATH 的地方怎么有 layermap 命令：Claude Code 把 LayerMap 插件的命令放进它跑命令的 PATH，
 * Codex 的命令、终端、git 钩子里没有，要用 LayerMap 自己放的固定入口（它运行的是本机各个 LayerMap 插件跑的同一版）。
 * 入口由 LayerMap 放、归它管，这里只说怎么放；各处"找不到命令"的提示都接这一句。
 */
export const LAYERMAP_COMMAND = 'Codex 和终端里还要跑一次 npx layermap setup command，在 ~/.local/bin 放上 layermap 命令'

export type LayermapFailure = {
  ok: false
  /** missing：PATH 里没有 layermap 命令；old：版本太旧；failed：它跑了但没跑成。 */
  kind: 'missing' | 'old' | 'failed'
  problem: string
}

/** 跑这次的 LayerMap：版本和建地图的分析器。0.1.60 起的输出里才有。 */
export interface LayermapRun {
  version: string
  analyzer: string
}

/** ranBy：输出里说的跑这次的 LayerMap。 */
export type LayermapAnswer = { ok: true; value: unknown; ranBy?: LayermapRun } | LayermapFailure

/**
 * 检查用的 LayerMap 版本：分叉点上那份 testpace.json 里的 "layermap"，没写或认不出分叉点时没有（跟着本机的版本走）。
 * 它决定检查怎么判，按评判用的配置走"合并后才生效"（judging.ts）：分支上改的版本这次不算，换不了查它自己的那一版。
 */
export function pinnedLayermap(root: string): string | undefined {
  const { commit } = forkPoint(root)
  return commit ? contractAt(root, commit)?.layermap : undefined
}

/** 跑 layermap 的环境：固定了版本的带上 LAYERMAP_VERSION。 */
function runWith(pinned: string | undefined): NodeJS.ProcessEnv {
  return pinned ? { ...process.env, LAYERMAP_VERSION: pinned } : process.env
}

function ranBy(value: unknown): LayermapRun | undefined {
  const by = typeof value === 'object' && value !== null ? (value as { layermap?: unknown }).layermap : undefined
  if (typeof by !== 'object' || by === null) return undefined
  const { version, analyzer } = by as Record<string, unknown>
  return typeof version === 'string' && typeof analyzer === 'string' ? { version, analyzer } : undefined
}

const UPGRADE =
  '升级一次 LayerMap 插件（Claude Code 里是 claude plugin marketplace update layermap 再 claude plugin update layermap@layermap，Codex 里是 codex plugin marketplace upgrade layermap），~/.local/bin 的 layermap 命令再跑一次 npx layermap setup command；之后它自己跟着 npm 的最新版更新。开新会话后再跑'

/**
 * 版本太旧的说法：模块在输出里读不到要的字段时也用它。
 * 新版 LayerMap 自己跟着 npm 的最新版走，只有插件和 setup 放的入口还是旧版时才会太旧，所以这里说的是升一次插件和入口。
 */
export function tooOld(): LayermapFailure {
  return {
    ok: false,
    kind: 'old',
    problem: `layermap 版本太旧，要 ${LAYERMAP_MINIMUM} 以上：${UPGRADE}`,
  }
}

/** 在这个仓库里跑的 layermap 的 --version 输出（给各模块的 status 看）；找不到命令或它没跑成时为 undefined。 */
export function layermapVersion(root: string): string | undefined {
  const r = spawnSync('layermap', ['--version'], { cwd: root, env: runWith(pinnedLayermap(root)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  return r.status === 0 ? r.stdout.trim() : undefined
}

/** 最多等多久：大仓库第一次建地图要几分钟。 */
const TIMEOUT_MS = 600_000

/** 在仓库根目录跑一条 layermap 命令（args 里要带 --json），读回它输出的 JSON。 */
export function layermap(root: string, args: string[]): LayermapAnswer {
  const pinned = pinnedLayermap(root)
  if (pinned && compareVersions(pinned, LAYERMAP_MINIMUM) < 0)
    return { ok: false, kind: 'failed', problem: `testpace.json 固定的 LayerMap ${pinned} 低于要的 ${LAYERMAP_MINIMUM}：改 "layermap"，合并后生效` }
  const r = spawnSync('layermap', args, { cwd: root, env: runWith(pinned), encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] })
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ok: false, kind: 'missing', problem: '找不到 layermap 命令' }
    if (code === 'ETIMEDOUT') return { ok: false, kind: 'failed', problem: `layermap 出错了：等了 ${TIMEOUT_MS / 60_000} 分钟没跑完` }
    return { ok: false, kind: 'failed', problem: `layermap 出错了：${r.error.message}` }
  }
  if (r.status !== 0) {
    // 旧版不认识的命令只打印用法（打在 stderr，stdout 不是 JSON）
    if (/^Usage:/m.test(`${r.stdout}\n${r.stderr}`) && !r.stdout.trimStart().startsWith('{')) return tooOld()
    const said = (r.stderr.trim() || r.stdout.trim()).split('\n').at(-1) ?? ''
    const how = r.status === null ? `被信号 ${r.signal} 终止` : `退出码 ${r.status}`
    return { ok: false, kind: 'failed', problem: `layermap 出错了${said ? `：${said}` : `（${how}）`}` }
  }
  let value: unknown
  try {
    value = JSON.parse(r.stdout)
  } catch {
    return tooOld()
  }
  const by = ranBy(value)
  if (pinned && by?.version !== pinned)
    return {
      ok: false,
      kind: 'old',
      problem: `testpace.json 固定用 LayerMap ${pinned}，跑的却是${by ? ` ${by.version}` : '没说版本的旧版'}：layermap 命令的启动器太旧，不认固定的版本。${UPGRADE}`,
    }
  return { ok: true, value, ...(by ? { ranBy: by } : {}) }
}
