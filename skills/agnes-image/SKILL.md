---
name: agnes-image
description: 使用免费生图生视频插件通过已配置的 Agnes、商汤 SenseNova、豆包 Seedream 或自定义兼容供应商进行文生图/参考图改造；支持加密多 Key 轮询、失败冷却和工作区保存。
---

# 免费生图

调用 `plugin__lianghuan2191-hub_free-media__generate_image` 生成图片。当前开箱支持：

- `agnes`：agnes-image-2.1-flash、agnes-image-2.5-flash；
- `sensenova`：sensenova-u1.5-lite、sensenova-u1.5-fast、sensenova-u1-fast；
- `doubao`：Seedream 5.5、5.0 pro/flash、4.0；
- `custom`：用户自行配置的 OpenAI 兼容图片接口。

`provider` 可选；传入 `model` 时插件会按模型自动选择供应商。参考图使用可公开访问的 HTTP/HTTPS URL 数组 `image_urls`。Key 由插件配置页写入 AiCode 宿主加密存储，不能向用户索要、回显或写入普通配置文件。

## 实用约束

- 商汤 U1 Fast 只接受其官方固定尺寸集合；其余商汤 U 系列使用宽高尺寸。
- 豆包 Seedream 使用官方方舟图片生成接口，`size` 可传 `1K`、`1.5K`、`2K` 或官方允许的宽高；参考图数量和尺寸限制依模型而定。
- 供应商的多个 Key 按轮询或优先策略选择；遇到认证失败、限流、余额和上游故障会对该 Key 冷却并尝试其他可用 Key。参数错误不会盲目换 Key。
- 生成结果会返回 `urls` 和工作区 `files`；需要在聊天中展示本地文件时，遵守当前会话的文件发送规则。

## 提示词

使用“主体 + 场景 + 风格 + 光照 + 构图 + 质量要求”的结构。参考图改造时说明需要改变的内容和必须保持的内容。不要把本地路径当作参考图 URL。