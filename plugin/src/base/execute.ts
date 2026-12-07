// 执行项目的命令：从仓库根目录用 sh 跑，输出全部写进日志文件，计时。
// testpace 自己被中断时，把整个子进程组一起停掉；不肯退出的，过一会儿强杀（见 process-group.ts）。

import { closeSync, openSync } from 'node:fs'
import { availableParallelism, loadavg } from 'node:os'
import { delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMMAND_KILL_AFTER_MS, spawnGroup } from './process-group.ts'

/**
 * 跑项目命令的环境：testpace 自己的命令目录放在 PATH 最前面。项目命令和脚本里调的 testpace（比如 files 里的
 * testpace run）就是正在跑的这一版，Claude Code、Codex、合并门的钩子里都一样，不靠 PATH 上碰巧有哪一版。
 */
export const PROJECT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: [fileURLToPath(new URL('../../bin', import.meta.url)), process.env.PATH].filter(Boolean).join(delimiter),
}

/** 把一段文字（比如带空格的完整路径）写进命令字符串：加单引号，sh 照原样当成一个词。 */
export const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

export interface Execution {
  /** 正常退出时的退出码；被信号终止或没能启动时为 null。 */
  exitCode: number | null
  /** 子进程被信号终止时的信号名（不是 testpace 自己被中断）。 */
  signal: NodeJS.Signals | null
  /** testpace 自己被中断。 */
  interrupted: boolean
  durationMs: number
  /**
   * 跑的时候机器的负载：1 分钟平均负载除以 CPU 核数，跑的过程中每隔 LOAD_SAMPLE_MS 取一次的平均（两位小数）。
   * 超过 1 是要跑的进程比核多、都在排队，比如几个整组挤在一台机器上同时跑。
   */
  load: number
}

const LOAD_SAMPLE_MS = 5000

/** 几次取到的 1 分钟平均负载，平均下来摊到每个核上。 */
function perCore(samples: number[]): number {
  return Math.round((samples.reduce((sum, load) => sum + load, 0) / samples.length / availableParallelism()) * 100) / 100
}

/** 接着跑的几段算成一次：用时相加，负载按各段的用时加权平均。 */
export function joined(before: Execution | undefined, part: Execution): Execution {
  if (!before) return part
  const durationMs = before.durationMs + part.durationMs
  const load = durationMs > 0 ? Math.round(((before.load * before.durationMs + part.load * part.durationMs) / durationMs) * 100) / 100 : part.load
  return { ...part, durationMs, load }
}

/**
 * onStart 在子进程起来、中断处理挂好之后调用，拿到子进程组的 id：登记在跑的是哪个进程组。
 * env 是另加给项目命令的环境变量（比如交每个测试结果的位置，见 results.ts）。
 */
export async function execute(
  command: string,
  args: string[],
  cwd: string,
  logPath: string,
  onStart?: (group: number) => void,
  env: Record<string, string> = {},
): Promise<Execution> {
  const started = Date.now()
  const log = openSync(logPath, 'a')
  // 额外参数（测试文件路径）用 "$@" 传，不拼进命令字符串，避免路径里的特殊字符被 shell 解释。
  const script = args.length > 0 ? `${command} "$@"` : command
  const loads = [loadavg()[0]!]
  const sampler = setInterval(() => loads.push(loadavg()[0]!), LOAD_SAMPLE_MS)
  try {
    const { exitCode, signal, interrupted } = await spawnGroup('/bin/sh', ['-c', script, 'sh', ...args], {
      cwd,
      env: { ...PROJECT_ENV, ...env },
      stdio: ['ignore', log, log],
      stopSignal: 'SIGTERM',
      killAfterMs: COMMAND_KILL_AFTER_MS,
      onStart,
    })
    loads.push(loadavg()[0]!)
    return { exitCode, signal, interrupted, durationMs: Date.now() - started, load: perCore(loads) }
  } finally {
    clearInterval(sampler)
    closeSync(log)
  }
}
