# one hundred rounds

供使用 Magpie 接入 Codex、Claude Desktop 和 Antigravity 的用户管理供应商会话轮次保护。用户从 Magpie 已启用的供应商中多选，保护所选供应商的全部对话模型。Antigravity 的 Chat Completions 请求需直接选择供应商模型。备用模型列表包含 Magpie 已启用供应商中已启用的对话模型，可独立于保护范围选择。

默认第 95 次请求尝试触发原生压缩，第 97 次在当前请求里本地折叠历史。用户可指定备用模型生成摘要。独立摘要请求返回 403 时改用本地折叠。主会话和子代理都需要继续完成原任务。

## 平台

Magpie 内嵌 Web 页面，使用宿主 bridge 保存插件选项。页面采用原生 HTML、CSS、JavaScript，遵循宿主的沙盒限制。

## 界面

沿用 Magpie 的主题、系统字体、设置行和开关布局。供应商选择与备用摘要模型是主要操作，保存后明确显示结果。
