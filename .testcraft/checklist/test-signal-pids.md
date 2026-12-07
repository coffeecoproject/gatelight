# 测试给进程发信号时，进程号要是写全了的正整数

## 触发

- `plugin/tests/**` 改到 `process\.kill\(`
- `plugin/tests/**` 改到 `\.pid\b`

## 怎么查

发信号用的进程号从哪来：子进程写进文件的，用 `plugin/tests/helpers.ts` 的 `writtenPids` 读（等内容写全、是正整数），不要等文件出现就 `Number(readFileSync(...))`。0 和负数在 `process.kill` 里是进程组：0 是测试自己所在的组，强杀它会连同 node --test 和同一批跑的测试一起杀掉。用 `ChildProcess` 自己的 `.kill()` 的不用查。

## 来由

claude/queue-recollect 合并时整组的"全部测试"那段跑到 23 秒，node --test 连同 29 个文件一起没了，没有一条失败。run-vitest.test.ts 的中断测试在进程号文件刚建好、还没写进内容时读到空串，`Number('')` 是 0；"进程还在吗"一直是在（`kill(0, 0)` 查的是自己的组），5 秒后 `process.kill(0, 'SIGKILL')` 杀掉了整个测试进程组。cli、run、units 三个测试文件里也有一样的读法。
