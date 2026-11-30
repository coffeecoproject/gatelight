// "测试写法"在项目里的东西：.testcraft/ 目录下的清单（checklist/）、暂定的规则（rules/）和还没定的（pending.md）。没有这个目录的仓库没接入。
// 它不检查测试写得好不好，也不让 agent 写任何证明：写测试的约定在 write-tests 技能里，这里只管清单的提醒和列出还没定的。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasFile } from '../base/git.ts'

export const TESTCRAFT_DIR = '.testcraft'
export const RULES_DIR = `${TESTCRAFT_DIR}/rules`
export const CHECKLIST_DIR = `${TESTCRAFT_DIR}/checklist`
export const PENDING_FILE = `${TESTCRAFT_DIR}/pending.md`

/** 接入了：分叉点或工作区里有 .testcraft/。 */
export function joined(root: string, fork?: string): boolean {
  return existsSync(join(root, TESTCRAFT_DIR)) || (fork !== undefined && hasFile(root, fork, TESTCRAFT_DIR))
}

/** 还没定的各条标题（pending.md 里的 `## ` 行）。没有这个文件就是没有。 */
export function pendingTitles(root: string): string[] {
  let text: string
  try {
    text = readFileSync(join(root, PENDING_FILE), 'utf8')
  } catch {
    return []
  }
  return [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map(match => match[1] as string)
}
