# 行号式补丁工具 line_patch_preview / line_patch_apply

用省 token 的行号补丁工具替换内置的上下文匹配 `apply_patch`，并采用已停用的 file-patch skill 的**先预览、后应用**纪律。本 bundle 会在 standard、ptc、cordis 三个 preset 中把 `tool-fs` 的 `applyPatch` 置为 `false`（停用内置工具），并以**顶层 Host 条目**（`insert:` 行）挂载替代工具对 `line_patch_preview` + `line_patch_apply`——刻意不与内置 `apply_patch` 同名；放 Host 而非 preset 内是为了进入 HMR 热重载管理（见"保证与限制"），代价是工具对所有 preset 全局注册。

## 为什么

内置工具要求每一行被删除/替换的内容在补丁里逐行原样出现（`-` 行 + 上下文行）。删除 200 行就要在补丁里写约 200 行。本工具对的 hunk 用**原始行号**寻址（`@@ start,end`），同样一次删除只需两个数字。

两阶段协议补上行号补丁原有的短板：行号以"最近一次 read"为基准，文件若在读后被动过，补丁可能落到错误行。现在**应用前会逐文件核对 SHA-256 快照**——预览之后任何目标文件发生改动（即使在 hunk 区域之外），应用会被整体拒绝，一个字节都不写。

## 补丁格式

```text
*** Begin Patch
*** Update File: <path>
@@ <start>,<end>
+<新行1>
+<新行2>
*** Create File: <path>
+<新文件第1行>
*** Delete File: <path>
*** End Patch
```

- 行号 1-based，始终指**原文件**（即最近一次 read 看到的文件）；`start` 从 1 开始。
- `<start>,<end>`（end >= start）：对原文件第 start 至 end 行（含）操作；后面有 `+` 行 = 替换，没有 `+` 行 = 删除。
- `<start>`：纯插入，新内容插在第 start 行之前。
- `+` 行是新内容（单独的 `+` 表示空行）。
- 一个补丁可含多个文件段、每文件多个 hunk；删除范围不得重叠；越界行号报错。
- `*** Create File:` 的目标必须不存在（拒绝覆盖），父目录必须已存在；新文件为 UTF-8 无 BOM + LF。
- 路径相对会话工作目录。

## 工作流

1. `read` 目标文件（行号来自 read 的带行号窗口）。
2. 把一个文件的所有改动（可含多文件、创建、删除）组织进一个补丁，调用 `line_patch_preview`。整个补丁先整体校验（语法、存在性、范围、重叠），返回**逐 hunk 预览**（file-patch skill 的 Preview Format：hunk 上下各最多 2 行上下文、截断 20 字符、`+`/`-` 行完整、`<head>`/`<tail>` 标记）和一个 **4 字符 id**；预览文本、补丁原文与各文件 SHA-256 快照存入系统临时文件夹 `%TEMP%\dsh-line-patch\<id>\`（`preview.txt` / `patch.txt` / `state.json`）。**此阶段不写任何工作区文件。**
3. 确认预览后调用 `line_patch_apply(id)`。以 id 为凭证读回补丁，逐文件核对与预览时快照一致：不一致→整体拒绝（stale，提示重新预览），一致→按补丁顺序提交。apply 无论成败都自动删除临时凭证（execute 的 finally 统一消费；失败保留曾假定了 agent 会取回这些文件，两阶段协议下无必要），并给用户渲染一张**结果时 diff 卡片**（上下文 hunk，与内置工具视觉一致；`diff` 包不可解析时退化为整文件 diff）。

## 保证与限制

- 预览阶段全有或全无：校验失败则什么都不存；应用阶段提交按补丁顺序执行，**首个失败即停、不回滚**——重试前需重新预览。
- **stale 检测是严格模式**：预览后目标文件任何改动（即使不在 hunk 区域）都会拒绝应用；这是有意的保守选择。
- 保留每个文件的多数投票行尾（CRLF/LF/CR）与末尾换行状态；更新按原行尾重写。
- 仅 UTF-8。非 UTF-8（如 GBK）文件：直接使用已停用的 file-patch skill 脚本（保留在 `~/.dsh/skills/file-patch.bak-20261228\scripts\patch_file.py`）。
- 仅本地执行主机（exec-host 调用会明确报错）；每次变更走 `fs/write-intent` / `fs/delete-intent` 策略槽取得守卫，并解析每调用的会话沙箱策略传给 fs 后端（与内置 tool-fs 一致，会话预设如 danger-full-access 正常放行）；无升级字段——受限模式下越界写直接报 `FsError`，不会静默放行，也不会请求提权。
- 不支持 `*** Move to:`（遇到会明确报错；移动请用 shell 后再就地打补丁）。
- 预览凭证存于系统临时文件夹，apply 无论成败都即删（execute 的 finally 统一消费；失败保留曾假定了 agent 会取回这些文件，两阶段协议下无必要）；从未应用的预览在下次分配 id 时按 24 小时 TTL 清扫（以 state.json 的 created 计时，缺失/损坏时回退目录 mtime）。
- 挂载与热重载：preset 子插件是惰性表达式、无 Loader 条目归属，被 dsh-hmr 判 `unmanaged-plugin`——改代码只能重启应用。顶层 Host 条目是受管理的 Loader 条目，改 `index.js` 后 HMR 会驱逐旧模块并用新文件重启条目（热重载）。但**既有会话仍保持会话开始时的工具集**，新工具/新 schema 需新会话才可见；bundle 的 `cordis.patch.yml` 改动不在 HMR 监视范围，结构变更需重启或经 profile patch 文件触发 recompose。
- 工具名刻意避开内置 `apply_patch`：与内置工具零冲突，preset 覆盖只需关内置、无需处理同名。
- preset 覆盖完整重述了 shipped 声明；DSH 大版本升级若改动 preset，需同步本 bundle 的 `cordis.patch.yml`。