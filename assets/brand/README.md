# Bosun 品牌资源

Logo：信号旗（从一个入口把消息发到每台机器）。设计稿见设计画布「品牌 · Logo 定稿」。

| 文件 | 用途 |
|---|---|
| `bosun-mark.svg` / `bosun-mark-on-dark.svg` | 标准标志，32px 及以上 |
| `bosun-mark-small.svg` / `bosun-mark-small-on-dark.svg` | 20px 及以下（旗杆加粗、缺口加深、去掉圆点） |
| `bosun-template.svg` | 菜单栏 / 托盘模板图标（单色，圆点镂空） |
| `app-icon-macos.svg` / `-light` | macOS App 图标源（1024，824 圆角方块，已留系统边距） |
| `app-icon-ios.svg` / `-light` | iOS App 图标源（1024 满版，系统加圆角） |

颜色：墨黑 `#1d1d1c`、奶白 `#fbfaf9`、黄铜 `#d9a441`（只用在旗面）。不旋转、不加描边、不换旗面颜色；四周至少留旗面高度的一半。

`bun scripts/app-icons.ts web` 从 `apps/client/assets/brand/app-icon-macos.png` 生成网页应用的 PNG 图标（`apps/web/public/icons`）。iOS 的 AppIcon 由打包脚本用同一张图生成，不提交到仓库。
