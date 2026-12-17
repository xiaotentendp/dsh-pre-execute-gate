// ============================================================
// 第 1 部分：引入依赖
// ============================================================

// 从 cordis 引入 Context 类型
// import type 表示只引入类型，编译时会被擦除，不影响运行
// Context 是 dsh 插件框架的上下文对象，apply 函数的参数要用它做类型标注
import type { Context } from '@deepseek-ai/cordis'

// 从 Node.js 内置模块 fs 引入两个函数：
// readFileSync：同步读取文件内容，用来读 config.json
// appendFileSync：追加写入文件，用来写 seen_tools.jsonl 和 audit.jsonl
import { readFileSync, appendFileSync } from 'node:fs'

// 从 Node.js 内置模块 path 引入两个函数：
// join：拼接路径片段，自动处理 Windows 和 Linux 的路径分隔符差异
// dirname：从一个文件路径里取出它所在的目录
import { join, dirname } from 'node:path'

// 从 Node.js 内置模块 url 引入 fileURLToPath
// import.meta.url 是当前文件的 file:// 开头 URL，fileURLToPath 把它转成普通文件路径
import { fileURLToPath } from 'node:url'


// ============================================================
// 第 2 部分：插件元信息和配置结构
// ============================================================

// 插件名，dsh 加载插件时会读取这个导出
export const name = 'pre-execute-gate'

// 定义一个 TypeScript 接口，描述 config.json 的结构
// 这不是运行时代码，只是给编译器和你看的类型说明
interface Config {
  // 运行模式：monitor 只记录不拦截，enforce 走规则拦截
  mode: 'monitor' | 'enforce'

  // 会产生副作用的工具清单（写文件、执行命令等）
  // 只有这些工具才需要过三条规则
  side_effect_tools: string[]

  // 只读工具清单（读文件、搜索、列目录等）
  // 当前设计：只读工具跳过白名单检查，但参数区间和路径检查照走
  readonly_tools: string[]

  // 允许调用的工具清单
  // 副作用工具如果不在这个清单里，规则一会拒绝
  whitelist: string[]

  // 参数区间配置
  // 外层 key 是工具名，内层 key 是参数名，值是 [最小值, 最大值]
  // 例如 { "read": { "limit": [1, 100] } }
  ranges: Record<string, Record<string, [number, number]>>

  // 简化版任务匹配：允许操作的对象（目录）清单
  // 如果工具带 file_path 参数，路径必须以清单里某个目录开头，否则规则三拒绝
  task_allowed_objects: string[]
}

// 判定结果结构
// evaluateRules 纯函数返回这个结构，monitor 和 enforce 共用
interface EvalResult {
  // 是否放行
  allowed: boolean
  // 命中的规则编号，全部通过时为 'all_pass'
  rule: string
  // 拒绝理由，放行时为空字符串
  reason: string
}

// 配置加载结果结构
// 除了配置本身，还带一个状态标记
// 用来区分“成功读到配置文件”和“读失败走了保守默认”
interface ConfigLoadResult {
  // 实际使用的配置对象
  config: Config
  // 'loaded' 表示成功读到文件，'failed' 表示读失败、用了保守默认
  status: 'loaded' | 'failed'
}

// 保守默认配置：config.json 读失败时用它
// 空白名单 + 空区间 + enforce 模式为fail-closed配置失败便全部拦截
const CONSERVATIVE_DEFAULT: Config = {
  mode: 'enforce',
  side_effect_tools: [],
  readonly_tools: [],
  whitelist: [],
  ranges: {},
  task_allowed_objects: [],
}


// ============================================================
// 第 3 部分：路径和配置读取
// ============================================================

// 算出插件自身所在的目录
// import.meta.url 是当前 index.ts 文件的 URL（file:// 开头）
// fileURLToPath 把它转成普通路径（比如 D:\code\dsh-pre-execute-gate\index.ts）
// dirname 再取出它所在的目录（D:\code\dsh-pre-execute-gate）
// 这样不管从哪个目录启动 dsh，都能找到插件自己目录下的 config.json
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

// 原来：function loadConfig(): Config {
// 改成下面这样，返回 ConfigLoadResult，而不是直接返回 Config
function loadConfig(): ConfigLoadResult{
  // 用插件自身目录拼上 config.json，不依赖“从哪启动 dsh”
  const path = join(PLUGIN_DIR, 'config.json')

  // try 块：尝试读文件、解析 JSON
  try {
    // readFileSync 同步读取文件，第二个参数 'utf-8' 表示按文本读，不是二进制
    const raw = readFileSync(path, 'utf-8')

    // JSON.parse 把文本解析成对象，格式不对会抛异常，被下面的 catch 接住
    const parsed = JSON.parse(raw)

    // 读文件、解析 JSON 都成功
    // 合并默认配置和读到的配置，status 标记为 loaded
    return { config: { ...CONSERVATIVE_DEFAULT, ...parsed }, status: 'loaded' }
  } catch (e) {
    // 文件不存在、JSON 格式错误、权限问题，都会走到这里
    console.warn('[pre-execute-gate] 配置读取失败，使用保守默认:', (e as Error).message)
    console.warn('[pre-execute-gate] 尝试读取的路径:', path)
    
    // 返回保守默认配置，status 标记为 failed
    // audit 里会带上这个状态，能追溯“这次拒绝，根因是配置没读上”
    return { config: CONSERVATIVE_DEFAULT, status: 'failed' }
  }
}


// ============================================================
// 第 4 部分：记录工具（seen_tools 和 audit）
// ============================================================

// 追加一行 JSON 到指定文件
// 参数：文件名（比如 'seen_tools.jsonl'）、要写的对象
function appendJsonl(fileName: string, obj: unknown) {
  try {
    // 拼出插件目录下的文件路径
    const path = join(PLUGIN_DIR, fileName)

    // 把对象转成 JSON 字符串，末尾加换行，追加写入文件
    // 每行一个 JSON，这就是 jsonl 格式（JSON Lines）
    appendFileSync(path, JSON.stringify(obj) + '\n')
  } catch {
    // 记录失败不影响主流程，静默忽略
    // 比如磁盘满了、文件被占用，不应该因为写日志失败就把工具调用也搞崩
  }
}

// 审计函数：每次判定后调用一次，写一行到 audit.jsonl
// 参数说明：
//   decision：判定结果，'allow' 放行 或 'deny' 拒绝
//   rule：命中的规则编号，比如 'whitelist' / 'range' / 'path' / 'unclassified' / 'monitor_pass' / 'all_pass'
//   reason：拒绝理由，放行时传空字符串
//   tool：工具名
//   args：本次调用的参数对象
//   mode：当时的模式（monitor / enforce）
function audit(
  decision: 'allow' | 'deny',
  rule: string,
  reason: string,
  tool: string,
  args: unknown,
  mode: string,
  configStatus: 'loaded' | 'failed',// 这次判定时配置的状态：loaded 或 failed
  wouldRule?: string,// 仅 monitor 模式使用：若 enforce 会命中哪条规则。可选参数，enforce 模式不传
  wouldReason?: string// 仅 monitor 模式使用：若 enforce 的拒绝理由。可选参数，enforce 模式不传
) {
  // 参数摘要：把参数转成 JSON 字符串，截断到 200 字符，避免日志爆炸
  let argsDigest = ''
  try {
    argsDigest = JSON.stringify(args ?? {}).slice(0, 200)
  } catch {
    // 有些参数对象可能无法序列化（比如循环引用），兜底写一个标记
    argsDigest = '[无法序列化]'
  }

  // 本地时间：在 UTC 基础上加 8 小时，转成 ISO 格式，末尾换成 +08:00
  // 这样 audit.jsonl 里同时有 UTC 的 ts 和北京时间的 local_ts，读的时候不用换算
  const localTs = new Date(Date.now() + 8 * 60 * 60 * 1000)
    .toISOString()
    .replace('Z', '+08:00')
  // 写一行到 audit.jsonl，十一个字段
  appendJsonl('audit.jsonl', {
    ts: new Date().toISOString(),      // 时间戳
    local_ts: localTs,                 // 北京时间戳，新增
    tool,                              // 工具名
    args_digest: argsDigest,           // 参数摘要
    decision,                          // allow 或 deny
    rule,                              // 命中的规则编号
    reason,                            // 拒绝理由，放行时为空
    mode,                              // 当时的模式
    config_status: configStatus,       // 配置状态：loaded / failed。配置坏的时候，这条记录能看出“unclassified 拒绝，根因是配置没读上”
    would_rule: wouldRule ?? null,     // monitor 预演结果：若 enforce 会命中哪条规则。enforce 模式下为 null
    would_reason: wouldReason ?? null, // monitor 预演结果：若 enforce 的拒绝理由。enforce 模式下为 null
  })
}

// 规范化路径，用于规则三的路径匹配
// 做三件事：统一斜杠方向为反斜杠、去掉末尾多余的斜杠、转小写
// 转小写是因为 Windows 路径大小写不敏感，D:\code 和 d:\CODE 是同一个目录
//function normalizePath(p: string): string {
//  return p
//    .replace(/\//g, '\\')   // 把所有正斜杠换成正斜杠
//    .replace(/\\+$/, '')    // 去掉末尾多余的反斜杠
//    .toLowerCase()          // 转小写，Windows 路径大小写不敏感
//}

// 纯函数：给定一次工具调用和配置，返回判定结果
// 它不写日志、不调 next、不返回 deny
// 只回答“该不该放行、命中哪条规则、理由是什么”
// monitor 模式拿它做“预演判定”，enforce 模式拿它做“真判定”
function evaluateRules(exec: any, config: Config): EvalResult {
  // 本次工具名
  const toolName = exec.name

  // 是否只读工具
  // 只读工具跳过白名单，但参数区间和路径检查照走
  const isReadonly = config.readonly_tools.includes(toolName)

  // 第一层：未分类工具默认拒绝（fail-closed）
  // 既不在只读清单、也不在副作用清单里的工具，说明配置没覆盖到它
  // 按保守策略拒绝，而不是放行
  if (!isReadonly && !config.side_effect_tools.includes(toolName)) {
    return {
      allowed: false,
      rule: 'unclassified',
      reason: `pre-execute-gate: 工具 "${toolName}" 未被分类，按保守策略拒绝`,
    }
  }

  // 第二层：白名单
  // 只读工具跳过这一条，副作用工具要检查
  if (!isReadonly && !config.whitelist.includes(toolName)) {
    return {
      allowed: false,
      rule: 'whitelist',
      reason: `pre-execute-gate: 工具 "${toolName}" 不在白名单内，已拒绝`,
    }
  }

  // 第三层：参数区间
  // 如果这个工具在 ranges 配置里有定义，就检查它的参数
  const toolRanges = config.ranges[toolName]
  if (toolRanges) {
    // Object.entries 把对象转成 [key, value] 数组
    // 例如 { "limit": [1, 100] } 转成 [["limit", [1, 100]]]
    for (const [paramName, [min, max]] of Object.entries(toolRanges)) {
      // 从本次调用的参数里取出对应的值
      // ?. 是可选链，exec.arguments 可能是 undefined，用 ?. 不会报错
      const rawValue = exec.arguments?.[paramName]

      // 情况一：参数缺失（undefined 或 null）
      // 按 fail-closed 原则拒绝
      if (rawValue === undefined || rawValue === null) {
        return {
          allowed: false,
          rule: 'range',
          reason: `pre-execute-gate: 工具 "${toolName}" 缺少必需参数 "${paramName}"`,
        }
      }

      // 把参数值转成数字
      // 原因：模型输出的 JSON 数字可能被解析成字符串，统一转一下再比较
      const numValue = Number(rawValue)

      // 情况二：转不成数字（NaN）
      // 按“参数格式非法”拒绝，这也是 fail-closed
      if (Number.isNaN(numValue)) {
        return {
          allowed: false,
          rule: 'range',
          reason: `pre-execute-gate: 工具 "${toolName}" 的参数 "${paramName}" 不是合法数字`,
        }
      }

      // 情况三：数字超出区间
      if (numValue < min || numValue > max) {
        return {
          allowed: false,
          rule: 'range',
          reason: `pre-execute-gate: 工具 "${toolName}" 的参数 "${paramName}" 值 ${numValue} 超出合法区间 [${min}, ${max}]`,
        }
      }
    }
  }

  // 第四层：路径匹配
  // 同时检查 file_path 和 path 两个字段名
  // 因为 read 用 file_path，grep/glob 用 path，字段名不同
  const normalizePath = (p: string) =>
    p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

  // 收集本次调用里所有表示路径的参数值
  // filter 过滤掉非字符串，保证后面只处理字符串
  const candidatePaths = [exec.arguments?.file_path, exec.arguments?.path]
    .filter((p): p is string => typeof p === 'string')

  // 只有存在路径参数、且配置了允许对象清单时，才做路径检查
  if (candidatePaths.length > 0 && config.task_allowed_objects.length > 0) {
    for (const p of candidatePaths) {
      // 规范化本次调用的路径
      const normalizedPath = normalizePath(p)

      // some 方法：只要有一个元素满足条件就返回 true
      // 检查路径是否在允许清单里
      const allowed = config.task_allowed_objects.some((dir) => {
        // 允许目录也规范化
        const normalizedDir = normalizePath(dir)
        // 匹配规则：精确相等，或者以“允许目录 + 反斜杠”开头
        // 补反斜杠是为了防 D:\code\gate2 误匹配 D:\code\gate
        return (
          normalizedPath === normalizedDir ||
          normalizedPath.startsWith(normalizedDir + '\\')
        )
      })

      // 不在任何允许目录下，拒绝
      if (!allowed) {
        return {
          allowed: false,
          rule: 'path',
          reason: `pre-execute-gate: 路径 "${p}" 不在当前任务允许的对象清单内`,
        }
      }
    }
  }

  // 所有规则都通过
  return { allowed: true, rule: 'all_pass', reason: '' }
}

// ------------------------------------------------------------
// Phase 2 预留接口：污点分类
// Phase 1 只放占位桩，恒返回安全默认值，不参与当前判定
// 失败归因和权重档位属于 Phase 2 的记忆写入插件和权重管理插件，
// 不在门控插件里，因此不在此处预留
// ------------------------------------------------------------

// 污点分类接口
// Phase 2 会接 Python 的 taint.py，返回 'clean' | 'soft' | 'hard'
// Phase 1 恒返回 'clean'，表示“当前不判断污点”
function classify(_exec: any): 'clean' | 'soft' | 'hard' {
  return 'clean'
}

// ============================================================
// 第 5 部分：插件主体，apply 函数
// ============================================================

// apply 是 dsh 加载插件时自动调用的函数
// ctx 是上下文对象，用来注册钩子
export function apply(ctx: Context) {
  // 读配置，同时拿到状态标记
  // config 是实际使用的配置对象，configStatus 是 'loaded' 或 'failed'
  const { config, status: configStatus } = loadConfig()

  // 打印启动信息，方便你确认插件加载了、配置对不对
  console.log('[pre-execute-gate] 插件目录:', PLUGIN_DIR)
  console.log('[pre-execute-gate] 模式:', config.mode)
  console.log('[pre-execute-gate] 配置已加载:', JSON.stringify(config))
  // 打印配置状态，方便确认这次启动是读到了配置文件，还是走了保守默认
  console.log('[pre-execute-gate] 配置状态:', configStatus)

  // 在 tools/pre-execute 钩子上注册监听器
  // 这个钩子在“工具即将执行、但还没执行”的时候触发
  // exec：本次工具调用的信息对象
  // next：放行函数，调用它表示“允许执行”
  ctx.on('tools/pre-execute', async (exec: any, next: any) => {
    // 拿到本次工具名，后面所有规则都要用
    const toolName = exec.name

    // Phase 2 预留：污点分类接口，当前恒返回 'clean'，不影响判定
    // 只留门控插件该消费的接口：污点分类是门控判定的直接输入
    const taintLevel = classify(exec)
    console.log('[pre-execute-gate] 预留接口 taintLevel:', taintLevel)

    // 拿到本次调用的参数名列表，比如 ['file_path', 'limit']
    // ?? {} 的意思是：如果 exec.arguments 是 null 或 undefined，就用空对象代替
    const argKeys = Object.keys(exec.arguments ?? {})

    // ----------------------------------------------------------
    // 第一件事：工具名收集器，无论什么模式都先记一笔
    // ----------------------------------------------------------
    // 目的：收集 dsh 真实有哪些工具、每个工具带什么参数名
    // 这样不用猜工具名，直接照着日志改 config.json
    appendJsonl('seen_tools.jsonl', {
      ts: new Date().toISOString(),
      local_ts: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00'),
      name: toolName,
      args: argKeys,
    })

    // 打印到终端，方便实时看
    console.log('[pre-execute-gate] 工具即将执行:', toolName, '参数名:', argKeys)

    // ----------------------------------------------------------
    // 第二件事：monitor 模式，只记录不拦截
    // ----------------------------------------------------------
    //if (config.mode === 'monitor') {
    //  console.log('[pre-execute-gate] monitor 模式，只记录不拦截')
    //  // 审计：monitor 模式下的放行
    //  audit('allow', 'monitor_pass', '', toolName, exec.arguments, config.mode)
    //  // return next() 表示放行，工具会正常执行
    //  return next()
    //}

        // 先跑一遍判定，拿到结果
    // monitor 和 enforce 共用同一份判定逻辑，不会走岔
    const evalResult = evaluateRules(exec, config)

    // monitor 模式：实际放行，但记录“若 enforce 会命中什么”
    if (config.mode === 'monitor') {
      console.log('[pre-execute-gate] monitor 模式，实际放行')

      if (!evalResult.allowed) {
        // 预演：本来会被拦，但 monitor 不真拦
        console.log(`[pre-execute-gate] 预演：若 enforce 将命中 ${evalResult.rule}，理由：${evalResult.reason}`)
      } else {
        // 预演：即使 enforce 也会放行
        console.log('[pre-execute-gate] 预演：若 enforce 也会放行')
      }

      // 审计：decision 是 allow（真放行），rule 是 monitor_pass
      // 后两个参数带上预演结果：would_rule / would_reason
      audit(
        'allow',
        'monitor_pass',
        '',
        toolName,
        exec.arguments,
        config.mode,
        configStatus,
        evalResult.rule,
        evalResult.reason
      )
      return next()
    }

    // enforce 模式：按判定结果真拦或真放
    if (!evalResult.allowed) {
      console.log(`[pre-execute-gate] 命中规则：${evalResult.rule}`)
      // 打印拒绝理由，和 monitor 模式的预演理由保持一致，方便终端直接看
      console.log(`[pre-execute-gate] 拒绝理由：${evalResult.reason}`)
      // 审计：真拒绝，rule 是命中的规则编号
      audit(
        'deny',
        evalResult.rule,
        evalResult.reason,
        toolName,
        exec.arguments,
        config.mode,
        configStatus
      )
      return { kind: 'deny', reason: evalResult.reason }
    }

    // 全部通过，放行
    audit(
      'allow',
      'all_pass',
      '',
      toolName,
      exec.arguments,
      config.mode,
      configStatus
    )
    return next()
  })
}