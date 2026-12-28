# Tether 文档

## 使用与开发

| 文档 | 说明 |
|------|------|
| [usage.md](usage.md) | 使用说明：设置、外观、复制粘贴、通知、Claude Code 集成、MCP、补全、更新、最近关闭、命令行新建会话、hub、会话列表、SSH、工作区搜索、文件树、主机信息 |
| [development.md](development.md) | 开发与构建：架构、前置依赖、开发运行、dev / 安装版隔离、单实例、打包、自动更新与签名、登录自启 |
| [roadmap.md](roadmap.md) | 路线与设计：产品定位、待做项的方案与风险、已做决定、待决问题 |

## 需求文档

| 文档 | 组件 | 说明 |
|------|------|------|
| [frontend-requirements.md](frontend-requirements.md) | `tether.exe`（GUI 查看器） | 职责边界、模块分布、非功能约束、接口；功能行为以 usage.md 为准 |
| [daemon-requirements.md](daemon-requirements.md) | `tetherd.exe`（常驻后台进程） | 逐条需求与验收标准、管道协议，`daemon/` + `proto/` |
| [tether-hub 需求](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md) | `tether-hub`（管理服务器，独立私有仓库 tongxin-77/tether-hub） | 汇总多台机器的会话、远程接管 |

daemon 需求的状态标记：**已实现**（代码已有且经使用验证）/ **已实现未实测**（代码已有，缺少真实环境验证）/ **计划中**（未开始）。

组件间接口：GUI ↔ daemon 走本机命名管道协议（见 [daemon §接口](daemon-requirements.md#4-接口gui--daemon-管道协议)）；daemon ↔ hub 走出站 WSS（见 [hub §接口](https://github.com/tongxin-77/tether-hub/blob/main/docs/requirements.md#4-接口daemon--hub)）。

## 其它

| 文档 | 说明 |
|------|------|
| [editor-tabs-redesign.html](editor-tabs-redesign.html) | 编辑器 / 标签栏 / 文件树改版设计稿；样式部分已在 0.8.3 实现，剩余交互见 roadmap §3.11 |
| [licenses/](licenses/) | 随包内置字体的许可证 |
