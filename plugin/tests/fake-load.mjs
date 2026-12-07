// 测试起的 testpace 看到的机器负载：固定成环境变量 FAKE_LOADAVG（1 分钟平均负载，不给是 0），不随跑测试的这台机器忙不忙变。
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'

const load = Number(process.env.FAKE_LOADAVG ?? '0')
os.loadavg = () => [load, load, load]
syncBuiltinESMExports()
