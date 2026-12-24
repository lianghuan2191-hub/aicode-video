---
name: agnes-video
description: 使用免费生图生视频插件通过 Agnes 或豆包 Seedance 创建异步视频，支持文生、首帧/首尾帧、参考图片/音频/视频、多 Key 轮询和任务状态查询。
---

# 免费生视频

调用 `plugin__lianghuan2191-hub_free-media__generate_video` 创建任务，未完成时用 `plugin__lianghuan2191-hub_free-media__video_status` 查询。工具调用命名空间为 `plugin__lianghuan2191-hub_free-media__*`，页面名称为“免费生图生视频”。

## 当前供应商

- Agnes：`agnes-video-2.5-flash` / `agnes-video-2.5`，`mode` 为 `text`、`keyframe` 或 `reference`，时长 4–12 秒，720P。
- 豆包 Seedance：官方方舟异步任务接口，支持文生、首帧/首尾帧和参考素材；不同模型的时长、分辨率、参考素材数量以模型约束为准。视频 URL 有效期有限，完成后插件默认下载到工作区。
- 自定义兼容接口：仅在用户明确配置了与插件契约一致的接口后使用，不能把任意平台自动当作已验证适配。

## 任务参数

- `provider` 可选；不传时根据 `model` 自动选择。
- `mode=text` 只需提示词；`mode=keyframe` 至少提供 `first_frame` 或 `last_frame`；`mode=reference` 提供 `images`、`audios` 或 `videos`。
- 参考素材必须是公网 HTTP/HTTPS URL。豆包首尾帧会按官方 `content` 结构发送，并使用 `first_frame` / `last_frame` 角色。
- `wait_seconds` 只控制本次工具等待，不会取消上游任务。返回 `task_id` 后可继续查询。

## 可靠性

Key 池保存在宿主加密存储中，支持轮询、优先策略和失败冷却。不要重复创建同一视频任务；轮询失败时保留 task_id，并把真实上游错误传达给用户。不要伪造百分比进度，只有接口返回进度时才显示。