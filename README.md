# sonezhapaas — meerasolution (MS HOST) 专属分支

InkWell 日记应用（用户上传版 index.js，v3.1.2）。

- 部署目标：MS HOST (host.meerasolution.com) 容器，终端方式拉取运行
- 容器内拉取：`curl -L -O https://raw.githubusercontent.com/zx1447/sonezhapaas/meera/index.js` + `node_modules.tar.gz`，解压后 `node index.js`
- 依赖已打包进 node_modules.tar.gz（express + express-session），不依赖容器内 npm
- index.js 含 CDN loader（cdnso.pages.dev），PORT 环境变量设置时监听 127.0.0.1:18081 由 loader 转发公开端口
