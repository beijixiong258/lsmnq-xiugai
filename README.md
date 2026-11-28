# 白龙娘陪你玩游戏

《历史模拟器：崇祯》的本地 AI 网关。网关只监听本机，转发服务使用 Windows Node.js 原生模块，不需要安装 npm 依赖。Windows 桌面窗口通过 WebView2 显示页面。默认透传请求及上游响应，支持 JSON 和 SSE。

## 启动并接入游戏

1. 下载 `ChongzhenGateway.exe` 和 `prompts.zip`。解压后，把 `prompts` 文件夹放到 EXE 旁边，保留子目录结构。[Windows Release](https://github.com/beijixiong258/lsmnq-xiugai/releases/tag/windows)
2. 双击 `ChongzhenGateway.exe` 打开网关。窗口内可切换首页、监控和上游配置，关闭窗口会停止后台网关。
3. 在网关的「上游配置」手动填写并保存上游 Base URL，再打开游戏的「自接 API」设置。若有协议选项，选择 OpenAI 兼容。按下表填写：

   | 游戏字段 | 填写内容 |
   | --- | --- |
   | API 地址 / Base URL | 默认 `http://127.0.0.1:1145/v1`，也可填 `http://127.0.0.1:1145`。如改了端口，以首页显示的实际地址为准。不要附加 `/chat/completions`。 |
   | API Key | 填所选上游的实际 API Key，只填密钥本身，不加 `Bearer`，不要填控制台显示的资源 ID。默认由游戏发送，网关不保存。 |
   | 模型 | 填所选上游可用的精确模型 ID；火山方舟也可填自己已配置的 `ep-…` 推理接入点 ID。例如，方舟官方示例使用 `doubao-seed-2-1-pro-260915`，需先确认自己的账号可调用。 |

4. 在游戏中发起一次 AI 对话。看板会先显示进行中的条目，结束后可查看完整响应。两种本地地址均将 `/chat/completions` 拼到上游 Base URL；例如方舟收到 `/api/v3/chat/completions`，自定义上游若以 `/v1` 结尾则收到 `/v1/chat/completions`。

端口被其他程序占用时，请先释放端口，再重新启动网关。桌面程序适用于 Windows x64，EXE 已包含 Node.js、.NET Windows Desktop Runtime 和备用 WebView2 Runtime。

自行打包时，发布 `desktop/ChongzhenGateway.csproj`。用 `NodeRuntimePath` 指定包含 Windows x64 `node.exe` 和 `LICENSE` 的目录，用 `WebView2RuntimePath` 指定微软 WebView2 Fixed Version x64 解压目录。发布目录中的 `ChongzhenGateway.exe` 可与 `prompts` 一起分发。

## 页面

- **首页 `/`**：复制游戏 API 地址、切换提示词模式。
- **实时监控 `/monitor`**：左侧按角色或关键词（玩家摘要、模型、角色、路径、错误或状态码）过滤，也可翻页查看历史。`已劫持` 表示系统提示词确实有变动；Key 或模型覆盖会单独标记。右侧可切换：
  - **结构化 · Pretty JSON**：选择原始上行、转发上行或下行响应，展开 JSON 树。SSE 还提供解析后的事件和拼装文本。
  - **原始 · Raw**：查看原始请求方法、路径、完整 URL、头和正文，以及响应状态行、头和正文。可以复制原始上行。UTF-8 响应保留原始文本，包括 SSE 分隔和结束标记；压缩或非文本正文保留原始字节的 Base64。`Authorization`、Cookie 等敏感头保留名称、隐藏取值；转发不受脱敏影响。
  - **提示词**：查看实际转发给模型的系统提示词、开发者提示词和网关追加的阶段指令。默认渲染 Markdown，也可切换到原文。
- **上游模型配置 `/settings`**：手动填写可信上游 Base URL，点击「获取模型列表」后从下拉框选择。获取列表使用模型下方的临时 Key 或已启用的覆盖 Key，临时 Key 不会保存。选「跟随游戏」时使用游戏传来的模型。保存后，新请求立即使用最新的转发配置，在途请求继续使用原设置。监听端口在下次启动时生效，重启前首页显示当前可用的游戏地址，重启后请同步更新游戏内的地址。

### 官方上游地址

| 供应商 | Base URL | 说明 |
| --- | --- | --- |
| 豆包 · 火山方舟标准推理 | `https://ark.cn-beijing.volces.com/api/v3` | 官方 OpenAI 兼容对话地址为 `https://ark.cn-beijing.volces.com/api/v3/chat/completions`，使用开通了相应模型权限的方舟 API Key。 |
| 豆包 · Coding Plan | `https://ark.cn-beijing.volces.com/api/coding/v3` | OpenAI 兼容的编程套餐专属地址。套餐权益只适用于官方支持的工具，不用于本游戏；标准推理不抵扣 Coding Plan 额度。 |
| DeepSeek 官方 | `https://api.deepseek.com` | 使用 DeepSeek 的 Key 和模型 ID。 |

方舟官方文档列出的新版密钥格式是 `ark-<uuid>-<suffix>`，但**不能靠 `ark-` 前缀判断密钥权限或套餐**；以方舟控制台与模型权限为准。没有用真实凭据做联调；如密钥曾被分享，建议先轮换。官方资料：[兼容 OpenAI SDK](https://docs.volcengine.com/docs/ark/compatible-with-openai-sdk?lang=zh)、[对话 API](https://docs.volcengine.com/docs/ark/chat-api?lang=zh&redirect=1)、[新手入门（密钥格式）](https://docs.volcengine.com/docs/ark/quick-start-beginner?lang=zh)、[查询推理用量（资源 ID 与密钥的区别）](https://docs.volcengine.com/docs/ark/get-inference-usage-api?lang=zh)、[Coding Plan 接入](https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools?lang=zh)、[Coding Plan 常见问题](https://docs.volcengine.com/docs/ark/coding-plan-personal-faq?lang=zh)、[DeepSeek API](https://api-docs.deepseek.com/zh-cn/)。

## 三档提示词模式

在首页切换，设置立即生效并自动保存。

| 模式 | 行为 |
| --- | --- |
| 透传 `passthrough`（默认） | 不改写提示词。 |
| 优化 `optimized` | 明末世界推演官使用共享世界骨架，Phase 1 的最后一条玩家消息追加优化版阶段指令。 |
| 独裁 `dictator` | 替换系统消息的背景前言，保留数据库附录和执行契约。各阶段共用意图规则，Phase 1 追加规划指令，Phase 3 追加报告规则。 |

世界推演官须同时具备系统消息的「你是明末世界推演官」与 `# Harness Agent 能力契约`、非空 `tools`，以及玩家消息的 `Harness 稳定前缀锚点`。阶段取自最后一条玩家消息。Phase 1 修复和 Phase 2 不追加阶段指令。皇帝秘书始终透传。独裁模式下，网关会在本地应答任务管理请求，将识别出的历史任务判为可完成，并裁减君臣对话中的部分数据表和历史消息。

桌面 EXE 内置三档规则，从旁边的 `prompts/` 加载提示词。修改提示词文件后，新请求会读取更新后的内容。源码运行时可编辑 `rules.json` 的 `modes`，支持 `patch`、`replace_full`、`replace_before_marker` 和 `appendUserByPhase`。

## 本地数据与边界

- 桌面版将完整会话和响应写到 `%LOCALAPPDATA%\ChongzhenGateway\logs\requests.jsonl`，重启可继续查询。日志不会自动轮换，需要时在看板上点击「清空记录」。清空前已开始的请求可以继续转发，但不会补写回日志。日志不做正文脱敏，不要公开分享日志或包含个人信息的原始视图。
- 默认配置的上游 Base URL、覆盖 Key 和覆盖模型名为空。桌面版将从界面保存的设置写入当前 Windows 用户的注册表。主动开启 Key 覆盖并保存时，覆盖 Key 以明文保存在本机设置中，配置接口不会回显。切换不同上游地址时，如仍要覆盖 Key，必须重新填写。只向可信上游转发真实游戏 Key，建议使用 HTTPS。
- 支持本机 `POST /chat/completions` 及 `GET /models`（两者也可加 `/v1`）。请勿使用端口转发或反向代理把看板暴露到公网。
- 请求体上限为 64 MiB；上游响应边转发边旁路缓存，结束后写盘。请求时限为整个上游请求的总时限；若已在流式输出，超时只能中断连接并在看板记录原因。模型可能生成很长的响应，注意本机内存和磁盘空间。
