# 公网体验版部署记录

## 2026-10-30 正式多位数规则部署与回归

用户报告选 2/3 位进入仍为 4 位。只读核对及独立内存复现确认线上仍运行旧 service.js / game.js：忽略 digitCount，校验固定四位，默认 30 秒 / 20 轮。此前本地多位数验证未覆盖线上部署差异。

用户明确确认“现在部署并重启”后，通过 baota-mcp 更新并重启 digital-bomb.service。仅更新以下四个代码文件：

| 文件 | 部署 SHA256 |
| --- | --- |
| server/service.js | bcd9cc70835e3c4218ede5ffc2b4ef036136dbee880caadfd6a0324aef343772 |
| server/game.js | 90da84e41a86b6ef962e8954d132a74b6adfc9cb75a554d139acfea08bc8a2dc |
| assets/scripts/shared/game-mode.js | 306ce91e11946ae6727d48de19f5dc8816ab7516ba42f42e4e2be07b2f7228f0 |
| assets/scripts/shared/deduction.js | 77b8f75bcd3d19fd55cee196e396e3d58849de4cf39637ae5cdc05ab77a9099a |

- 备份和候选目录：/www/backup/digital-bomb-modes-20261030/，权限 700。original/ 保存原代码，metadata.json 记录原文件存在情况及权限，staged/ 保存候选，release.json 保存预期旧哈希及新哈希。
- 停服前核对旧入口依赖哈希，检查所有候选 Node 语法，并独立执行 2/3/4 位房间、加入、锁定、60 秒及 30 轮规则。替换后检查服务 active、健康响应及完整哈希，失败路径恢复旧代码。本次成功，未回滚。
- 数据库、密钥、Nginx 和 Web 静态资源没有部署改动。公网回归使用两个新增测试账号，产生测试对局记录；未删除用户数据，所有测试房间已退出。
- scripts/smoke-online-modes.cjs 公网 HTTPS/WSS 验证通过：2/3/4 位分别创建/加入好友房、拒绝错误密码长度、完整同轮平局、返回房间保留位数与四位口令，以及同位数正式匹配、60 秒/30 轮。
- 服务快照新增 supportedDigitCounts，客户端确认 2/3 位前检查能力；连接旧服务时显示明确提示，不发送错误匹配请求、不覆盖已记忆偏好。4 位保留旧服务兼容。
- 本地 87 项测试、双端类型检查、新旧服务能力模拟及 2/3/4 位完整客户端对局通过。微信重新导出到 build/wechatgame/，包体检查通过；仍未做微信真机验证或正式发布。
- 复现候选：tsc -p tsconfig.server.json --outDir temp/mode-service-review --rootDir . 后执行 node scripts/prepare-mode-deploy.mjs。该工具只生成本地候选，不自动部署；其中旧哈希是本次发布前快照，后续部署应重新核实。
- 代码回退：停服后按 metadata.json 恢复原先存在的文件、移除本次新增文件，再启动服务；无需恢复数据库。回退会恢复旧四位规则，新客户端会阻止 2/3 位进入旧服务。

日期：2026-10-27。地址：https://bomb.aiforevery.cn

## 已部署

- 宝塔站点：bomb.aiforevery.cn，静态目录 /www/wwwroot/bomb.aiforevery.cn。
- 后端：/www/wwwroot/digital-bomb-service，Node.js 24.18.0，用户 www。
- systemd：digital-bomb.service，开机启动、异常自动重启，监听 127.0.0.1:8787。没有开放后端端口。
- 宝塔 Nginx 将 /api/login、/api/wechat-sharing、/ws、/health 转发到后端，其余为 Cocos 静态构建；HTTP 重定向 HTTPS。
- Nginx 配置：/www/server/panel/vhost/nginx/bomb.aiforevery.cn.conf。
- 反代规则：/www/server/panel/vhost/rewrite/bomb.aiforevery.cn.conf。
- 证书：引用 /www/server/panel/vhost/cert/47.116.177.107/ 的现有泛域名证书；有效期至 2027-01-17。后续由主站续期维护，未复制或输出私钥。
- SiteSSLApply 返回成功但未实际生成或部署证书，实际使用已有泛域名证书并通过外网 TLS 验证。
- 备份：/www/backup/digital-bomb-20261027/，含发布前新站点目录、Nginx、rewrite 配置及本次发布包。
- 数据库：后端 data/digital-bomb.sqlite，目录仅 www 可访问。进行中房间不跨进程重启恢复。
- 日志：journalctl -u digital-bomb.service；Nginx 日志 /www/wwwlogs/bomb.aiforevery.cn*.log。
- 连接器没有 NodeProjectCreate/Info 能力，因此使用独立 systemd；不会出现在宝塔 Node 项目列表，静态站点仍由宝塔管理。

## 微信待配置

AppID：wx3f231fcad8d0170f。

在服务器 /www/wwwroot/digital-bomb-service/.env 的 WECHAT_APP_SECRET= 后填入真实密钥（文件权限已设置为 600）。请在服务器编辑，不要发到聊天或写入仓库。配置后执行 systemctl restart digital-bomb.service。

微信后台服务器域名需要配置：
- request 合法域名：https://bomb.aiforevery.cn
- socket 合法域名：wss://bomb.aiforevery.cn

客户端已调用 wx.login；服务端校验 code 后绑定 OpenID，session_key 不返回给客户端。缺少 AppSecret 返回 503。真实平台登录仍待验证。

## 验证与边界

已通过外网 TLS、HTTP 200、健康检查，以及 scripts/smoke-remote.mjs 的双人完整对局（补猜平局）。本地 16 项测试、双端类型检查、Cocos 两平台构建通过。

本次为公开体验版：浏览器游客登录仍启用，暂无完整内容审核、进程重启恢复或容量压测，不是正式运营发布。无广告。微信构建包尚需包体优化、开发者工具校验与真机验证。

## 回退

停止 digital-bomb.service，仅恢复上述 bomb 站点的备份目录与 nginx/rewrite 配置；nginx -t 通过后再重载 Nginx。不要恢复或更改其他站点。SQLite 独立备份，勿覆盖玩家数据。

## 2026-10-27 匹配时长调整

人机随机兜底由 25～35 秒调整为 3～8 秒，仍优先匹配真人，每张排队凭证仅抽取一次。服务文件备份：/www/backup/digital-bomb-match-20261027/service.js。服务已重启生效。

## 2026-10-27 游戏命名

用户选定“猜数字暗号”。客户端标题、构建名称和展示介绍已更新；线上静态版本为 releases/name-v1，入口备份 /www/backup/digital-bomb-name-20261027/index.html。微信后台名称仍由用户提交查重和审核。

## 2026-10-29 微信资料与分享邀请后端更新

用户已明确确认备份部署及服务重启影响。仅更新现有 digital-bomb.service 的 3 个文件：server/index.js、server/service.js、assets/scripts/shared/wechat-flow.js；未发布 Web 静态资源，未修改域名、Nginx 或密钥。

- 备份目录：`/www/backup/digital-bomb-wechat-20261029/`（目录权限 700）。`original/` 保存原代码与停服后的 SQLite 完整文件；`staged/`、`release.json` 保存本次代码。
- 停服前核对两份旧入口文件 SHA256，预先运行 Node 语法检查；停服备份后原子替换文件、启动服务，并检查健康、迁移字段及用户数。脚本具备失败恢复路径。本次成功，无需回滚。
- users 表新增可空 avatar_url 字段；旧资料仍可使用。接受已校验的微信头像 URL；内置头像可清除该字段。邀请入房额外校验 inviteRoomId，四位口令手动加入仍兼容。
- 独立线上测试账号通过公网 HTTPS/WSS：资料保存并核实 SQLite 落库、拒绝旧房间 ID、有效邀请入房、退出测试房间、清除测试头像。没有输出会话凭据。测试账号保留，不删除用户数据。
- 微信登录配置健康标志为 true，但未读取 AppSecret。用户明确表示微信后台隐私指引和平台授权弹窗尚未配置；这部分不是后端部署即可自动完成，仍须管理员处理后真机验收。
- 回滚时先停服，原代码与数据库须成对恢复；旧 INSERT 语句不兼容新增列，不能仅恢复旧入口而直接使用新结构数据库。恢复部署前数据库会丢失备份后的新数据，实际回滚前应再次备份当前库并评估。

## 2026-10-30 好友房结算返回更新

通过 baota-mcp 将源码提交 `9dc04a4` 编译后的 `server/service.js` 部署到 `/www/wwwroot/digital-bomb-service/server/service.js`，重启 `digital-bomb.service` 生效。仅更新该文件，数据库、密钥、Nginx 和 Web 静态资源未改动。

- 备份：`/www/backup/digital-bomb-friend-9dc04a4/original/service.js`；候选文件和公网验证脚本保存在同目录的 `staged/`。
- 发布前核对旧文件 SHA256，确认 `game.js`、`wechat-flow.js` 与本地依赖一致，校验新文件 SHA256 和 Node 语法。替换及健康检查脚本带失败恢复路径，本次无需回滚。
- 新服务 SHA256：`f79b552fb8f42d5ae4519bd572baeb851add2954d6bf310a4b1f328a26a837c3`。
- 公网 HTTPS/WSS 双人完整对局通过：补猜平局、拒绝旧 rematch 命令、双方独立确认返回、保留口令及原房主、清空底牌和历史，最后退出测试房间。验证脚本：`scripts/smoke-friend-return.mjs`。测试账号保留，不删除用户数据，不输出凭据。
- 服务 active、健康接口正常、NRestarts=0，启动日志无致命错误。微信客户端仍须使用新导出的 `build/wechatgame/` 上传体验版或发布，未做真机验证；旧 Web 客户端未同步更新。
- 本次仅代码变更，可将上述备份原子替换回服务文件并重启服务回退，无需恢复数据库。

## 2026-11-19 上线准备复核

**当前可交付微信真机验收包。** 宝塔只读检查确认 `digital-bomb.service` 为 active，站点 HTTPS 健康接口返回 `ok=true`、`mode=preview`、`wechatConfigured=true`。后者表示服务端已配置微信密钥，真实账号登录仍需在微信内验证。

- 构建必需的依赖锁、主场景、资源及其元数据、分包设置和构建入口已纳入 Git。在新目录执行 `npm ci`，使用 Cocos Creator 3.8.8 执行 `npm run build:wechat`。编辑器位于自定义目录时，将 `COCOS_CREATOR` 设置为编辑器可执行文件的绝对路径。导出目录为 `build/wechatgame/`。
- 98 项测试和双端 TypeScript 检查通过。通过临时 SQLite 数据库和两个独立 WebSocket 客户端，在 2、3、4 位模式分别验证建房、入房、锁牌、补猜平局、结算回房与匹配。
- 五张纹理经逐像素比对，无损压缩使导出包减少 177.1 KiB。主包 2348.0 KiB，资源分包 26120.1 KiB，合计 27.80 MiB，距项目 28 MiB 预算还有 203.9 KiB。微信构建现自动核验主场景、反馈脚本和 41 张反馈纹理。
- 本机微信开发者工具的 CLI 服务端口关闭，开发者工具编译和真机结果待补。提审前核实微信后台的合法域名与隐私指引，用两个微信账号验收首次登录、授权及拒绝、分享入房、断线重连和完整对局。操作细节见 [微信流程](WECHAT-FLOWS.md)。
- 正式运营仍需处理服务端 production 启动限制、游客身份和昵称审核，以及服务重启后的房间恢复与容量验证。本次线上操作仅检查健康状态。

## 账号注册与会话容量

服务端按 token 或微信 OpenID 从 SQLite 查询账号。历史账号总数不参与新用户准入。账号在 WebSocket 鉴权后进入游戏会话；玩家断开连接超过 10 分钟，且已离开房间和队列后，服务会回收内存中的会话。资料与微信绑定继续保存在 SQLite。

默认允许浏览器游客注册，供 Web 体验使用。需要关闭新增游客时，在服务环境中设置 `ALLOW_GUEST_SIGNUP=0` 并在计划部署时生效。已有游客仍可用有效 token 登录，微信新用户仍可通过有效 code 注册。此设置只控制注册方式。账号累计超过 5,000 的回归使用本地 SQLite 与模拟微信身份交换，并不测量并发容量。

## 2026-11-20 单字昵称与账号准入后端更新

已通过 baota-mcp 将提交 `776f10c` 编译出的 `server/index.js`、`server/service.js` 和 `assets/scripts/shared/wechat-flow.js` 部署至现有 digital-bomb.service。更新前线上昵称规则要求 2～12 个字符，并对 5,000 个累计账号设有注册上限。新版接收 1～12 个字符，账号按需读取，游客注册沿用原配置。

备份位于 `/www/backup/digital-bomb-776f10c-20261120T063942Z/original/`。部署前确认后端端口已建立的连接数为 0，核对旧文件和候选文件哈希并检查语法。替换后服务 active，健康接口正常。公网 HTTPS/WSS 测试创建了一个独立测试账号，保存单字昵称“韩”收到确认，再登录读回相同用户和昵称。测试账号保留。

本次使用原 SQLite 库。回退本次代码时，停服后按相对路径恢复该备份的三个文件再启动服务即可。

## 微信分享开关

在宝塔「文件」中打开 `/www/wwwroot/digital-bomb-service/config/wechat-sharing.json`。默认内容为 `{"enabled": false}`。微信侧开通分享后，将值设为 `true` 可开启，设为 `false` 可关闭。独立接口 `GET /api/wechat-sharing` 每次请求读取文件。新版小游戏在启动和回到前台时优先使用本地缓存，满 1 小时再请求。保存文件后，下次请求即可取得新值。通过分享邀请入房时后端会再次检查开关。缺少文件、JSON 无效或值不是布尔值 true 时按关闭处理。

关闭时，新版小游戏隐藏右上角转发菜单与等待房的「邀请微信好友」，已有分享卡片不会自动入房。玩家仍可复制口令并手动加入。旧客户端的分享界面需更新小游戏包才会隐藏，服务端会拒绝带邀请房间 ID 的入房请求。

2026-11-20 已通过 baota-mcp 部署此开关，公网 HTTPS 登录及 WSS 会话实测下发 `wechatSharingEnabled=false`。旧代码备份在 `/www/backup/digital-bomb-sharing-20261120T064521Z/original/`。当时的热切换与手动口令入房在本地隔离服务验证。

配置接口从同一个 JSON 的 `images` 数组加载分享图。每项包含 `approved`、`imageUrlId` 和 `imageUrl`；只有明确标记已审核、编号非空且地址为微信素材 CDN 的记录会下发。数组中第一张可用图供房间邀请使用，普通分享及每日一题/战绩分享从可用图中随机选取。待审素材保留地址，审核后补上编号并把该项的 `approved` 改为 `true`。总开关独立控制分享入口。无可用素材时使用微信默认分享画面。首次需发布支持该配置的客户端。

当前仓库 `docs/promotion/` 备有 6 张微信 5:4（`500×400` JPG）分享素材可供按需提交微信后台审核并加入 `images` 数组：
- `share-invite.jpg`（来猜我的暗号，房间邀请）
- `share-guess.jpg`（下一猜，你来，推理挑战）
- `share-rematch.jpg`（再猜一局？，好友再战）
- `share-daily.jpg`（今日暗号谁先破，每日一题）
- `share-rank.jpg`（几步能猜中？，步数竞速/晒战绩）
- `share-vault.jpg`（四位密码等你破，经典复古密码箱）


## 2026-11-27 移除公网 Web 游戏并部署每日一题与排行榜后端

通过 baota-mcp 完成后端服务升级与公网 Web 静态清理，站点 `https://bomb.aiforevery.cn` 现仅作为微信小游戏后端接口与 WebSocket 服务入口（保留 `.well-known/` 证书续期目录及 `.user.ini` / `.htaccess`）。

- **备份目录**：`/www/backup/digital-bomb-20261127/`（权限 `700`），含停服前 `original/service/{server,assets,data}`、`original/rewrite.conf`、`original/web-static/` 及 `staged/` 候选文件。
- **更新的后端编译文件**（`/www/wwwroot/digital-bomb-service/`，属主 `www:www`）：
  - `server/index.js`（SHA256 `6368f61e543717b6d79825fe9b6a5998faa08a7eef7b6265c4afb7d9c58d0acc`）：新增 `GET /api/daily`、`POST /api/daily/guess`、`GET /api/leaderboard` 接口并接入 `user_stats` 落库。
  - `server/daily-leaderboard.js`（SHA256 `613d7aed5d6041417cc481ec2a5516be57d904113be5229f7ee755959f653908`）：服务端每日一题（答案未破译前不下发客户端，CST 0 点切换）、SQLite `daily_attempts` / `user_stats` 表及历史 `results` 自动回填。
  - `server/game.js`（SHA256 `2fbe16114ce7804ee6ff6082fa83c99477e3a96ab09afa59ff468970f59ffe80`）：房间快照新增下发 `endedAt` 字段。
  - `assets/scripts/shared/career-stats.js`、`deduction.js`、`wechat-flow.js`。
- **Web 游戏移除与 Nginx 反代更新**：
  - 备份并删除 `/www/wwwroot/bomb.aiforevery.cn/` 下全部旧 Web 构建静态文件（`index.html`、`assets/`、`src/`、`cocos-js/`、`releases/` 等）。
  - 更新 `/www/server/panel/vhost/rewrite/bomb.aiforevery.cn.conf`，将 `location ^~ /api/`、`/health`、`/ws` 全部反代至 `127.0.0.1:8787`，根路径 `/` 返回 `404`；经 `/www/server/nginx/sbin/nginx -t` 校验并通过 `/etc/init.d/nginx reload` 生效。
- **线上公网 HTTPS 核验**：
  - `GET https://bomb.aiforevery.cn/` → `HTTP 404`
  - `GET https://bomb.aiforevery.cn/health` → `HTTP 200`（`ok=true, mode=preview, wechatConfigured=true`）
  - `GET https://bomb.aiforevery.cn/api/wechat-sharing` → `HTTP 200`（`enabled=true`，3 张已审核分享图）
  - `GET https://bomb.aiforevery.cn/api/daily`（未带 token）→ `HTTP 401`（`请先登录`）
  - `GET https://bomb.aiforevery.cn/api/leaderboard` → `HTTP 200`（已自动回填历史战绩并返回今日/总胜双榜）
  - `digital-bomb.service` 状态 `active`，`NRestarts=0`。
- **回退方式**：停服后从 `/www/backup/digital-bomb-20261127/original/service/` 恢复 `server/` 与 `assets/`（如需同时还原静态页，恢复 `original/web-static/` 与 `original/rewrite.conf` 并重载 Nginx），再启动 `digital-bomb.service`。新增 SQLite 表 `daily_attempts` / `user_stats` 兼容旧代码，无需覆盖 `data/` 玩家数据。

## 2026-12-01 上线运营统计后端

北京时间 17:24，通过 baota-mcp 将源码提交 `5d721d9` 部署到 `/www/wwwroot/digital-bomb-service`。现有 `digital-bomb.service` 继续以 `www` 和 Node.js 24.18.0 监听 `127.0.0.1:8787`。正式切换前两次检查已建立连接数均为 0，从开始停服到本机健康检查通过约 0.64 秒。

- 更新 `server/index.js`、`server/service.js`、`assets/scripts/shared/protocol.js`、`assets/scripts/shared/wechat-flow.js`，新增 `server/operations.js` 和 `server/operations-report.js`。已核对服务和报表依赖的全部 11 个运行文件的 SHA-256。
- 服务在原 SQLite 库新增运营统计表。历史结算回填和两名玩家的匹配、邀请入房、开局与分享重试先在服务器数据库副本上验证。切换后已复核数据库完整性、原有业务表行数及历史对局回填数。
- 公网 HTTPS 健康、分享配置和排行榜均返回 200，每日一题在未登录时返回 401。公网 WSS 握手返回 101。复检时服务持续运行，自动重启次数为 0。
- 线上部署清单 `package.json` 已添加 `stats` 命令。在宝塔终端进入服务目录后运行 `npm run stats` 查看微信账号日报，运行 `npm run stats -- --players` 查看当天活跃玩家明细。已用服务账号验证这条查询路径。打开、前台时长和分享由支持这些事件的微信客户端上报。指标定义见[运营日报](OPERATIONS.md)。

本次备份位于 `/www/backup/digital-bomb-ops-5d721d9-20261201T092123Z/`，目录权限为 700。停服后生成的 SQLite 一致性快照位于 `original/data/digital-bomb.sqlite`，权限为 600。旧代码与线上部署清单保存在 `original/`，原文件属性记录在 `original-files.json` 和 `package-metadata.json`。

回退代码时，停服后按上述清单恢复原文件和属主权限，移除本次新增的两个运营 JS 文件，保留当前玩家库及已产生的统计记录，再启动服务并检查健康与 WebSocket。

## 2026-12-01 上线网页运营后台与统一管理员登录

通过 baota-mcp 新建独立 HTTPS 站点，已接入猜数字暗号的线上统计。管理员使用密码或已绑定的通行密钥登录。首次登录步骤、账号恢复、项目授权与其他后台的 OIDC 接入见 [管理员使用说明](OPERATIONS-CONSOLE.md)。 [线上入口](https://ops.aiforevery.cn/)

- 宝塔站点 `ops.aiforevery.cn` 使用现有通配符证书。HTTP 跳转 HTTPS，Nginx 将 HTTPS 转发至 `127.0.0.1:8788`。后台和只读指标适配器均已设置开机启动。原游戏服务运行中，前后 PID 为 `1814240`。
- 运行目录为 `/www/wwwroot/ops-console/releases/b01dd9ba1c34`，`current` 指向该版本。发布归档 SHA-256 为 `b01dd9ba1c34360f3408552f2f10ac817ad62eaabb6a3185756f4b9f37611595`。首次启动校验发现版本软链接会使入口提前退出，已修复并增加软链接启动回归。最终候选在服务器 Node 24.18.0 通过三项后台集成测试。
- 公网 HTTPS 验证覆盖未登录拦截、临时账号首次改密、旧会话失效、微信账号统计、玩家查询、30 天趋势、D1/D7/D30 留存、撤权与退出。验证时微信口径有 21 个累计注册账号、116 局累计开局。OIDC 发现文档、公钥接口和 Passkey 域名配置均已核对。验证账号已清理。
- 备份位于 `/www/backup/ops-console-20261201-6a1c77433e48/`，权限 700。`original-vhost.conf` 保存宝塔创建站点后、启用反代前的配置，`ready.json` 保存最终发布候选。回退本次首次发布时先恢复该站点的原配置并检查 Nginx 语法、重载，再停止和禁用 `ops-console.service` 与 `digital-bomb-metrics.service`。保留管理员身份库和项目配置，游戏服务可持续运行。
