# 参与 Piik 翻译

[English](./translating.md) · 简体中文 · [贡献指南](../../CONTRIBUTING.md)

App/Server 界面语言及其选择方式见[界面语言](../standards/naming.md#interface-languages)。
新增和调整的文案写入简体中文与英文，文案测试要求这两个词库完整。繁體中文、日文和韩文可以缺少消息，
缺少时显示英文。各词库都不保留过时键名。可通过 GitHub Issue 与 Pull Request（PR）建议措辞、修正译文或新增语言。

只想改一句话，可以直接[提交建议](https://github.com/TNTcraftHIM/Piik/issues/new/choose)：
写明语言、页面或控件、原文、建议译文及理由。附上截图或进入该页面的步骤，便于理解上下文；
截图中请移除私人邀请链接、密码和个人内容。提交措辞建议无需搭建开发环境。

## 从一处修改开始

1. 先试用对应界面，看看附近有哪些操作。必要时对照中英文理解含义；
   角色名称、术语见[命名规范](../standards/naming.md#voice-and-terminology)，文风见[文案规范](../standards/copy.md)。
2. Fork 仓库，按[贡献流程](../../CONTRIBUTING.md#lean-workflow)修改。
   少量文字也可以通过 GitHub 文件编辑器提出修改。
3. 在下表对应的文件里查找原文。语言文件中只修改冒号后的译文，保留键名和占位符。
   找到键名后，可以搜索它在哪些界面使用，例如：

   ```sh
   rg -n -F 'channel.user.avatar' src/client
   ```

4. 预览对应界面并运行[相关检查](#预览与检查)。仅修正某种语言的错字时，修改该语言即可；
   如果调整的是功能含义，同步简体中文和英文；可选语言中会误导用户的旧译文应移除以使用回退。
5. 向[贡献流程](../../CONTRIBUTING.md#lean-workflow)指定的分支提交 PR，说明措辞问题、修改的语言和页面，以及预览结果（[PR 范围](../../CONTRIBUTING.md#pull-request-scope)）。

## 文案在哪里

| 内容 | 修改位置 |
| --- | --- |
| App 启动页、网页端与 App 共用界面、3.0 频道与房间，含 tooltip 和无障碍标签 | [启动基础文案](../../src/client/locales/startup.ts)（内嵌 15 条启动、加载与链接不可用基础文案以支持离线和分块加载失败页），以及登记于[语言元数据](../../src/client/locales/meta.ts)和[完整登记表](../../src/client/locales/index.ts)的按需分块词库：[英文](../../src/client/locales/en.ts)、[简体中文](../../src/client/locales/zh.ts)、[繁體中文](../../src/client/locales/zh-Hant.ts)、[日文](../../src/client/locales/ja.ts)、[韩文](../../src/client/locales/ko.ts) |
| 欢迎语、等待短句 | 各语言文件中的俏皮话；官网欢迎语共用英文和简体中文词库 |
| 官网 | [页面正文](../../site/index.html)和[交互文案](../../site/main.js)，按 `en`、`zh-CN` 成对组织 |
| 宣传短片 | [短片源码说明](../../site/film/README.md)，字幕、插画和播放控件有各自的中英文内容 |
| README 与读者文档 | [README](../../README.md)、[文档首页](./README.md)、[使用指南](./getting-started.md)、[问题排查](./troubleshooting.md)，均有对应的 `.zh-CN.md` 文件 |

修改源码后，重新构建提供该内容的页面或程序：

- **App/Server 界面**：词库随网页资源打包，需发布更新后的 App 或 Server；远程频道的界面由该 Server 提供。
- **官网与短片**：使用[官网工作流](../operations/website.md)。
- **指南**：文档网站在下次发布时从仓库 Markdown 生成，导航与搜索文案位于 `site/docs/`。

教程按控件名称描述操作，控件改名时同步相关教程。技术参考保留一份公共版本，详见[文档职责](../standards/documentation.md)。

## 翻译时保留什么

按目标语言的习惯表达；术语表见[命名规范](../standards/naming.md#voice-and-terminology)，文风见[文案规范](../standards/copy.md)。
按[延伸阅读](#延伸阅读)中 OBS 指南的做法，在运行中的界面校对机器辅助译文；原文本身有歧义时，在 PR 中说明。

语言文件使用 TypeScript 对象。下面是现有的一组内容：

```ts
// en.ts
"channel.user.avatar": "{name}’s avatar",
// zh.ts
"channel.user.avatar": "{name} 的头像",
```

保留查找键名 `channel.user.avatar`。可调整 `{name}` 的位置，保留其拼写、花括号和出现次数。
格式化函数对每个变量替换一次，使用普通字符串。需要复数、HTML 或其他句子组合时，
在 PR 中给出具体需求，连同调用处与格式化函数一起调整。

保留代码的引号、转义和逗号。命令、配置项、URL、下载文件名以及
格式占位符保持原样。链接显示文字和图片说明可以翻译；Markdown 标题变化后，要修正对应的页内链接。
许可证原文及第三方声明保持完整。

## 新增一种语言

先搜索是否已有相关 Issue 或 PR。准备翻译较多内容时，可以开一个 Issue，说明语言代码、
翻译范围，以及术语或排版疑问，方便大家分工和校对。

1. 先在 [locales/meta.ts](../../src/client/locales/meta.ts) 的 `localeMeta` 添加语言元数据，并在
   [locales/startup.ts](../../src/client/locales/startup.ts) 补齐该语言的 15 条基础启动与加载文案
   （确保离线或语言块加载失败时仍能正常显示）：

   ```ts
   // meta.ts
   fr: { name: "Français", short: "FR", tag: "fr" },
   ```

   文件名和键名使用 ASCII，`name` 使用语言本名，`short` 使用简短易识别的按钮简称，
   `tag` 使用对应语言标签；同时提供地区或文字变体时，简称应能区分。
2. 复制 `src/client/locales/en.ts`，例如命名为 `fr.ts`。将文件开头的 `...startupCopy.en`
   改为 `...startupCopy.fr`，翻译其余正文并按语境编写[俏皮话](#俏皮话)，修改两个导出变量名。
   消息对象使用 `satisfies Partial<Record<CopyKey, string>>`，保留从 `zh.ts` 引入的
   `CopyKey`、`PlayfulCatalog` 类型。新增语言的要求见[贡献指南](../../CONTRIBUTING.md#ways-to-help)。
   中文词库定义键名集合；后续版本新增的键名使用英文回退。
3. 在 [locales/loader.ts](../../src/client/locales/loader.ts) 的 `importers` 中添加动态分块导入项，
   并在 [locales/index.ts](../../src/client/locales/index.ts) 中导入并在 `locales` 注册供脚本和完整性测试校验
   （**完成词库翻译后**再登记）：

   ```ts
   // loader.ts
   fr: () => import("./fr").then((m) => ({ copy: m.fr, playful: m.frPlayful })),
   // index.ts
   fr: { ...localeMeta.fr, copy: fr, playful: frPlayful },
   ```

   额外语言显示在简体中文、英文快捷按钮后的第三个共用下拉菜单中。
   按[系统语言规则](../standards/naming.md#interface-languages)检查初始选择、偏好保存与 App 跳转。
4. 检查完整界面与启动流程，包括启动页、房间以及错误状态；各界面所在位置见
   [模块地图](../standards/engineering.md#module-map)。
5. 在 PR 中写清覆盖范围。界面目前不设置从右向左的文字方向，从右向左书写的语言需包含这部分布局工作。

Windows 窗口控件和权限提示的文案位于
[window-controls.json](../../src/client/ui/window-controls.json)。

## 俏皮话

各语言独立维护欢迎语和等待短句，可以独立增删条目。
空数组省略装饰文案，只有一条时保持静止。操作文案保持完整、明确：它告诉用户正在发生什么。

欢迎语每项包含 `text`，例如：

```ts
{ text: "沙发给你留着呢。" },
```

等待短句直接写成字符串，例如 `"先搬个小板凳。"`。短句应简洁、自然、符合所在场景；
避免时效热点和直接照搬台词。

轮换时间遵循[俏皮话生命周期](../standards/visual-language.md#playful-copy-lifecycle)。
欢迎语在 `/__tooltip-preview` 预览；等待短句在 `/__status-preview` 预览。
检查窄窗口和切换语言的效果。官网构建会自动使用更新后的欢迎语，其他官网文案单独维护。

## 预览与检查

Node/npm 版本及本地启动方法见[从源码运行](../README.md#run-from-source)。
修改应用词库后，在仓库根目录执行：

```sh
npm ci
npm run typecheck
npm test -- tests/copy.test.ts
```

测试会比对简体中文与英文的完整键名集合。新增语言时，先将消息对象的类型检查临时改为
`satisfies Record<CopyKey, string>`，运行 `npm run typecheck` 找出缺少的消息。
补齐后恢复 `Partial`，便于后续新增消息时回退到英文。测试还会检查过时键名、空文案、
占位符、语言选择和启动跳转。请在运行界面中校对译文。

按源码指南启动本地界面与服务端，在左下角的**个人设置 → 界面**选择语言。
在 App 启动页，从**频道**侧栏底部打开 **App 设置**。窄屏请先展开侧栏。
进入被修改的页面，结合长昵称、数量等实际内容，检查窄窗口、tooltip 和无障碍标签。
新增语言还应检查刷新、App 启动、切回英文及额外语言菜单。
按完整语义断句，避免用空格或强制换行去适配单一桌面尺寸。

官网与短片使用[官网预览流程](../operations/website.md#preview)。
Markdown 修改需检查 GitHub 渲染结果与翻译后的链接。
检查按[贡献指南](../../CONTRIBUTING.md#verification-entrypoints)执行。

## 延伸阅读

- [OBS 翻译指南](https://github.com/obsproject/obs-studio/wiki/How-To-Contribute-Translations-For-OBS)：在运行中的界面校对，理解技术术语。
- [Godot 翻译指南](https://contributing.godotengine.org/en/latest/other/translations.html)：查找源码上下文，协作统一术语。
- [Weblate 翻译说明](https://docs.weblate.org/en/latest/user/translating.html#translating-special-text-safely)：处理占位符与标记语法。
- [W3C 语言标签指南](https://www.w3.org/International/questions/qa-choosing-language-tags)：用 BCP 47 标签区分语言及其变体。
- [Unicode CLDR 语言名称](https://cldr.unicode.org/translation/displaynames/languagelocale-names)：菜单名称参考，也可用浏览器 `Intl.DisplayNames` 查找语言本名；Piik 按钮简称在登记表中选定。
