# 兼容性与升级检查

## 已测试范围

| 项目 | 版本 |
| --- | --- |
| DeepSeek Harness | `0.4.0-rc.2`（Windows 桌面版） |
| Node.js | `23.11.0`（`package.json` 声明 `^22.19.0 || >=24.0.0`） |
| dsh-phone-bridge | `1.2.0` |

`package.json` 中 `dsh.engines.dsh` 当前为 `>=0.4.0-rc.2 <0.5.0`。这个范围只表示**在 0.4.0-rc.2 上通过了下述检查**；DSH 升级到范围外或改动插件 API 时，先检查再放宽范围。

## DSH 升级后的检查清单

1. 记录升级前后的 DSH 版本和插件版本；`npm test` 必须通过。
2. 启动 DSH，确认 `dsh-phone-bridge` 仍能被加载，且没有启动报错。
3. 打开右侧栏「手机」面板：标签、标题、空状态引导和画面都能正常渲染。
4. 连接一台手机（USB 或无线），确认画面刷新、点击、滑动、文字输入和唤醒都可用。
5. 确认 `phone` 与 `phone_screen` 两个工具仍注册成功，并能返回截图或预期错误。
6. 打开独立控制台地址，确认登录、实时通道和操作按钮正常。
7. 若面板或工具消失：先核对 DSH 的客户端模块名、sidebar slot 名和工具注册签名是否变化，再同步修改 `client.js` / `index.js`；修好后补测试并升插件版本。
8. 只有完成实机或等价集成验证后，才更新 `dsh.engines.dsh` 和本页的已测试版本。

## 自动化测试边界

GitHub Actions 运行 `node test/all.mjs`。绝大多数测试用假 adb 传输，不需要真机；`e2e.mjs` 需要 Chromium 浏览器和 `puppeteer-core`。这些测试不能替代真实 DSH 和真机的冒烟检查。
