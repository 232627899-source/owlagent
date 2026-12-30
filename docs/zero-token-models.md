# 零词元模型配置 · ZeroToken model guide

QA22 · 2026-12-30 UTC

## 添加模型

1. 在「模型配置」中点「添加模型」，选择「零词元大模型」。预设已固定基础地址为 `https://zzq.si/v1`，无需另填或拼接路径。「注册获取 API Key」是推荐链接，旁边的「配置文档」可直接打开服务商文档。
2. 在本机填写 API Key，点「测试连通」。OwlAgent 通过 [GET /v1/models](https://zzq.si/docs/api-reference/models) 获取当前密钥可用的型号。核对所选型号和用途后点「保存」。
3. 如果在服务商目录中能看到型号，却无法绑定，请检查当前密钥所属分组、服务商是否已为该账户开放，以及下表中的接口支持状态。请勿把密钥写到反馈、截图或源码中。

[公开目录](https://zzq.si/models)这次列出 164 个 ID，应用的内置目录已全部收录。按应用的预设分组，Claude 有 18 个，OpenAI 有 29 个，国内组有 117 个。相比上次增加 10 个，未移除任何型号。143 个型号至少有一种用途通过了离线请求构造检查。其余 21 个只供识别，包括实时会话、专用配音、语音克隆、三维后处理等，应用会阻止不兼容的用途。

[配置总览](https://zzq.si/docs) · [模型命名](https://zzq.si/docs/models/overview) · [图像](https://zzq.si/docs/features/image-generation) · [向量](https://zzq.si/docs/api-reference/embeddings)

## Setup

In **Model setup**, choose **Add model** and then **ZeroToken models**. This preset already uses `https://zzq.si/v1`. There is no URL to enter. **Register for an API key** is a referral link. **Setup guide** opens the provider documentation. Enter your own API key, select **Test connection**, review the returned models and their assigned roles, then save your selection. Availability depends on your account, access group and service. Keep credentials out of screenshots and issue reports.

OwlAgent recognizes all 164 public IDs in the snapshot. The offline checks covered request construction for 143 models. The remaining 21 are listed for identification and cannot be assigned to an incompatible role. No paid generation, account permissions, service quality, or live pricing were tested. Endpoint paths below identify requests made by the adapters. They are not values to paste into the base URL field.

## 本次新增 · New IDs

`claude-fable-5-2`, `claude-mythos-5-2`, `claude-opus-5-6`, `claude-sonnet-5-6`, `gpt-6.1-terra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.3-astra`, `gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`

## 能力表 · Model matrix

多个用途可共享同一接口。空白用途用横线标记。 Roles can share a route. A dash means no compatible role is enabled.

| Model ID | 分组 · Group | 用途 · Enabled roles | 离线适配路径 · Request paths |
| --- | --- | --- | --- |
| `claude-fable-5` | claude | chat, coding, translate | /chat/completions |
| `claude-fable-5-1` | claude | chat, coding, translate | /chat/completions |
| `claude-fable-5-2` | claude | chat, coding, translate | /chat/completions |
| `claude-haiku-4-5-20251001` | claude | chat, coding, translate | /chat/completions |
| `claude-haiku-5-5` | claude | chat, coding, translate | /chat/completions |
| `claude-mythos-5-2` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-4-5-20251101` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-4-6` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-4-7` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-4-8` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-5` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-5-5` | claude | chat, coding, translate | /chat/completions |
| `claude-opus-5-6` | claude | chat, coding, translate | /chat/completions |
| `claude-sonnet-4-5-20250929` | claude | chat, coding, translate | /chat/completions |
| `claude-sonnet-4-6` | claude | chat, coding, translate | /chat/completions |
| `claude-sonnet-5` | claude | chat, coding, translate | /chat/completions |
| `claude-sonnet-5-5` | claude | chat, coding, translate | /chat/completions |
| `claude-sonnet-5-6` | claude | chat, coding, translate | /chat/completions |
| `codex-auto-review` | openai | chat, coding, translate | /chat/completions |
| `deepseek-v4-flash` | cn | chat, coding, translate | /chat/completions |
| `deepseek-v4-flash-0731` | cn | chat, coding, translate | /chat/completions |
| `deepseek-v4-pro` | cn | chat, coding, translate | /chat/completions |
| `deepseek-v4-pro-0813` | cn | chat, coding, translate | /chat/completions |
| `deepseek-v4.1-flash` | cn | chat, coding, translate | /chat/completions |
| `deepseek-v4.1-flash-1017` | cn | chat, coding, translate | /chat/completions |
| `deepseek/deepseek-flash` | cn | chat, coding, translate | /chat/completions |
| `deepseek/deepseek-v4-flash-vision-exp` | cn | chat, coding, translate | /chat/completions |
| `glm-5` | cn | chat, coding, translate | /chat/completions |
| `glm-5-turbo` | cn | chat, coding, translate | /chat/completions |
| `glm-5.1` | cn | chat, coding, translate | /chat/completions |
| `glm-5.2` | cn | chat, coding, translate | /chat/completions |
| `glm-5.3` | cn | chat, coding, translate | /chat/completions |
| `glm-5.3-flash` | cn | chat, coding, translate | /chat/completions |
| `glm-5.3-flashx` | cn | chat, coding, translate | /chat/completions |
| `glm-5v-turbo` | cn | chat, coding, translate | /chat/completions |
| `gpt-4o-audio-preview` | openai | chat, coding, translate | /chat/completions |
| `gpt-4o-realtime-preview` | openai | — | 仅识别 · Listed only |
| `gpt-5.2` | openai | chat, coding, translate, image | /chat/completions, /images/generations |
| `gpt-5.2-chat-latest` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.2-pro` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.3-codex-spark` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.4` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.4-mini` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.6` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.6-luna` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.6-sol` | openai | chat, coding, translate | /chat/completions |
| `gpt-5.6-terra` | openai | chat, coding, translate | /chat/completions |
| `gpt-6` | openai | chat, coding, translate | /chat/completions |
| `gpt-6-astra` | openai | chat, coding, translate | /chat/completions |
| `gpt-6-luna` | openai | chat, coding, translate | /chat/completions |
| `gpt-6-sol` | openai | chat, coding, translate | /chat/completions |
| `gpt-6.1-sol` | openai | chat, coding, translate | /chat/completions |
| `gpt-6.1-terra` | openai | chat, coding, translate | /chat/completions |
| `gpt-6.2-astra` | openai | chat, coding, translate | /chat/completions |
| `gpt-6.2-sol` | openai | chat, coding, translate | /chat/completions |
| `gpt-6.3-astra` | openai | chat, coding, translate | /chat/completions |
| `gpt-image-1` | openai | image | /images/generations + /images/edits |
| `gpt-image-1.5` | openai | image | /images/generations + /images/edits |
| `gpt-image-2` | openai | image | /images/generations + /images/edits |
| `gpt-image-2.5-flare` | openai | image | /images/generations + /images/edits |
| `gpt-image-2.5-sunburst` | openai | image | /images/generations + /images/edits |
| `gpt-image-2.6-flare` | openai | image | /images/generations + /images/edits |
| `gpt-image-2.6-sunburst` | openai | image | /images/generations + /images/edits |
| `hunyuan-role-latest` | cn | chat, coding, translate | /chat/completions |
| `hunyuan-t1-vision-20250916` | cn | chat, coding, translate | /chat/completions |
| `hunyuan-turbos-vision-video-20250728` | cn | chat, coding, translate | /chat/completions |
| `hy-3d-3.0` | cn | threed | /api/3d/submit + /api/3d/query |
| `hy-3d-3.1` | cn | threed | /api/3d/submit + /api/3d/query |
| `hy-3d-component` | cn | — | 仅识别 · Listed only |
| `hy-3d-express` | cn | threed | /api/3d/submit + /api/3d/query |
| `hy-3d-format` | cn | — | 仅识别 · Listed only |
| `hy-3d-motion` | cn | — | 仅识别 · Listed only |
| `hy-3d-retopology` | cn | — | 仅识别 · Listed only |
| `hy-3d-rigging` | cn | — | 仅识别 · Listed only |
| `hy-3d-texture` | cn | — | 仅识别 · Listed only |
| `hy-3d-uv` | cn | — | 仅识别 · Listed only |
| `hy-asr-3.0-preview` | cn | — | 仅识别 · Listed only |
| `hy-image-v3` | cn | image | /images/generations |
| `hy-image-v3.5-preview` | cn | image | /images/generations |
| `hy-mt2-lite` | cn | translate | /chat/completions |
| `hy-mt2-plus` | cn | translate | /chat/completions |
| `hy-mt2-pro` | cn | translate | /chat/completions |
| `hy-role` | cn | chat, coding, translate | /chat/completions |
| `hy-video-v1.5` | cn | video | /wand/hunyuan-video/generation |
| `hy-vision-2.0-instruct` | cn | chat, coding, translate | /chat/completions |
| `hy-world2-panorama` | cn | image | /images/generations |
| `hy-world2-scene` | cn | — | 仅识别 · Listed only |
| `hy3` | cn | chat, coding, translate | /chat/completions |
| `hy4-preview` | cn | chat, coding, translate | /chat/completions |
| `indextts-2` | cn | — | 仅识别 · Listed only |
| `kimi-k2.6` | cn | chat, coding, translate | /chat/completions |
| `kimi-k2.7-code` | cn | chat, coding, translate | /chat/completions |
| `kimi-k2.7-code-highspeed` | cn | chat, coding, translate | /chat/completions |
| `kimi-k2.8-preview` | cn | chat, coding, translate | /chat/completions |
| `kimi-k3` | cn | chat, coding, translate | /chat/completions |
| `kinfra-text-embedding-0.6b` | cn | embedding | /embeddings |
| `kinfra-text-embedding-4b` | cn | embedding | /embeddings |
| `kinfra-vl-embedding-2b` | cn | embedding | /embeddings/multimodal |
| `kinfra-vl-embedding-8b` | cn | embedding | /embeddings/multimodal |
| `kling-image-o1` | cn | image | /images/generations |
| `kling-image-v3` | cn | image | /images/generations |
| `kling-image-v3-omni` | cn | image | /images/generations |
| `kling-video-motion-control-v2.6` | cn | video | /wand/kling/motion-control |
| `kling-video-motion-control-v3.0` | cn | video | /wand/kling/motion-control |
| `kling-video-o1` | cn | video | /wand/kling/omni-video |
| `kling-video-v2.5-turbo` | cn | video | /wand/kling/text-to-video |
| `kling-video-v2.6` | cn | video | /wand/kling/text-to-video |
| `kling-video-v3` | cn | video | /wand/kling/text-to-video |
| `kling-video-v3-omni` | cn | video | /wand/kling/omni-video |
| `kling-video-v3-turbo` | cn | video | /wand/kling/text-to-video |
| `kling-video-v4` | cn | video | /wand/kling/text-to-video |
| `mimo-v2.5-pro` | cn | chat, coding, translate | /chat/completions |
| `mimo-v2.6-flash` | cn | chat, coding, translate | /chat/completions |
| `mimo-v2.6-pro` | cn | chat, coding, translate | /chat/completions |
| `minimax-m2.7` | cn | chat, coding, translate | /chat/completions |
| `minimax-m3` | cn | chat, coding, translate | /chat/completions |
| `minimax-m3.1-flash` | cn | chat, coding, translate | /chat/completions |
| `minimax-music-v2.6` | cn | music | /wand/minimax-music/generation |
| `minimax-music-v3.0` | cn | music | /wand/minimax-music/generation |
| `minimax-speech-02-hd` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-speech-02-turbo` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-speech-2.6-hd` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-speech-2.6-turbo` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-speech-2.8-hd` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-speech-2.8-turbo` | cn | voice | /wand/minimax-tts/sync_tts |
| `minimax-video-h3` | cn | video | /wand/minimax-video-v2/generation |
| `minimax-video-h3-max` | cn | video | /wand/minimax-video-v2/generation |
| `minimax-video-v2.3` | cn | video | /wand/minimax-video/generation |
| `minimax-video-v2.3-fast` | cn | video | /wand/minimax-video/generation |
| `minimax-voice-clone` | cn | — | 仅识别 · Listed only |
| `minimax-voice-design` | cn | — | 仅识别 · Listed only |
| `mureka-music-v9` | cn | music | /wand/mureka-music/instrumental-generation |
| `pixverse-video-c1` | cn | video | /wand/pixverse/text-to-video |
| `pixverse-video-v5.6` | cn | video | /wand/pixverse/text-to-video |
| `pixverse-video-v6.0` | cn | video | /wand/pixverse/text-to-video |
| `seedream-image-v5.0-flash` | cn | image | /images/generations |
| `seedream-image-v5.0-lite` | cn | image | /images/generations |
| `seedream-image-v5.0-pro` | cn | image | /images/generations |
| `step-5-preview` | cn | chat, coding, translate | /chat/completions |
| `tripo-3d-3.1` | cn | threed | /api/3d/submit + /api/3d/query |
| `tripo-3d-animation` | cn | — | 仅识别 · Listed only |
| `tripo-3d-format` | cn | — | 仅识别 · Listed only |
| `tripo-3d-p1` | cn | threed | /api/3d/submit + /api/3d/query |
| `tripo-3d-rigging` | cn | — | 仅识别 · Listed only |
| `tripo-3d-rigging-check` | cn | — | 仅识别 · Listed only |
| `vidu-image-q2` | cn | image | /images/generations |
| `vidu-video-q2` | cn | video | /wand/vidu/text-to-video |
| `vidu-video-q2-pro` | cn | video | /wand/vidu/image-to-video |
| `vidu-video-q2-turbo` | cn | video | /wand/vidu/image-to-video |
| `vidu-video-q3` | cn | video | /wand/vidu/reference-to-video |
| `vidu-video-q3-pro` | cn | video | /wand/vidu/text-to-video |
| `vidu-video-q3-turbo` | cn | video | /wand/vidu/text-to-video |
| `vidu-video-q4-preview` | cn | video | /wand/vidu/image-to-video |
| `wand-asr-v1` | cn | asr | /wand/asrproxy/sync_transcribe |
| `wand-dubbing-clone-v1` | cn | — | 仅识别 · Listed only |
| `wand-dubbing-clone-v2` | cn | — | 仅识别 · Listed only |
| `wand-dubbing-sts-v1` | cn | — | 仅识别 · Listed only |
| `wand-vega-image-1.5-pro` | cn | image | /images/generations |
| `wand-vega-image-flash` | cn | image | /images/generations |
| `wand-vega-image-lite` | cn | image | /images/generations |
| `wand-vega-image-pro` | cn | image | /images/generations |
| `wand-vega-video-1.0-lite` | cn | video | /wand/vega-videos/tasks |
| `youtu-vita` | cn | chat, coding, translate | /chat/completions |
| `yt-video-humanactor` | cn | — | 仅识别 · Listed only |
