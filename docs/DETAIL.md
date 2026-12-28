# 行号式 apply_patch

用省 token 的行号补丁工具替换内置的上下文匹配 `apply_patch`。本 bundle 会在 standard、ptc、cordis 三个 preset 中把 `tool-fs` 的 `applyPatch` 置为 `false`（停用内置工具），并挂载同名替代工具。

## 为什么

内置工具要求每一行被删除/替换的内容在补丁里逐行原样出现（`-` 行 + 上下文行）。删除 200 行就要在补丁里写约 200 行。本工具的 hunk 用**原始行号**寻址（`@@ start,end`），同样一次删除只需两个数字。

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
- `<start>,0` 或 `<start>`：纯插入，新内容插在第 start 行之前。
- `+` 行是新内容（单独的 `+` 表示空行）。
- 一个补丁可含多个文件段、每文件多个 hunk；删除范围不得重叠；越界行号报错。
- `*** Create File:` 的目标必须不存在（拒绝覆盖），父目录必须已存在；新文件为 UTF-8 无 BOM + LF。
- 路径相对会话工作目录。

## 工作流

1. `read` 目标文件（行号来自 read 的带行号窗口）。
2. 把一个文件的所有改动（可含多文件、创建、删除）组织进一个补丁。
3. 调用一次 `apply_patch`。整个补丁先整体校验（语法、存在性、范围、重叠），被拒则**一个字节都不写**。

## 保证与限制

- 校验全有或全无；提交阶段按补丁顺序执行，**首个失败即停、不回滚**——重试前先重读受影响文件。
- 行号以"最近一次 read"为基准；若文件在 read 之后被改动，补丁可能落到错误行。本环境假设单一写者，未内置漂移防护。
- 保留每个文件的多数投票行尾（CRLF/LF/CR）与末尾换行状态；更新按原行尾重写。
- 仅 UTF-8。非 UTF-8（如 GBK）文件：直接使用已停用的 file-patch skill 脚本（保留在 `~/.dsh/skills/file-patch.bak-20261228\scripts\patch_file.py`）。
- 仅本地执行主机（exec-host 调用会明确报错）；无沙箱升级字段——受限后端下越权写直接报 `FsError`，不会静默放行。
- 不支持 `*** Move to:`（遇到会明确报错；移动请用 shell 后再就地打补丁）。
- 同名替换：既有会话保持原有工具集，**新会话**才生效。
- preset 覆盖完整重述了 shipped 声明；DSH 大版本升级若改动 preset，需同步本 bundle 的 `cordis.patch.yml`。