# 第三方模型、字体和图形组件

以下材料分别适用上游许可。OwlAgent 对自有代码的使用限制不改变这些材料的授权。安装其他可选组件时，请同时查阅相应发行版随附的许可及版权说明。

## 本地中文向量模型

[BAAI/bge-small-zh-v1.5 的模型说明](https://huggingface.co/BAAI/bge-small-zh-v1.5/blob/7999e1d3359715c523056ef9478215996d62a620/README.md#license)列明 MIT 许可并指向 [FlagEmbedding 的许可原文](https://github.com/FlagOpen/FlagEmbedding/blob/c086741f5e117b7b8ce1745ea00b6c262f281a01/LICENSE)。本项目在[模型目录](apps/backend/models/Xenova/bge-small-zh-v1.5/LICENSE)保留许可和版权声明。

以下四个文件来自 [Xenova 的 ONNX 转换版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)。[转换说明](https://huggingface.co/Xenova/bge-small-zh-v1.5/blob/75c43b069aac4d136ba6bc1122f995fedcfd2781/README.md)注明了基础模型，转换目录没有单独列出另一份许可。文件按上游版本保留。

| 模型目录下的文件 | SHA-256 |
| --- | --- |
| config.json | d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f |
| tokenizer.json | 48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26 |
| tokenizer_config.json | e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a |
| onnx/model.onnx | 69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a |

## 字体

下列字体均适用 SIL Open Font License 1.1。字体文件保留内嵌的版权、许可和名称信息。其保留字体名及其他使用条件以随附许可为准。

| 字体 | 来源及版本说明 | 许可原文 |
| --- | --- | --- |
| SourceHanSansCN-VF.woff2 | [Adobe Source Han Sans CN VF 2.005](https://github.com/adobe-fonts/source-han-sans/blob/a4f7cf94edfb9d7ffbdfc4841de276358bd7e0f2/Variable/WOFF2/TTF/Subset/SourceHanSansCN-VF.ttf.woff2)，文件名按应用引用简写 | [Adobe 字体许可](apps/frontend/public/fonts/SourceHanSans-OFL.txt) |
| NotoSansSC-Light.ttf | [Noto Sans SC](https://github.com/google/fonts/tree/main/ofl/notosanssc)，文件内标记为 2.04 可变字体，版权声明为 Adobe 2014–2021 | [Noto 字体许可](本地多模态/engines/fonts/OFL.txt) |
| NotoSansSC-Regular.otf | [Noto CJK 简体中文分区字体](https://github.com/notofonts/noto-cjk/tree/main/Sans/SubsetOTF/SC)，文件内标记为 2.002，版权声明为 Adobe 2014–2020 | [Noto 字体许可](本地多模态/engines/fonts/OFL.txt) |

## 前端图形组件

- [Three.js](https://github.com/mrdoob/three) 使用 MIT 许可，见[随附许可](apps/frontend/public/Three-LICENSE.txt)。
- [meshoptimizer](https://github.com/zeux/meshoptimizer) 使用 MIT 许可，见[随附许可](apps/frontend/public/Meshoptimizer-LICENSE.txt)。

## 运行时和可选组件

随安装包分发的 [Node.js 24.24.0](https://github.com/nodejs/node/blob/v24.24.0/LICENSE) 及内置依赖可查阅[版权与许可](notices/node-v24.24.0-LICENSE.txt)。Python 及其他组件的版权和许可随上游发行包提供。在安装额外运行时、字体或模型前，请查阅对应上游许可。

安装包中的运行时、前端依赖和可选库详见[第三方组件、许可和源码](notices/Dependency-sources.md)。

三维动画适配器中的三张材质贴图来自 Poly Haven，按 [CC0](https://polyhaven.com/license) 提供。[文件来源和校验值](engine/owlagent_engine/plugins/showcase_animation/SURFACE_MAPS.txt)随素材保留。本项目不提供专有场景或录制内容的使用权。

See the [third-party component, license and source guide](notices/Dependency-sources.md) for details. The application license applies to the project's own code. Third-party runtimes, libraries, models, artwork and fonts retain their respective licenses. The runtime's copies of third-party notices and the license files linked above apply independently.
