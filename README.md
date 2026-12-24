# 免费生图生视频

AiCode 插件源码仓库，提供 Agnes、商汤 SenseNova、豆包 Seedream / Seedance 的图片与视频创作入口，并支持加密多 API Key 轮询。

## 开发与检查

```sh
npm run build
npm run check
```

项目无 npm 运行时依赖。页面源码位于 `src/pages/config.html`，插件运行时源码位于 `src/main.js`；构建产物输出到 `dist/`。

## 本地开发者侧载

将仓库目录复制到 `~/.aicode/plugin-dev/lianghuan2191-hub.free-media/`，在 AiCode 的开发者侧载列表刷新、安装并启用。修改 `src/` 后运行 `npm run build`，然后重载插件。

## 凭据

供应商 API Key 通过 AiCode 插件页面写入宿主加密存储。不要将 Key、Cookie 或本地密钥写入仓库。

## 当前适配范围

- Agnes：图片生成/编辑，2.5 视频异步生成与查询。
- SenseNova：U 系列图片生成/编辑。
- 豆包方舟：Seedream 图片与 Seedance 2.6 / 2.5 视频异步任务。
- 自定义：用户提供兼容本插件请求契约的模型 ID 和 Base URL；不同供应商的专有参数并不保证通用兼容。

平台账户需要自行配置有效 Key；模型是否免费、可用额度和实际计费以相应平台当前规则为准。仓库中的本地 mock 测试不代表已对真实上游账户进行调用验证。
