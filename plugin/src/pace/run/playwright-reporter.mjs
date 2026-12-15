// testpace run playwright 的计数报告器：经 PW_TEST_REPORTER 加在项目自己的报告器后面（不换掉它们），
// 跑完把每个跑过或被跳过的测试往 TESTPACE_REPORT 写一行 {file, line, ancestors, name, status, retried, timedOut, ms}（见 targets.ts 的 Ran），testpace 按给的文件和行核对。
// 由项目的 Playwright 加载，写成 .mjs，不靠 node 直接运行 TypeScript。
//
// 配置写错时 Playwright 不起报告器，不写报告，testpace 不核对；全局准备（globalSetup）出错时选好了测试、一个没跑，照样写。
// 只算选中的测试（没被行选中的 Playwright 不放进来）。一个结果都没有的是没跑到（提前停下、依赖的准备项目没过）；
// 被跳过但本来要跑的（serial 模式里前面的没过，后面的就不跑了）也是没跑到，不算声明了跳过。
// 没跑到的记成 notrun：testpace 按文件核对时不把它们算交回了结果（targets.ts 的 tally、results.ts 的 unreported），
// 但点名是哪几个，重跑没过的测试时一起带上（只重跑没过的那一行，它们还是不跑）。
// 多个 project 时同一个测试各算一次，名字前带上 project 的名字；重试的按最后一次算，重试后才过的记 retried。
import { writeFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'

/** 一步超了它自己的时限（test.step 带 timeout）：Playwright 当普通的错报，测试不记成超时，只能认这句。 */
const STEP_TIMED_OUT = /Step timeout of \d+ms exceeded/

/**
 * 断言等满了时限、等的时候页面一次都没应答：结果不对和页面卡住，Playwright 报的是同一种错，只能看 Call log。
 * 页面每应答一次记一行 locator resolved，卡住的一行都没有。元素没找到的也没有这一行，分不清是不是卡住，不算；
 * 时限不到 1 秒的不算：页面好好的也可能来不及应答第二次。
 */
function unanswered(error) {
  const text = stripVTControlCharacters(error.message ?? '')
  const [head, log] = text.split('Call log:')
  if (!log || !/- Expect ".*with timeout \d+ms/.test(log) || /locator resolved to|unexpected value/.test(log)) return false
  return Number(/^ *Timeout: *(\d+)ms$/m.exec(head)?.[1] ?? 0) >= 1000 && /^ *Received\b/m.test(head) && !head.includes('element(s) not found')
}

/** 超时没过的。断言没等到应答的，要这个测试所有的错都是这一种才算，不盖住别的错。 */
function isTimeout({ status, errors }) {
  return status === 'timedOut' || errors.some(error => STEP_TIMED_OUT.test(error.message ?? '')) || (errors.length > 0 && errors.every(unanswered))
}

export default class TestpaceCount {
  // 不往屏幕上写：Playwright 见所有报告器都不写屏幕时会自己补一个，加了它不改变项目原来的输出
  printsToStdio() {
    return false
  }

  onBegin(_config, suite) {
    this.suite = suite
  }

  onEnd() {
    const lines = []
    for (const test of this.suite.allTests()) {
      const last = test.results.at(-1)
      let status
      if (!last) status = 'notrun'
      else if (last.status === 'skipped') {
        status = test.expectedStatus === 'skipped' ? 'skipped' : 'notrun'
      } else {
        status = last.status === test.expectedStatus ? 'passed' : 'failed'
      }
      const ancestors = []
      const titles = [test.title]
      let parent = test.parent
      for (; parent?.type === 'describe'; parent = parent.parent) {
        ancestors.push(parent.location.line)
        titles.unshift(parent.title)
      }
      // 往上是文件，再往上是 project
      const project = parent?.parent?.type === 'project' ? parent.parent.title : ''
      const name = `${project ? `[${project}] ` : ''}${titles.join(' > ')}`
      const retried = status === 'passed' && test.outcome() === 'flaky'
      const timedOut = status === 'failed' && isTimeout(last)
      const ms = status === 'passed' || status === 'failed' ? { ms: last.duration } : {}
      lines.push(JSON.stringify({ file: test.location.file, line: test.location.line, ancestors, name, status, ...(retried ? { retried } : {}), ...(timedOut ? { timedOut } : {}), ...ms }))
    }
    writeFileSync(process.env.TESTPACE_REPORT, lines.map(line => `${line}\n`).join(''))
  }
}
