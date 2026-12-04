<div align="center">

# ImageGen Studio

### 把 ZCode 对话，变成你的 AI 图像工作室

**一句话出图 · 对话内改图 · GIF / SVG · 跨会话画廊 · 自动模型路由**

[![Tests](https://img.shields.io/badge/tests-157%20passed-22c55e)](.github/workflows/test.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-ready-8b5cf6)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b)](LICENSE)

</div>

![ImageGen Studio — 从对话到画廊，再到作品](docs/assets/hero.png)

> 不用离开对话，不用手动搬运文件。让灵感出现，也让作品被好好管理。

## 真实界面预览

不是概念稿，下面是实际运行中的任务卡片。生成状态、模型信息、图片预览和快捷操作都直接出现在对话里。

![ImageGen Studio 真实任务卡片](docs/assets/ui-card.png)

界面特写：顶部展示任务状态与操作入口，底部展示真实模型、尺寸、格式、耗时和保存路径。

![ImageGen Studio 真实任务卡片特写](docs/assets/ui-card-detail.png)

> 截图来自真实使用场景，本机路径已替换为示例相对路径。

## 为什么是 ImageGen Studio？

大多数生图工具解决的是“把图生成出来”。

ImageGen Studio 想解决的是完整工作流：**描述灵感 → 生成作品 → 继续微调 → 沉淀到画廊 → 随时找到并复用。**

它不是一个简单的 API 包装，而是一套为 ZCode 打造的创作体验：

- **即时反馈**：提交即返回任务卡片，多张图片逐张显示进度，不必等待整批结束。
- **持续创作**：在对话里换背景、改风格、融合参考图，原图默认保留。
- **作品资产化**：图片自动登记到跨会话画廊，支持搜索、筛选、导出与批量整理。
- **更稳的工程底座**：字节级图片校验、任务快照、失败槽位重试、模型降级与敏感配置保护。

## 能做什么？

| 创作能力 | 你可以这样描述 |
| :--- | :--- |
| **静态图片** | “生成一张赛博朋克咖啡店横版海报。” |
| **多图变体** | “生成 3 张不同造型的头像。” |
| **图片编辑** | “把背景换成雪夜街道，主体和构图不变。” |
| **局部重绘** | 使用 `mask` 精确修改局部，或用 `markup` 圈画表达意图。 |
| **多图融合** | 传入 1–16 张参考图，用自然语言说明各图角色。 |
| **GIF 动图** | “做一个灯笼随风轻晃的循环 GIF。” |
| **SVG 矢量** | “生成一个极简线性相机图标，不要文字。” |
| **画廊管理** | 按类型筛选、按提示词搜索、批量导出或删除。 |

### 一次多说，少点几次

同一任务支持最多 4 个图片槽位，共用一张实时卡片：

```text
相同画面，多种尝试           每张都有独立描述
prompt + n=3          →     prompts = [画面 A, 画面 B, 画面 C]
```

需要拼图、九宫格或对比图？把它描述成一张完整画面即可，不需要拆成多次请求。

## 产品亮点

### ⚡ 任务卡片，进度看得见

每个图片槽位都有独立状态：等待中、生成中、成功、失败或中断。单张失败可以只重试该槽位，不必重新生成整批作品。

### 🎨 从生成到修改，不断档

图片完成后可以直接继续微调。支持保持主体、构图、配色与文字不变，只修改你指定的部分；同名输出自动版本化，默认不覆盖原图。

### 🖼️ 跨会话作品画廊

所有已登记图片集中管理，不再散落在聊天记录里：

- PNG / JPEG / WebP / GIF / SVG 类型筛选
- 提示词、模型、文件名搜索
- 预览缓存回收，浏览更轻快
- 单张下载、选中批量导出
- 引用图片到下一轮对话，快速继续创作

### 🧠 智能模型路由

根据模型目录自动选择高质量或快速模型，支持版本与分辨率路由。遇到模型不可用时，只从缓存目录降级一次，并在结果中说明原因。

### 🔐 密钥保护与可靠性

Windows 下通过 DPAPI 加密保存密钥；公开设置视图始终脱敏。图片按真实字节验证完整性，大图自动分块读取，避免把损坏或伪装的内容当成成品。

## 快速开始

### 环境要求

- **ZCode** 桌面环境
- **Node.js 22.13+**（推荐 Node.js 24）
- 一个提供 **OpenAI 兼容图像接口**的服务商，以及可用 API Key

> 运行核心不依赖第三方 npm 包。`node:sqlite` 用于本地画廊和任务持久化。

### 1. 构建插件

```bash
npm run build
```

构建会将 `src/` 中的模块与 UI 复制到 `dist/`，并执行语法检查。

### 2. 作为 ZCode 本地插件加载

仓库根目录已提供可直接使用的本地市场清单：

```text
marketplace.json
```

将本仓库根目录作为 ZCode 本地插件市场加载即可，插件入口为 `.zcode-plugin/plugin.json`。

插件会注册：

- `imagegen-studio` MCP 服务
- 对话内图片任务卡片
- 右侧栏“生图画廊”
- `imagegen-studio` Skill
- SessionStart 使用规则

### 3. 配置服务商

打开右侧栏 **生图画廊 → 设置**，填写：

| 配置项 | 说明 |
| :--- | :--- |
| Base URL | OpenAI 兼容接口地址，通常以 `/v1` 结尾 |
| API Key | 你的服务商密钥 |
| 高质量默认模型 | 留空时使用自动路由 |
| 快速默认模型 | 留空时使用自动路由 |
| 默认档位 | 静图默认 2K；GIF 使用经验证的小尺寸预设 |

保存后点击 **检测连接**，确认模型目录可以正常获取。

> 插件默认从用户私有配置目录读取设置，不会把密钥写入项目仓库。Windows 下新保存的密钥使用 DPAPI 加密。

### 4. 开始创作

直接用自然语言告诉 ZCode：

```text
生成一张横版咖啡店海报，霓虹招牌，雨夜街道，留出标题区。

生成 3 张不同造型的中国美女头像。

把这张图的背景换成雪夜街道，主体、姿势、服装和构图完全不变。

做一个纸灯笼随风轻晃的循环 GIF，固定机位，首尾无缝衔接。

生成一个极简线性风格的相机 SVG 图标，纯色描边，无文字。
```

## 架构一览

```text
ZCode 对话宿主
├── Skill + SessionStart Hook     创作规则与工具路由
└── ImageGen Studio MCP Server
    ├── Tools                    生图 / GIF / 改图 / 等待 / 诊断
    ├── MCP App UI               实时任务卡片 + 侧栏画廊
    ├── Jobs                     进度、重试、恢复、任务快照
    ├── Store                    图片落盘、SQLite、全局资产登记
    ├── Catalog                  模型缓存、自动路由、降级
    ├── Validator                图片字节与 SVG 安全校验
    └── OpenAI-compatible Client 生成、编辑与模型目录请求
```

## 项目结构

```text
imagegen-studio/
├── .zcode-plugin/plugin.json   # 插件清单
├── skills/                     # Agent 使用规范
├── hooks/                      # SessionStart Hook
├── src/
│   ├── server.mjs              # MCP 工具与资源
│   ├── client.mjs              # 服务商 HTTP 客户端
│   ├── catalog.mjs             # 模型目录与路由
│   ├── config.mjs              # 配置与密钥保护
│   ├── jobs.mjs                # 任务状态管理
│   ├── store.mjs               # SQLite 与资产管理
│   ├── validator.mjs           # 图片完整性校验
│   └── ui/                     # 卡片与画廊
├── scripts/build.mjs           # 零依赖构建
└── tests/                      # Node 内置测试
```

## 开发与测试

```bash
# 构建
npm run build

# 运行全部测试
npm test

# 构建并测试
npm run check
```

测试使用本地 mock 服务商和临时目录，不会调用真实生图接口，也不会消耗 API 额度。

## 安全与使用说明

- 请勿把 API Key、`provider.json`、`.env` 或生成目录提交到版本控制。
- 编辑输入默认限制在当前工作区或已登记的画廊资产中。
- 画廊删除会同时删除对应磁盘文件，操作前请确认。
- 生成请求遇到结果未知或下载失败时不会盲目重发，避免重复扣费。
- SVG 会拒绝脚本与 `javascript:` 等危险内容。
- 上游模型、额度、尺寸和 GIF 帧数以实际服务商返回为准。

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交前请运行：

```bash
npm run check
```

也欢迎贡献新的服务商适配、画廊体验改进、测试与文档。

## License

基于 [MIT License](LICENSE) 开源。自由使用、修改与分发。
