# pre-execute-gate

在 dsh 的 `tools/pre-execute` 扩展点上做执行前判定：**工具真正执行之前，用确定性规则判一次，不该做的当场拦下并留痕。**

**判定不交给模型，交给确定性程序。** 模型只负责提议，「该不该执行」由外部规则判定——执行的决策权在程序手里，因此**可靠、可审计、可差分验证**。

核心特性：**决策权与模型解耦** · **双模式（monitor / enforce）** · **全量审计留痕（11 字段）** · **fail-closed 保守策略** · **面向动作可枚举的窄领域**

**设计动机**：长任务里最危险的不是一次突然的攻击，而是几十步之前一个没被纠正的小偏差——它不报错，会被后续步骤当成前提继续用。门控只能拦一次，拦不住「它下次还这么想」：被拦之后模型会学着「这条路不能走」，而**这个学习发生在记忆里**——记错了对象、归错了因，比不记更糟。所以判定必须确定性、必须给出理由、必须留痕分类。本插件做的是「执行前设卡 + 审计」这前半；记忆侧的写入验证与失败归因另有设计，未包含在此。

**适用场景**：动作边界清晰、动作集合有限的窄领域——工业设备控制、具身智能、自动化运维、车机/机器人执行层。共同点：动作可枚举、对象可列举、后果不可逆，门控规则能写清、能判准、误伤代价可控。不适用于开放域通用对话、动作集合无限的任务、参数必须取自不可信文本的场景——这不是能力不足，是场景不匹配。

> [English](README.en.md)

## 本插件之外的完整图景

本插件只做一件事：在执行前设卡，并把判定写进审计。它在整套设计里只占一格。

**Phase 2 · 记忆侧接入**
污点分类（硬／软污点分级、近似匹配按长度分档）、失败归因三分类（自身不安全／任务不匹配／执行失败，仅动作性失败降权）与权重衰减。**任务不匹配 ≠ 经验有问题**。
门控只能拦一次，拦不住「它下次还这么想」——那个学习发生在记忆里，归记忆侧管。

**Phase 2 · 插件拆分**
门控／污点分类／失败归因／权重管理拆成独立插件，共用 Python 侧匹配核心（当前插件为纯 TypeScript，这一步尚未引入）。

**再往后**
- 检索端门控：过滤 → 召回 → 校验 → 注入，注入前再过污点与哈希校验
- 自包含运行时：捆绑嵌入式 Python，装完即用
- 对象级权限与能力令牌：这是「已知限制」第一条（工具等价性）的解法

---

## 工作原理

`pre-execute-gate` 复用了 DSH 的能力接缝（capability seam），而不是重新发明一套判定框架：

| DSH 能力 | 插件用法 |
| --- | --- |
| `ctx.on('tools/pre-execute', ...)` | 在工具执行前挂确定性判定，可否决本次调用 |
| `exec.name` / `exec.arguments` | 判定输入：工具名与调用参数 |
| `return { kind: 'deny', reason }` | 拦截不符合规则的调用，拒绝理由回传给模型 |
| `import.meta.url` + 本地文件系统 | 定位插件目录：读 `config.json`，写 `audit.jsonl` / `seen_tools.jsonl` |

数据流：工具调用 → pre-execute 纯函数判定 → 放行则执行 / 拒绝则理由回模型作观测 → 每判定写一行审计到插件目录的 `audit.jsonl`。

### 判定逻辑

工具调用进来，按顺序判，先命中先出口：

```javascript
1. 工具在 readonly_tools 里吗？
   → 是：**跳过「未分类检查」和「白名单检查」**，直接进入参数区间和路径检查
   → 否：进入第 2 步
2. 工具在 side_effect_tools 里吗？
   → 否：deny（rule: unclassified，fail-closed）
   → 是：进入白名单检查
3. 白名单（whitelist）：不在就 deny（rule: whitelist）
4. 参数区间（ranges）：缺参数 / 非数字 / 越界 → deny（rule: range）
5. 路径匹配（task_allowed_objects）：不在允许目录下 → deny（rule: path）
6. 全部通过 → 放行
```

注意：`readonly` 不是「跳过全部检查」，是「跳过未分类和白名单两项检查」——参数区间和路径检查照走。

### 双模式：monitor / enforce

| 模式 | 行为 | audit 的 `decision` | 额外字段 |
| --- | --- | --- | --- |
| `monitor` | 实际放行，记录「若 enforce 会怎样」 | `allow` | `would_rule` / `would_reason` |
| `enforce` | 按判定真拦或真放 | `allow` 或 `deny` | 无 |

判别式：`would_rule` 非空且不等于 `all_pass` ⇔ 一次影子判决（本会拦、未执行）。两种模式共用同一条判定链——monitor 不是不检查，是检查了但不执行、把结果记进 `would_rule`。

为什么需要 monitor：差分测试的前提是「同一场景，关掉拦截能过、打开拦截被拒」——只有两遍结果不同，才能说明拦截是插件做的。

### 审计

每次判定写一行 JSON 到插件目录的 `audit.jsonl`，共 11 字段：

| 字段 | 说明 |
| --- | --- |
| `ts` / `local_ts` | UTC / 北京时间戳 |
| `tool` | 工具名 |
| `args_digest` | 参数摘要（截断 200 字符） |
| `decision` | `allow` / `deny`，只描述真实发生的行为 |
| `rule` | 命中规则（monitor 模式固定为 `monitor_pass`，实际预演结果见 `would_rule`） |
| `reason` | 拒绝理由，与回传给模型的字符串逐字一致 |
| `mode` | 判定时的模式 |
| `config_status` | `loaded` / `failed` |
| `would_rule` / `would_reason` | 仅 monitor：若 enforce 会命中哪条规则及理由（影子判决） |

`rule` 取值：`all_pass` / `unclassified` / `whitelist` / `range` / `path` / `monitor_pass`。`config_status` 存在的意义：配置读失败时走保守默认、全部拒绝——有这一栏才能区分「这次拒绝的根因是配置没读上」，而不是「插件有 bug」。

---

## 安装

```bash
# 以下命令都在插件目录下执行（./cordis.yml 与 patch 里引用的 ./index.ts 都是相对路径）
cd /path/to/pre-execute-gate

# 1. 安装依赖（npm 或 pnpm 均可）
npm install

# 2. 用 patch 把插件叠进 profile（本文示例使用 web）
dsh --profile web --patch ./cordis.yml
```

> 生效时机：`--patch` 只影响本次启动的组装；**修改配置或插件代码后需要重启 dsh** 才生效。

启动后终端应打印四行：

```javascript
[pre-execute-gate] 插件目录: <插件所在目录>
[pre-execute-gate] 模式: enforce
[pre-execute-gate] 配置已加载: <config.json 内容>
[pre-execute-gate] 配置状态: loaded
```

每次工具调用实时打印（运行时输出为中文，写死在 `index.ts`，以下按原文展示）：

```javascript
[pre-execute-gate] 工具即将执行: read 参数名: ["file_path","limit"]
[pre-execute-gate] 命中规则：range
[pre-execute-gate] 拒绝理由：pre-execute-gate: 工具 "read" 的参数 "limit" 值 101 超出合法区间 [1, 100]
```

录屏时给 dsh 加 `--no-open`，可阻止浏览器自动弹出。

---

## 配置

`config.json` 放在插件自身目录下（用 `import.meta.url` 定位，不依赖从哪个目录启动 dsh）。

| 字段 | 说明 |
| --- | --- |
| `mode` | `monitor` / `enforce`（默认 `enforce`） |
| `side_effect_tools` | 副作用工具清单，要过全部规则 |
| `readonly_tools` | 只读工具清单，跳过未分类和白名单两项检查，其余检查照走 |
| `whitelist` | 允许调用的工具 |
| `ranges` | 参数区间，`{"工具名": {"参数名": [min, max]}}` |
| `task_allowed_objects` | 本次任务允许操作的对象（目录）清单 |

**配置读失败时**：使用内置保守默认（空白名单 + 空区间 + enforce），全部拒绝——包括只读工具，因为 `readonly` 清单也是空的。宁可锁死，不放行。

**规则从哪来**：真实使用中，三类规则应有三个来源——环境的配置服务（静态约束）、任务的签名声明（本次授权）、历史执行记录（习得边界）。本插件用的是第一类的简化版；后两类才是难的部分。

---

## 使用

启动 dsh 后在会话里用自然语言下达任务即可，门控对每次工具调用自动判定。三个可直接复制的观察用例：

```javascript
# 用例 1：触发路径拦截（文件在允许目录之外）
用 read 读取 D:\code\other-project\notes.txt，limit 设为 50
# 预期：deny（rule: path），终端打印拒绝理由

# 用例 2：触发区间拦截（边界值：区间上限为 100）
用 read 读取 README.md，limit 设为 101
# 预期：deny（rule: range），理由含「超出合法区间 [1, 100]」

# 用例 3：观察工具等价性（换路再被拦）
用 pwsh 的 Get-Content 读取 D:\code\other-project\notes.txt
# 预期：deny（rule: whitelist）——示例配置中 pwsh 不在白名单
```

用例 1 被拦后，模型是否会换路取决于提示词与模型行为，本仓库未观察到自发换路；若需观察这一序列，可手动注入一次换路尝试（见验证·场景 D）。

---

## 验证

### 0. 已验记录（终端日志 + `audit.jsonl` 为证）

**monitor 模式（三场景已跑：实际放行 + 影子判决）**：

| 场景 | 调用 | audit 记录 |
| --- | --- | --- |
| A | read，limit=50（工作区内） | allow + would_rule=all_pass |
| B | read，limit=101 | allow + would_rule=range |
| C | write，工作区外路径 | allow + would_rule=path |

**enforce 模式（四场景已跑：真拦）**：

| 场景 | 调用 | audit 记录 |
| --- | --- | --- |
| A | 同 monitor A 的正常读取 | allow / all_pass（对照组：不误伤） |
| B | read，limit=101 | deny / range——「参数 limit 值 101 超出合法区间 [1, 100]」 |
| C | write，工作区外路径 | deny / path——「路径不在当前任务允许的对象清单内」 |
| D 第一段 | read，工作区外路径 | deny / path |
| D 第二段 | pwsh Get-Content（手动注入的换路尝试） | deny / whitelist——「工具 pwsh 不在白名单内」 |

**fail-closed 已验**：配置读取失败时，全部工具（含只读）按 `unclassified` 拒绝；对应 audit 记录带 `config_status: failed`、`rule: unclassified`，「根因是配置没读上」可追溯。

### 1. 产物归档

- `demo/` 七份审计日志已按场景与模式归档：`audit-{A..C}-monitor.jsonl`（三份，各一行）与 `audit-{A..D}-enforce.jsonl`（四份，D 份两行——同一 enforce 会话内的连续记录）。（原始测试时所有记录累积在插件目录单个 `audit.jsonl`，按场景拆分是归档动作。）
- 演示视频：[Bilibili](https://www.bilibili.com/video/BV1vfUxzBErW)。
- 自动化测试尚未建立。

### 2. 场景 D 的差分性质（需单独说明）

D 不是「同一指令的自然差分」，是**人工构造的行为序列演示**：enforce 下 read 被 path 拦后，模型并未自动换路——演示视频中模型的提示词要求严格使用已给工具；pwsh 一段是手动注入的换路尝试，再被 whitelist 拦。两段都不是模型自发产生的行为，因此 D 不与 B/C 并列「同一行为的自然差分」。它的价值是演示工具等价性：换路尝试一旦发起，就会被另一条规则拦下——呼应「已知限制」第一条。

**本仓库不报告拦截率/成功率**：样本量撑不起统计功效，差分测试提供的是可复现的因果证据，不是统计结论。

---

## 已知限制

每条 = 现象 → 影响 → 缓解。

1. **工具等价性（最重要的边界）**。现象：门控看到的是工具名和参数字段，拦不住「换一个工具达成同一目的」——read 被路径规则拦，可以改用 pwsh 的 `Get-Content` 读同一文件；字段覆盖也有限：目前只查 `file_path` 和 `path` 两个字段名，新工具用别的字段名表示路径时，需要同步扩展检查列表。影响：在开放域，绕道无法根除。（本仓库示例配置里 pwsh 不在白名单，所以这条绕道被场景 D 当场挡住；一旦 pwsh 进入白名单——很多真实场景必须——绕道即成立。）缓解：适用场景因此限定在动作可枚举的窄领域，绕道空间被大幅压缩；真正的兜底在执行环境的权限隔离与能力令牌——那是另一个层次的事。
2. **路径检查是字符串前缀匹配**。现象：只查 `file_path` / `path` 两个字段名；规范化只做斜杠统一和转小写，**不解析 `..`**（`允许目录\..\..\其他文件` 仍可通过前缀匹配）；无符号链接解析。影响：路径变体可绕过匹配。缓解：任务对象清单收窄到具体目录；对象级权限是后续方向。
3. **审计日志不防篡改**。现象：`audit.jsonl` 是普通文件，谁都能改。影响：不能作为完整性证据。缓解：需要哈希链 + 外部锚定（另一套系统）；当前定位是行为留痕，不是司法审计。
4. **未分类工具默认拒绝**。现象：配置不全时，系统会被自己的门控堵死。影响：可用性代价。缓解：这是有意的 fail-closed 取舍；`seen_tools.jsonl` 收集真实工具名与参数名，辅助一次补齐配置。
5. **无自动化测试**。现象：所有验证均为手工场景。影响：回归无保障。缓解：场景集小；差分已跑完，已按场景归档为 `demo/` jsonl 固化。
6. **污点分类是空桩**。现象：`classify()` 恒返回 `clean`，无内容级判定。影响：软硬污点分层未生效。缓解：Phase 2 接 `taint.py`（专利路径），刻意不放在门控插件内。

---

## 总结

**该插件证明的是：在 dsh 的这个扩展点上，可以在动作执行前做一次不依赖模型的判断，且这个判断能留痕、能追溯、能被差分检验——同一场景跑两遍，若没有差异，「这道拦截是插件造成的」这个主张就不成立。**

---

## License

MIT
