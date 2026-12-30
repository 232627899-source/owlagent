# 第三方依赖及源码入口 · Dependency sources

OwlAgent 的应用许可仅涉及项目有权许可的部分。第三方组件沿用各自的许可、版权和声明。下列资料用于定位组件和取得对应的上游版本。不同系统、架构及可选功能的实际文件可能不同。请同时查看所用发行包中的声明。

Third-party components retain their own licenses and notices. This index identifies upstream sources and versions. Package metadata, bundled texts and the exact artifacts for your platform should be read together.

## 如何查找对应源码

- **JavaScript** 表格中的包名链接指向对应 npm 版本。打开 Repository 查看上游仓库。可用 `npm view 包名@版本 repository gitHead dist.tarball dist.integrity` 查询发布记录，再按 gitHead 或对应版本标签取得源码。npm 归档可能仅含编译产物。镜像下载后请与项目 package-lock.json 中对应包的 integrity 核对。
- **Python** 包名链接指向该版本的 PyPI 文件页，优先选 Source Distribution。只有二进制 wheel 时请沿项目主页找到对应标签。Unix 构建的文件名、下载地址和校验值见项目源码的 发行工具/unix-wheels.json。包内的 METADATA、LICENCE、LICENSE、COPYING 和 licenses 目录可能列出更多捆绑组件。
- **基础运行时** [Node.js 24.24.0 源码与校验清单](https://nodejs.org/dist/v24.24.0/) 对应 [Node.js 和内置组件声明](node-v24.24.0-LICENSE.txt)。Windows 样本为 [CPython 3.14.7](https://www.python.org/ftp/python/3.14.7/)，Unix 锁定 [CPython 3.14.11](https://www.python.org/ftp/python/3.14.11/) 和 [python-build-standalone 20261215](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215)。Unix 构建清单为 发行工具/unix-runtimes.json。可直接下载 [Node.js 源码压缩包](https://nodejs.org/dist/v24.24.0/node-v24.24.0.tar.xz)、[CPython 3.14.7 源码压缩包](https://www.python.org/ftp/python/3.14.7/Python-3.14.7.tar.xz)和 [CPython 3.14.11 源码压缩包](https://www.python.org/ftp/python/3.14.11/Python-3.14.11.tar.xz)。Windows Python 自带 runtime/python/LICENSE.txt，Linux 样本为 runtime/python/lib/python3.14/LICENSE.txt。
- **模型、字体和媒体资源** 见随包 THIRD_PARTY_ASSETS.md。Windows 的可选依赖安装器另有 setup/sources.json，按需下载的组件各有许可。

## sharp、libvips 和相关组件

- [sharp 0.35.6 源码](https://github.com/lovell/sharp/tree/7fc8ce09e7ec0f57555ab6dec4f47a0a85a4dea7) 对应 Apache-2.0。Windows 的 @img/sharp-win32-x64 还声明 LGPL-3.0-or-later。Unix 的 @img/sharp-libvips 系列为 1.3.5，声明 LGPL-3.0-or-later。
- [libvips 8.18.8 源码下载](https://github.com/libvips/libvips/releases/download/v8.18.8/vips-8.18.8.tar.xz) 和 [该版本发布页](https://github.com/libvips/libvips/releases/tag/v8.18.8)。[sharp-libvips 1.3.5 构建源](https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158) 为已核对的 npm 发布提交。可在 [构建目录](https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158/build) 查找对应平台脚本、附属库源码下载地址、版本和补丁，并查阅 [原始第三方声明](sharp-libvips-NOTICES.md)。
- libvips 相关组件的版本以 @img 包中的 versions.json 为准。下表同时保留它的组件键名。若要查看 Cairo、GLib、FriBidi、libexif、libheif、librsvg、Pango 等的构建参数和源码，使用上述构建脚本及其引用的补丁。上游声明列有不同的许可。Python [certifi 2026.11.20](https://pypi.org/project/certifi/2026.11.20/#files) 标明 MPL-2.0，源码归档名为 `certifi-2026.11.20.tar.gz`。
- 还可直接查阅 [Windows 构建脚本](https://github.com/lovell/sharp-libvips/blob/2f980c03e4bdb18da89c4761bfd9828d6b4dd158/build/win.sh) 和 [Linux、macOS 构建脚本](https://github.com/lovell/sharp-libvips/blob/2f980c03e4bdb18da89c4761bfd9828d6b4dd158/build/posix.sh)。该版本使用的上游源码入口包括 [Cairo 1.18.6](https://cairographics.org/releases/cairo-1.18.6.tar.xz)、[GLib 2.91.0](https://download.gnome.org/sources/glib/2.91/)、[FriBidi 1.0.18](https://github.com/fribidi/fribidi/releases/tag/v1.0.18)、[libexif 0.6.26](https://github.com/libexif/libexif/releases/tag/v0.6.26)、[libheif 1.23.7](https://github.com/strukturag/libheif/releases/tag/v1.23.7)、[librsvg 2.63.4](https://download.gnome.org/sources/librsvg/2.63/) 和 [Pango 1.58.2](https://download.gnome.org/sources/pango/1.58/)。
- 附带 [GPL 3.0](GPL-3.0.txt)、[LGPL 3.0](LGPL-3.0.txt)、[LGPL 2.1](LGPL-2.1.txt)、[MPL 1.1](MPL-1.1.txt)、[MPL 2.0](MPL-2.0.txt) 原文。原始来源为 [GNU GPL](https://www.gnu.org/licenses/gpl-3.0.txt)、[GNU LGPL](https://www.gnu.org/licenses/lgpl-3.0.txt)、[GNU LGPL 2.1](https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt)、[Mozilla 1.1](https://www.mozilla.org/media/MPL/1.1/index.0c5913925d40.txt) 和 [Mozilla 2.0](https://www.mozilla.org/media/MPL/2.0/index.815ca599c9df.txt)。

## 清单范围

表内 W 代表 Windows x64 的直接安装目录，WV 代表 Windows 的 setuptools/_vendor 内嵌目录，LX 与 LA 代表 Linux x64、ARM64，MX 与 MA 代表 macOS x64、ARM64。Windows 和 Linux 按试装包内的元数据核对。macOS 按锁定清单和已校验的原始组件核对，仅将已确认的 @img 平台包与 Python wheel 列入对应列。标记说明本次核对范围，未标记的平台仍可能使用相同依赖。开发与测试工具、按需另装的软件以及各二进制文件内部的全部传递依赖不属于这份清单的完整覆盖范围。

## 前端组件

根据 Vite 构建记录及直接引入的 Vue 和 meshoptimizer 列出。[前端许可与版权声明](Frontend-licenses.txt) 同时保留相同原文所对应的包名。css-render 系列采用[上游 0.15.14 许可文件](https://github.com/07akioni/css-render/blob/v0.15.14/LICENSE)。dingbat-to-unicode 的发布元数据声明 BSD-2-Clause，该归档没有独立的许可文件，可查阅[对应的 js-1.0.1 标签](https://github.com/mwilliamson/dingbat-to-unicode/tree/js-1.0.1/js)和[该版本的 package.json](https://github.com/mwilliamson/dingbat-to-unicode/blob/js-1.0.1/js/package.json)。

| npm 包 | 版本 | 上游声明 | 随附信息 |
| --- | --- | --- | --- |
| [@css-render/plugin-bem](https://www.npmjs.com/package/@css-render/plugin-bem/v/0.15.14) | 0.15.14 | MIT | License text |
| [@css-render/vue3-ssr](https://www.npmjs.com/package/@css-render/vue3-ssr/v/0.15.14) | 0.15.14 | MIT | License text |
| [@emotion/hash](https://www.npmjs.com/package/@emotion/hash/v/0.8.0) | 0.8.0 | MIT | License text |
| [@intlify/core-base](https://www.npmjs.com/package/@intlify/core-base/v/11.5.3) | 11.5.3 | MIT | License text |
| [@intlify/message-compiler](https://www.npmjs.com/package/@intlify/message-compiler/v/11.5.3) | 11.5.3 | MIT | License text |
| [@intlify/shared](https://www.npmjs.com/package/@intlify/shared/v/11.5.3) | 11.5.3 | MIT | License text |
| [@vue/reactivity](https://www.npmjs.com/package/@vue/reactivity/v/3.5.48) | 3.5.48 | MIT | License text |
| [@vue/runtime-core](https://www.npmjs.com/package/@vue/runtime-core/v/3.5.48) | 3.5.48 | MIT | License text |
| [@vue/runtime-dom](https://www.npmjs.com/package/@vue/runtime-dom/v/3.5.48) | 3.5.48 | MIT | License text |
| [@vue/shared](https://www.npmjs.com/package/@vue/shared/v/3.5.48) | 3.5.48 | MIT | License text |
| [@xmldom/xmldom](https://www.npmjs.com/package/@xmldom/xmldom/v/0.8.15) | 0.8.15 | MIT | License text |
| [base64-js](https://www.npmjs.com/package/base64-js/v/1.5.1) | 1.5.1 | MIT | License text |
| [css-render](https://www.npmjs.com/package/css-render/v/0.15.14) | 0.15.14 | MIT | License text |
| [dingbat-to-unicode](https://www.npmjs.com/package/dingbat-to-unicode/v/1.0.1) | 1.0.1 | BSD-2-Clause | Identifier only |
| [entities](https://www.npmjs.com/package/entities/v/8.1.0) | 8.1.0 | BSD-2-Clause | License text |
| [jsqr](https://www.npmjs.com/package/jsqr/v/1.4.0) | 1.4.0 | Apache-2.0 | License text |
| [jszip](https://www.npmjs.com/package/jszip/v/3.10.2) | 3.10.2 | (MIT OR GPL-3.0-or-later) | License text |
| [linkify-it](https://www.npmjs.com/package/linkify-it/v/6.1.2) | 6.1.2 | MIT | License text |
| [lodash-es](https://www.npmjs.com/package/lodash-es/v/4.18.1) | 4.18.1 | MIT | License text |
| [lop](https://www.npmjs.com/package/lop/v/0.4.2) | 0.4.2 | BSD-2-Clause | License text |
| [mammoth](https://www.npmjs.com/package/mammoth/v/1.13.1) | 1.13.1 | BSD-2-Clause | License text |
| [markdown-it](https://www.npmjs.com/package/markdown-it/v/15.2.1) | 15.2.1 | MIT | License text |
| [mdurl](https://www.npmjs.com/package/mdurl/v/2.1.0) | 2.1.0 | MIT | License text |
| [meshoptimizer](https://www.npmjs.com/package/meshoptimizer/v/1.1.1) | 1.1.1 | MIT | License text |
| [naive-ui](https://www.npmjs.com/package/naive-ui/v/2.45.3) | 2.45.3 | MIT | License text |
| [option](https://www.npmjs.com/package/option/v/0.2.4) | 0.2.4 | BSD-2-Clause | License text |
| [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438) | 6.5.438 | Apache-2.0 | License text |
| [pinia](https://www.npmjs.com/package/pinia/v/4.1.1) | 4.1.1 | MIT | License text |
| [punycode.js](https://www.npmjs.com/package/punycode.js/v/2.3.1) | 2.3.1 | MIT | License text |
| [seemly](https://www.npmjs.com/package/seemly/v/0.3.10) | 0.3.10 | MIT | License text |
| [three](https://www.npmjs.com/package/three/v/0.188.0) | 0.188.0 | MIT | License text |
| [uc.micro](https://www.npmjs.com/package/uc.micro/v/3.0.0) | 3.0.0 | MIT | License text |
| [underscore](https://www.npmjs.com/package/underscore/v/1.13.8) | 1.13.8 | MIT | License text |
| [vue](https://www.npmjs.com/package/vue/v/3.5.48) | 3.5.48 | MIT | License text |
| [vue-i18n](https://www.npmjs.com/package/vue-i18n/v/11.5.3) | 11.5.3 | MIT | License text |
| [vue-router](https://www.npmjs.com/package/vue-router/v/5.7.6) | 5.7.6 | MIT | License text |
| [xlsx](https://www.npmjs.com/package/xlsx/v/0.20.3) | 0.20.3 | Apache-2.0 | License text |
| [xmlbuilder](https://www.npmjs.com/package/xmlbuilder/v/10.1.1) | 10.1.1 | MIT | License text |

## JavaScript 运行时依赖

完整包中可查看 app/node_modules 和 app/apps/backend/node_modules 下的组件目录。agent-base 和 https-proxy-agent 的声明包含在各自的 README.md。ONNX Runtime 另附 [1.30.0 上游许可](ONNX-Runtime-LICENSE.txt)，原文来自[对应版本仓库](https://github.com/microsoft/onnxruntime/blob/v1.30.0/LICENSE)。[guid-typescript 1.0.9 发布元数据](https://registry.npmjs.org/guid-typescript/1.0.9)标明 ISC。[对应 npm 归档](https://registry.npmjs.org/guid-typescript/-/guid-typescript-1.0.9.tgz)中没有独立的许可文件，未核实到[上游仓库](https://github.com/NicolasDeveloper/guid-typescript)中与该发布版相符的源代码标签。

| npm 包 | 版本 | 上游声明 | 核对范围 |
| --- | --- | --- | --- |
| [@emnapi/runtime](https://www.npmjs.com/package/@emnapi/runtime/v/1.11.3) | 1.11.3 | MIT | W LX LA |
| [@huggingface/jinja](https://www.npmjs.com/package/@huggingface/jinja/v/0.5.10) | 0.5.10 | MIT | W LX LA |
| [@huggingface/tokenizers](https://www.npmjs.com/package/@huggingface/tokenizers/v/0.2.0) | 0.2.0 | Apache-2.0 | W LX LA |
| [@huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers/v/4.3.2) | 4.3.2 | Apache-2.0 | W LX LA |
| [@img/colour](https://www.npmjs.com/package/@img/colour/v/1.1.0) | 1.1.0 | MIT | W LX LA |
| [@img/sharp-darwin-arm64](https://www.npmjs.com/package/@img/sharp-darwin-arm64/v/0.35.6) | 0.35.6 | Apache-2.0 | MA |
| [@img/sharp-darwin-x64](https://www.npmjs.com/package/@img/sharp-darwin-x64/v/0.35.6) | 0.35.6 | Apache-2.0 | MX |
| [@img/sharp-libvips-darwin-arm64](https://www.npmjs.com/package/@img/sharp-libvips-darwin-arm64/v/1.3.5) | 1.3.5 | LGPL-3.0-or-later | MA |
| [@img/sharp-libvips-darwin-x64](https://www.npmjs.com/package/@img/sharp-libvips-darwin-x64/v/1.3.5) | 1.3.5 | LGPL-3.0-or-later | MX |
| [@img/sharp-libvips-linux-arm64](https://www.npmjs.com/package/@img/sharp-libvips-linux-arm64/v/1.3.5) | 1.3.5 | LGPL-3.0-or-later | LA |
| [@img/sharp-libvips-linux-x64](https://www.npmjs.com/package/@img/sharp-libvips-linux-x64/v/1.3.5) | 1.3.5 | LGPL-3.0-or-later | LX |
| [@img/sharp-linux-arm64](https://www.npmjs.com/package/@img/sharp-linux-arm64/v/0.35.6) | 0.35.6 | Apache-2.0 | LA |
| [@img/sharp-linux-x64](https://www.npmjs.com/package/@img/sharp-linux-x64/v/0.35.6) | 0.35.6 | Apache-2.0 | LX |
| [@img/sharp-win32-x64](https://www.npmjs.com/package/@img/sharp-win32-x64/v/0.35.6) | 0.35.6 | Apache-2.0 AND LGPL-3.0-or-later | W |
| [@larksuiteoapi/node-sdk](https://www.npmjs.com/package/@larksuiteoapi/node-sdk/v/1.78.0) | 1.78.0 | MIT | W LX LA |
| [@protobufjs/aspromise](https://www.npmjs.com/package/@protobufjs/aspromise/v/1.1.2) | 1.1.2 | BSD-3-Clause | W LX LA |
| [@protobufjs/base64](https://www.npmjs.com/package/@protobufjs/base64/v/1.1.2) | 1.1.2 | BSD-3-Clause | W LX LA |
| [@protobufjs/codegen](https://www.npmjs.com/package/@protobufjs/codegen/v/2.0.5) | 2.0.5 | BSD-3-Clause | W LX LA |
| [@protobufjs/eventemitter](https://www.npmjs.com/package/@protobufjs/eventemitter/v/1.1.1) | 1.1.1 | BSD-3-Clause | W LX LA |
| [@protobufjs/fetch](https://www.npmjs.com/package/@protobufjs/fetch/v/1.1.1) | 1.1.1 | BSD-3-Clause | W LX LA |
| [@protobufjs/float](https://www.npmjs.com/package/@protobufjs/float/v/1.0.2) | 1.0.2 | BSD-3-Clause | W LX LA |
| [@protobufjs/path](https://www.npmjs.com/package/@protobufjs/path/v/1.1.2) | 1.1.2 | BSD-3-Clause | W LX LA |
| [@protobufjs/pool](https://www.npmjs.com/package/@protobufjs/pool/v/1.1.0) | 1.1.0 | BSD-3-Clause | W LX LA |
| [@protobufjs/utf8](https://www.npmjs.com/package/@protobufjs/utf8/v/1.1.1) | 1.1.1 | BSD-3-Clause | W LX LA |
| [@types/node](https://www.npmjs.com/package/@types/node/v/24.19.5) | 24.19.5 | MIT | W LX LA |
| [accepts](https://www.npmjs.com/package/accepts/v/2.0.0) | 2.0.0 | MIT | W LX LA |
| [adm-zip](https://www.npmjs.com/package/adm-zip/v/0.6.1) | 0.6.1 | MIT | W LX LA |
| [agent-base](https://www.npmjs.com/package/agent-base/v/6.0.2) | 6.0.2 | MIT | W LX LA |
| [asynckit](https://www.npmjs.com/package/asynckit/v/0.4.0) | 0.4.0 | MIT | W LX LA |
| [axios](https://www.npmjs.com/package/axios/v/1.23.0) | 1.23.0 | MIT | W LX LA |
| [body-parser](https://www.npmjs.com/package/body-parser/v/2.4.0) | 2.4.0 | MIT | W LX LA |
| [bytes](https://www.npmjs.com/package/bytes/v/3.1.2) | 3.1.2 | MIT | W LX LA |
| [call-bind-apply-helpers](https://www.npmjs.com/package/call-bind-apply-helpers/v/1.0.2) | 1.0.2 | MIT | W LX LA |
| [call-bound](https://www.npmjs.com/package/call-bound/v/1.0.4) | 1.0.4 | MIT | W LX LA |
| [combined-stream](https://www.npmjs.com/package/combined-stream/v/1.0.8) | 1.0.8 | MIT | W LX LA |
| [content-disposition](https://www.npmjs.com/package/content-disposition/v/2.0.1) | 2.0.1 | MIT | W LX LA |
| [content-type](https://www.npmjs.com/package/content-type/v/2.1.0) | 2.1.0 | MIT | W LX LA |
| [cookie](https://www.npmjs.com/package/cookie/v/0.7.2) | 0.7.2 | MIT | W LX LA |
| [cookie-signature](https://www.npmjs.com/package/cookie-signature/v/1.2.2) | 1.2.2 | MIT | W LX LA |
| [debug](https://www.npmjs.com/package/debug/v/4.4.3) | 4.4.3 | MIT | W LX LA |
| [define-data-property](https://www.npmjs.com/package/define-data-property/v/1.1.4) | 1.1.4 | MIT | W LX LA |
| [define-properties](https://www.npmjs.com/package/define-properties/v/1.2.1) | 1.2.1 | MIT | W LX LA |
| [delayed-stream](https://www.npmjs.com/package/delayed-stream/v/1.0.0) | 1.0.0 | MIT | W LX LA |
| [depd](https://www.npmjs.com/package/depd/v/2.0.0) | 2.0.0 | MIT | W LX LA |
| [detect-libc](https://www.npmjs.com/package/detect-libc/v/2.1.2) | 2.1.2 | Apache-2.0 | W LX LA |
| [dunder-proto](https://www.npmjs.com/package/dunder-proto/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [ee-first](https://www.npmjs.com/package/ee-first/v/1.1.1) | 1.1.1 | MIT | W LX LA |
| [encodeurl](https://www.npmjs.com/package/encodeurl/v/2.0.0) | 2.0.0 | MIT | W LX LA |
| [es-define-property](https://www.npmjs.com/package/es-define-property/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [es-errors](https://www.npmjs.com/package/es-errors/v/1.3.0) | 1.3.0 | MIT | W LX LA |
| [es-object-atoms](https://www.npmjs.com/package/es-object-atoms/v/1.1.2) | 1.1.2 | MIT | W LX LA |
| [es-set-tostringtag](https://www.npmjs.com/package/es-set-tostringtag/v/2.1.0) | 2.1.0 | MIT | W LX LA |
| [escape-html](https://www.npmjs.com/package/escape-html/v/1.0.3) | 1.0.3 | MIT | W LX LA |
| [escape-string-regexp](https://www.npmjs.com/package/escape-string-regexp/v/4.0.0) | 4.0.0 | MIT | W LX LA |
| [etag](https://www.npmjs.com/package/etag/v/1.8.1) | 1.8.1 | MIT | W LX LA |
| [express](https://www.npmjs.com/package/express/v/5.3.0) | 5.3.0 | MIT | W LX LA |
| [finalhandler](https://www.npmjs.com/package/finalhandler/v/2.1.1) | 2.1.1 | MIT | W LX LA |
| [flatbuffers](https://www.npmjs.com/package/flatbuffers/v/25.9.23) | 25.9.23 | Apache-2.0 | W LX LA |
| [follow-redirects](https://www.npmjs.com/package/follow-redirects/v/1.16.3) | 1.16.3 | MIT | W LX LA |
| [form-data](https://www.npmjs.com/package/form-data/v/4.0.6) | 4.0.6 | MIT | W LX LA |
| [forwarded](https://www.npmjs.com/package/forwarded/v/0.2.0) | 0.2.0 | MIT | W LX LA |
| [fresh](https://www.npmjs.com/package/fresh/v/2.0.0) | 2.0.0 | MIT | W LX LA |
| [function-bind](https://www.npmjs.com/package/function-bind/v/1.1.2) | 1.1.2 | MIT | W LX LA |
| [get-intrinsic](https://www.npmjs.com/package/get-intrinsic/v/1.3.0) | 1.3.0 | MIT | W LX LA |
| [get-proto](https://www.npmjs.com/package/get-proto/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [global-agent](https://www.npmjs.com/package/global-agent/v/4.1.3) | 4.1.3 | BSD-3-Clause | W LX LA |
| [globalthis](https://www.npmjs.com/package/globalthis/v/1.0.4) | 1.0.4 | MIT | W LX LA |
| [gopd](https://www.npmjs.com/package/gopd/v/1.2.0) | 1.2.0 | MIT | W LX LA |
| [guid-typescript](https://www.npmjs.com/package/guid-typescript/v/1.0.9) | 1.0.9 | ISC | W LX LA |
| [has-property-descriptors](https://www.npmjs.com/package/has-property-descriptors/v/1.0.2) | 1.0.2 | MIT | W LX LA |
| [has-symbols](https://www.npmjs.com/package/has-symbols/v/1.1.0) | 1.1.0 | MIT | W LX LA |
| [has-tostringtag](https://www.npmjs.com/package/has-tostringtag/v/1.0.2) | 1.0.2 | MIT | W LX LA |
| [hasown](https://www.npmjs.com/package/hasown/v/2.0.4) | 2.0.4 | MIT | W LX LA |
| [http-errors](https://www.npmjs.com/package/http-errors/v/2.0.1) | 2.0.1 | MIT | W LX LA |
| [https-proxy-agent](https://www.npmjs.com/package/https-proxy-agent/v/5.0.1) | 5.0.1 | MIT | W LX LA |
| [iconv-lite](https://www.npmjs.com/package/iconv-lite/v/0.7.3) | 0.7.3 | MIT | W LX LA |
| [inherits](https://www.npmjs.com/package/inherits/v/2.0.4) | 2.0.4 | ISC | W LX LA |
| [ipaddr.js](https://www.npmjs.com/package/ipaddr.js/v/1.9.1) | 1.9.1 | MIT | W LX LA |
| [is-promise](https://www.npmjs.com/package/is-promise/v/4.0.0) | 4.0.0 | MIT | W LX LA |
| [lodash.identity](https://www.npmjs.com/package/lodash.identity/v/3.0.0) | 3.0.0 | MIT | W LX LA |
| [lodash.merge](https://www.npmjs.com/package/lodash.merge/v/4.6.2) | 4.6.2 | MIT | W LX LA |
| [lodash.pickby](https://www.npmjs.com/package/lodash.pickby/v/4.6.0) | 4.6.0 | MIT | W LX LA |
| [long](https://www.npmjs.com/package/long/v/5.3.2) | 5.3.2 | Apache-2.0 | W LX LA |
| [matcher](https://www.npmjs.com/package/matcher/v/4.0.0) | 4.0.0 | MIT | W LX LA |
| [math-intrinsics](https://www.npmjs.com/package/math-intrinsics/v/1.1.0) | 1.1.0 | MIT | W LX LA |
| [media-typer](https://www.npmjs.com/package/media-typer/v/1.1.1) | 1.1.1 | MIT | W LX LA |
| [merge-descriptors](https://www.npmjs.com/package/merge-descriptors/v/2.0.0) | 2.0.0 | MIT | W LX LA |
| [mime-db](https://www.npmjs.com/package/mime-db/v/1.52.0) | 1.52.0 | MIT | W LX LA |
| [mime-db](https://www.npmjs.com/package/mime-db/v/1.54.0) | 1.54.0 | MIT | W LX LA |
| [mime-types](https://www.npmjs.com/package/mime-types/v/2.1.35) | 2.1.35 | MIT | W LX LA |
| [mime-types](https://www.npmjs.com/package/mime-types/v/3.0.2) | 3.0.2 | MIT | W LX LA |
| [ms](https://www.npmjs.com/package/ms/v/2.1.3) | 2.1.3 | MIT | W LX LA |
| [negotiator](https://www.npmjs.com/package/negotiator/v/1.1.0) | 1.1.0 | MIT | W LX LA |
| [object-inspect](https://www.npmjs.com/package/object-inspect/v/1.13.4) | 1.13.4 | MIT | W LX LA |
| [object-keys](https://www.npmjs.com/package/object-keys/v/1.1.1) | 1.1.1 | MIT | W LX LA |
| [on-finished](https://www.npmjs.com/package/on-finished/v/2.4.1) | 2.4.1 | MIT | W LX LA |
| [once](https://www.npmjs.com/package/once/v/1.4.0) | 1.4.0 | ISC | W LX LA |
| [onnxruntime-common](https://www.npmjs.com/package/onnxruntime-common/v/1.30.0) | 1.30.0 | MIT | W LX LA |
| [onnxruntime-node](https://www.npmjs.com/package/onnxruntime-node/v/1.30.0) | 1.30.0 | MIT | W LX LA |
| [parseurl](https://www.npmjs.com/package/parseurl/v/1.3.3) | 1.3.3 | MIT | W LX LA |
| [path-to-regexp](https://www.npmjs.com/package/path-to-regexp/v/8.4.2) | 8.4.2 | MIT | W LX LA |
| [platform](https://www.npmjs.com/package/platform/v/1.3.6) | 1.3.6 | MIT | W LX LA |
| [playwright](https://www.npmjs.com/package/playwright/v/1.66.1) | 1.66.1 | Apache-2.0 | W LX LA |
| [playwright-core](https://www.npmjs.com/package/playwright-core/v/1.66.1) | 1.66.1 | Apache-2.0 | W LX LA |
| [protobufjs](https://www.npmjs.com/package/protobufjs/v/7.6.6) | 7.6.6 | BSD-3-Clause | W LX LA |
| [proxy-addr](https://www.npmjs.com/package/proxy-addr/v/2.0.8) | 2.0.8 | MIT | W LX LA |
| [qs](https://www.npmjs.com/package/qs/v/6.16.1) | 6.16.1 | BSD-3-Clause | W LX LA |
| [range-parser](https://www.npmjs.com/package/range-parser/v/1.3.0) | 1.3.0 | MIT | W LX LA |
| [raw-body](https://www.npmjs.com/package/raw-body/v/3.0.2) | 3.0.2 | MIT | W LX LA |
| [router](https://www.npmjs.com/package/router/v/2.2.0) | 2.2.0 | MIT | W LX LA |
| [safer-buffer](https://www.npmjs.com/package/safer-buffer/v/2.1.2) | 2.1.2 | MIT | W LX LA |
| [semver](https://www.npmjs.com/package/semver/v/7.8.6) | 7.8.6 | ISC | W LX LA |
| [send](https://www.npmjs.com/package/send/v/1.2.1) | 1.2.1 | MIT | W LX LA |
| [serialize-error](https://www.npmjs.com/package/serialize-error/v/8.1.0) | 8.1.0 | MIT | W LX LA |
| [serve-static](https://www.npmjs.com/package/serve-static/v/2.2.1) | 2.2.1 | MIT | W LX LA |
| [setprototypeof](https://www.npmjs.com/package/setprototypeof/v/1.2.0) | 1.2.0 | ISC | W LX LA |
| [sharp](https://www.npmjs.com/package/sharp/v/0.35.6) | 0.35.6 | Apache-2.0 | W LX LA |
| [side-channel](https://www.npmjs.com/package/side-channel/v/1.1.1) | 1.1.1 | MIT | W LX LA |
| [side-channel-list](https://www.npmjs.com/package/side-channel-list/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [side-channel-map](https://www.npmjs.com/package/side-channel-map/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [side-channel-weakmap](https://www.npmjs.com/package/side-channel-weakmap/v/1.0.2) | 1.0.2 | MIT | W LX LA |
| [statuses](https://www.npmjs.com/package/statuses/v/2.0.2) | 2.0.2 | MIT | W LX LA |
| [toidentifier](https://www.npmjs.com/package/toidentifier/v/1.0.1) | 1.0.1 | MIT | W LX LA |
| [tslib](https://www.npmjs.com/package/tslib/v/2.9.1) | 2.9.1 | 0BSD | W LX LA |
| [type-fest](https://www.npmjs.com/package/type-fest/v/0.20.2) | 0.20.2 | (MIT OR CC0-1.0) | W LX LA |
| [type-is](https://www.npmjs.com/package/type-is/v/2.1.0) | 2.1.0 | MIT | W LX LA |
| [undici](https://www.npmjs.com/package/undici/v/8.14.1) | 8.14.1 | MIT | W LX LA |
| [undici-types](https://www.npmjs.com/package/undici-types/v/7.24.6) | 7.24.6 | MIT | W LX LA |
| [unpipe](https://www.npmjs.com/package/unpipe/v/1.0.0) | 1.0.0 | MIT | W LX LA |
| [vary](https://www.npmjs.com/package/vary/v/1.1.2) | 1.1.2 | MIT | W LX LA |
| [wrappy](https://www.npmjs.com/package/wrappy/v/1.0.2) | 1.0.2 | ISC | W LX LA |
| [ws](https://www.npmjs.com/package/ws/v/8.23.4) | 8.23.4 | MIT | W LX LA |

## Python 软件包

Windows 的 setuptools 还内嵌 [autocommand 2.2.2 源码包](https://pypi.org/project/autocommand/2.2.2/#files)，其元数据声明 LGPLv3。该组件及同目录的其他库在表中单列为 WV。若主目录另有相同名称的包，请按各自版本查看对应许可和源码。

| PyPI 项目 | 版本 | 元数据标识或说明 | 核对范围 |
| --- | --- | --- | --- |
| [anyio](https://pypi.org/project/anyio/4.15.1/#files) | 4.15.1 | MIT | W |
| [anyio](https://pypi.org/project/anyio/4.16.0/#files) | 4.16.0 | MIT | LX LA MX MA |
| [autocommand](https://pypi.org/project/autocommand/2.2.2/#files) | 2.2.2 | LGPLv3 | WV |
| [backports.tarfile](https://pypi.org/project/backports.tarfile/1.2.0/#files) | 1.2.0 | MIT License | WV |
| [certifi](https://pypi.org/project/certifi/2026.11.20/#files) | 2026.11.20 | MPL-2.0 | W LX LA MX MA |
| [cffi](https://pypi.org/project/cffi/2.1.1/#files) | 2.1.1 | MIT-0 | W LX LA MX MA |
| [charset-normalizer](https://pypi.org/project/charset-normalizer/3.5.1/#files) | 3.5.1 | MIT | W |
| [charset-normalizer](https://pypi.org/project/charset-normalizer/3.5.3/#files) | 3.5.3 | MIT | LX LA MX MA |
| [colorama](https://pypi.org/project/colorama/0.4.6/#files) | 0.4.6 | BSD License | W |
| [cryptography](https://pypi.org/project/cryptography/48.0.1/#files) | 48.0.1 | Apache-2.0 OR BSD-3-Clause | MX |
| [cryptography](https://pypi.org/project/cryptography/50.0.1/#files) | 50.0.1 | Apache-2.0 OR BSD-3-Clause | W |
| [cryptography](https://pypi.org/project/cryptography/51.0.1/#files) | 51.0.1 | Apache-2.0 OR BSD-3-Clause | LX LA MA |
| [et_xmlfile](https://pypi.org/project/et_xmlfile/2.0.0/#files) | 2.0.0 | MIT | W LX LA MX MA |
| [h11](https://pypi.org/project/h11/0.16.0/#files) | 0.16.0 | MIT | W LX LA MX MA |
| [httpcore](https://pypi.org/project/httpcore/1.0.9/#files) | 1.0.9 | BSD-3-Clause | W LX LA MX MA |
| [httpx](https://pypi.org/project/httpx/0.29.0/#files) | 0.29.0 | BSD-3-Clause | W LX LA MX MA |
| [idna](https://pypi.org/project/idna/3.20/#files) | 3.20 | BSD-3-Clause | W |
| [idna](https://pypi.org/project/idna/3.22/#files) | 3.22 | BSD-3-Clause | LX LA MX MA |
| [importlib_metadata](https://pypi.org/project/importlib_metadata/8.7.1/#files) | 8.7.1 | Apache-2.0 | WV |
| [jaraco.context](https://pypi.org/project/jaraco.context/6.1.0/#files) | 6.1.0 | MIT | WV |
| [jaraco.functools](https://pypi.org/project/jaraco.functools/4.4.0/#files) | 4.4.0 | MIT | WV |
| [jaraco.text](https://pypi.org/project/jaraco.text/4.0.0/#files) | 4.0.0 | MIT License | WV |
| [lxml](https://pypi.org/project/lxml/6.2.1/#files) | 6.2.1 | BSD-3-Clause | W LX LA MX MA |
| [more-itertools](https://pypi.org/project/more-itertools/10.8.0/#files) | 10.8.0 | MIT | WV |
| [numpy](https://pypi.org/project/numpy/2.5.5/#files) | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | W LX LA MX MA |
| [openpyxl](https://pypi.org/project/openpyxl/3.1.5/#files) | 3.1.5 | MIT | W LX LA MX MA |
| [packaging](https://pypi.org/project/packaging/26.0/#files) | 26.0 | Apache-2.0 OR BSD-2-Clause | WV |
| [packaging](https://pypi.org/project/packaging/26.3/#files) | 26.3 | Apache-2.0 OR BSD-2-Clause | W |
| [pdfminer.six](https://pypi.org/project/pdfminer.six/20260107/#files) | 20260107 | MIT | W LX LA MX MA |
| [pillow](https://pypi.org/project/pillow/13.0.0/#files) | 13.0.0 | MIT-CMU | W LX LA MX MA |
| [pillow_heif](https://pypi.org/project/pillow_heif/1.9.0/#files) | 1.9.0 | BSD-3-Clause | W LX LA MX MA |
| [pip](https://pypi.org/project/pip/26.2.1/#files) | 26.2.1 | MIT | W |
| [pip](https://pypi.org/project/pip/26.3.1/#files) | 26.3.1 | MIT | LX LA |
| [platformdirs](https://pypi.org/project/platformdirs/4.4.0/#files) | 4.4.0 | MIT | WV |
| [pycparser](https://pypi.org/project/pycparser/3.0/#files) | 3.0 | BSD-3-Clause | W |
| [pycparser](https://pypi.org/project/pycparser/3.12/#files) | 3.12 | BSD-3-Clause | LX LA MX MA |
| [pycryptodomex](https://pypi.org/project/pycryptodomex/3.24.2/#files) | 3.24.2 | BSD, Public Domain | W LX LA MX MA |
| [pypdf](https://pypi.org/project/pypdf/7.4.2/#files) | 7.4.2 | BSD-3-Clause | W LX LA MX MA |
| [pypdfium2](https://pypi.org/project/pypdfium2/5.16.0/#files) | 5.16.0 | BSD-3-Clause, Apache-2.0, dependency licenses | W LX LA MX MA |
| [python-docx](https://pypi.org/project/python-docx/1.2.0/#files) | 1.2.0 | MIT | W LX LA MX MA |
| [python-pptx](https://pypi.org/project/python-pptx/1.0.2/#files) | 1.0.2 | MIT | W LX LA MX MA |
| [qrcode](https://pypi.org/project/qrcode/8.3.1/#files) | 8.3.1 | BSD-3-Clause | W LX LA MX MA |
| [reportlab](https://pypi.org/project/reportlab/5.2.0/#files) | 5.2.0 | BSD license (see license.txt for details) | W LX LA MX MA |
| [setuptools](https://pypi.org/project/setuptools/84.0.0/#files) | 84.0.0 | MIT | W |
| [tomli](https://pypi.org/project/tomli/2.4.0/#files) | 2.4.0 | MIT | WV |
| [typing_extensions](https://pypi.org/project/typing_extensions/4.16.0/#files) | 4.16.0 | PSF-2.0 | W LX LA MX MA |
| [wheel](https://pypi.org/project/wheel/0.46.3/#files) | 0.46.3 | MIT | WV |
| [wheel](https://pypi.org/project/wheel/0.48.0/#files) | 0.48.0 | MIT | W |
| [xlsxwriter](https://pypi.org/project/xlsxwriter/3.2.9/#files) | 3.2.9 | BSD-2-Clause | W |
| [xlsxwriter](https://pypi.org/project/xlsxwriter/3.3.7/#files) | 3.3.7 | BSD-2-Clause | LX LA MX MA |
| [zipp](https://pypi.org/project/zipp/3.23.0/#files) | 3.23.0 | MIT | WV |

## libvips 组件版本

| 组件键名 | 版本或提交 | 核对范围 |
| --- | --- | --- |
| aom | 3.15.3 | W LX LA MX MA |
| archive | 3.8.11 | W LX LA MX MA |
| cairo | 1.18.6 | W LX LA MX MA |
| cgif | 0.5.4 | W LX LA MX MA |
| exif | 0.6.26 | W LX LA MX MA |
| expat | 2.11.0 | W LX LA MX MA |
| ffi | 3.8.2 | W LX LA MX MA |
| fontconfig | 2.18.4 | W LX LA MX MA |
| freetype | 2.15.0 | W LX LA MX MA |
| fribidi | 1.0.18 | W LX LA MX MA |
| glib | 2.91.0 | W LX LA MX MA |
| harfbuzz | 15.2.0 | W LX LA MX MA |
| heif | 1.23.7 | W LX LA MX MA |
| highway | 1.4.0 | W LX LA MX MA |
| imagequant | 2.4.1 | W LX LA MX MA |
| lcms | 2.20 | W LX LA MX MA |
| mozjpeg | 0826579 | W LX LA MX MA |
| pango | 1.58.2 | W LX LA MX MA |
| pixman | 0.46.4 | W LX LA MX MA |
| png | 1.6.59 | W LX LA MX MA |
| proxy-libintl | 0.5 | W LX LA MX MA |
| rsvg | 2.63.4 | W LX LA MX MA |
| tiff | 4.7.2 | W LX LA MX MA |
| uhdr | 2.0.2 | W LX LA MX MA |
| vips | 8.18.8 | W LX LA MX MA |
| webp | 1.6.0 | W LX LA MX MA |
| xml2 | 2.15.4 | W LX LA MX MA |
| zlib-ng | 2.3.3 | W LX LA MX MA |

