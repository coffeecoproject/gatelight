// "跑测试"说给 agent 的话，经底座的钩子送出去（base/module.ts 的 brief、alerts、beforeCommand）：
// 测试节奏、名单上的时好时坏测试、直接跑 full 命令时的提示。认出的时好时坏测试在测试结果里点名，收尾时不再拦。

import { basename } from 'node:path'
import { openRepo, type Repo } from '../base/repo.ts'
import { invocations, runsCommand } from '../base/shell.ts'
import { loadConfig } from './config.ts'
import { flakyBrief } from './results.ts'
import { flakyTests } from './testlist.ts'

/** 测试节奏。repo 是话里指这个仓库的写法。落地的规矩由底座接在后面说。 */
export function rhythm(repo: string): string[] {
  return [
    `${repo}用 testpace 管测试节奏（testpace.json）：`,
    '1. 每个任务在自己的分支上做，最好是自己的 worktree，不和别的会话挤在同一个目录里。',
    '2. 每做完一轮、向用户汇报之前跑一次 testpace focused：fast 检查，加上这次改到的测试和最相关的几个（最多再跑 8 个文件）。一轮只跑一次；小改动（文字、样式、注释）不用跑。在分支上不跑整组，其余的留给合并时的整组兜底。改了代码、当前内容没跑过 focused 就收尾，会被拦一次。focused 只是快速反馈：选出的测试跑到了改动的代码，不等于在验证这次改的行为（可能只是借它准备数据），选测本身也是推断、可能漏掉真正测它的测试。它通过了，汇报时说相关的已有测试没坏，不说成这次的改动有测试守着。',
    '3. 开发中有测试没过，只看不追。先分清是哪一种：因为用户这次改了需求才不过的，不管它，不改测试，留到合并时一起改（留的是改这些测试，focused 照样每轮跑）；和这次需求无关的（这次的改动弄坏了别的功能），当场改这次自己写的代码，用 testpace files <文件:行号> 只重跑没过的那几个（位置看失败输出）；输出里给了 testpace files --unverified <编号> 的，用它把没过的和没跑到的一起跑上。不为了通过重跑，不改测试凑通过。fast 没过的照常当场修。',
    '4. 做完一个任务不要自己合回默认分支：告诉用户做完了，等用户说合。用户说合（"合""可以合了""提 PR"），就照 gatelight:merge 技能合这个分支：测试写好、提交干净后，用 testpace land 登记批量合并（放后台），登记了的分支一起合上默认分支、跑一次整组，通过了一起落地。一个分支合一次，不用攒：分支上已经有做完、提交了没合的事，用户又提了别的，先问要不要合了这个、在新分支上做下一件（提交了还有没合的，收尾时会被拦一次，Claude Code 里用户也会看到一行提示）。整组要跑几分钟，能把命令放到后台的就放后台、接着做别的，不要干等；跑完用 testpace status 看结果。同一个仓库一次只跑一个整组、一次只合一批：别的工作区有整组在跑、有一批在合时，它自己排队，轮到了再跑，不用另外等，也不要停掉它重起。',
  ]
}

/** 名单上有时好时坏的测试时提醒一句。 */
export function alerts(repo: Repo): string[] {
  const flaky = flakyBrief(flakyTests(repo.store))
  return flaky ? [flaky] : []
}

/** 直接跑配置里的 full 不会留下记录，合并门不认；它也只是整组的一部分。 */
export function fullCommandHint(command: string, cwd: string): string | undefined {
  const repo = openRepo(cwd)
  const full = repo && loadConfig(repo.root).config?.full
  const calls = invocations(command, cwd)
  if (!full || calls.some(call => basename(call.argv[0] ?? '') === 'testpace') || !runsCommand(command, full, cwd)) return undefined
  return '这是 testpace.json 里 full 的检查，只是整组的一部分（整组还要跑 tests 规则找到的全部测试）。直接跑不会留下通过记录，合并门不认；整组改用 testpace full，结果会按当前代码记录。'
}
