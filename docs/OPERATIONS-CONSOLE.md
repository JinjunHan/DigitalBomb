# 网页运营后台

通过浏览器进入后台，选择「猜数字暗号」。运营概览可切换北京时间日期、微信或全部账号、7 天或 30 天趋势。玩家查询默认列出当天的活跃账号，输入玩家 ID 的一部分可查历史账号。累计值截止所选日期。采集开始前的趋势、尚无样本的留存显示为空。 [运营后台](https://ops.aiforevery.cn/) · [指标口径](OPERATIONS.md)

## 首次登录

初始账号为 `admin`。服务器管理员在宝塔终端使用 `cat /root/ops-console-first-login` 查看该账号的一次性初始密码。输入账号和初始密码登录后，先设置自己的新密码，再查看统计。旧密码随即失效。

打开「账号安全」，输入设备名称，选择「绑定通行密钥」，按系统提示完成验证。以后可在同一入口选择「使用通行密钥登录」。绑定与移除需要最近十分钟内完成过验证，超时后退出再登录。同一账号可绑定多个设备，也可在这里修改密码或移除某枚通行密钥。

## 管理员账号和项目权限

公开页面仅提供登录。新账号由服务器管理员创建。在宝塔的 root 终端定义以下命令，口令通过隐藏输入传入。

```sh
ops_admin() {
  runuser -u ops-console -- env OPS_CONFIG=/etc/ops-console/config.json \
    /www/server/nodejs/v24.18.0/bin/node /www/wwwroot/ops-console/current/admin.mjs "$@"
}
ops_admin list
systemd-ask-password '初始密码（至少 12 个字符）' | ops_admin create analyst digital-bomb
ops_admin grant analyst digital-bomb
ops_admin revoke analyst digital-bomb
ops_admin disable analyst
ops_admin enable analyst
systemd-ask-password '恢复用临时密码' | ops_admin reset analyst
```

普通管理员按项目授权。`create 用户名 --owner` 创建全项目管理员。至少保留一位启用的全项目管理员。停用会关闭该账号的中央登录会话。恢复密码会使已有中央会话和已绑定通行密钥失效，并要求下次登录改密。

## 让其他项目共用账号与 Passkey

登录入口固定在 `ops.aiforevery.cn`。每个项目登记独立的项目编号，项目后台可选择集成统计页面、使用中央身份登录，或同时使用两者。

- **增加统计页面**。在 `/etc/ops-console/config.json` 的 `projects` 数组登记 `id`、`name` 和只读适配器的 Unix socket 路径。适配器只对本机后台账号开放，支持 `GET /overview` 和 `GET /players`。日期使用北京时间，响应格式可参考 `ops/adapter.mjs`。目前展示的指标面向游戏项目。
- **已有独立域名的后台**。把项目写入 `projects`（仅接入身份时省略 `socket`），再在 `oidcClients` 登记客户端和精确的 HTTPS 回调地址。示例中的域名与编号应替换为实际项目。密钥应由密码管理器或服务器生成，保存到仅该项目与身份服务可读的独立凭据文件。

```json
{
  "projects": [
    { "id": "digital-bomb", "name": "猜数字暗号", "socket": "/run/digital-bomb-metrics/metrics.sock" },
    { "id": "another-game", "name": "另一个游戏" }
  ],
  "oidcClients": [
    {
      "id": "another-game-admin",
      "project": "another-game",
      "secretFile": "/etc/ops-console/clients/another-game.secret",
      "redirectUris": ["https://game-admin.example.com/login/callback"]
    }
  ]
}
```

保留主配置中的 `origin`、`port`、`authDatabase`。备份配置后登记项目，重新启动 `ops-console.service` 并授权相应管理员。项目后端通过 OIDC 发现文档读取授权、令牌与 JWKS 地址，使用授权码、PKCE S256、`scope=openid` 和 `client_secret_basic`。项目应校验回调 state、ID Token 的签名、issuer、audience、nonce 和有效期，以 `sub` 对应中央账号。 [线上 OIDC 发现文档](https://ops.aiforevery.cn/oidc/.well-known/openid-configuration)

登录与通行密钥验证均在中央域名进行。当前中央会话有效且项目已授权时，浏览器可以直接回到项目。项目需要再次验证时可发送 `prompt=login`。撤销项目授权会阻止下一次中央授权和授权码兑换。各项目负责自己已经建立的本地会话有效期及撤销。初始配置已接入猜数字暗号的统计，其他项目可按需接入。

## 维护

后台使用 Node.js 24 LTS，登录站点连至 `127.0.0.1:8788`。账号、会话、通行密钥公钥与 OIDC 签名材料存于 `/var/lib/ops-console/identity.sqlite`，由独立系统账号持有。备份应使用 SQLite 一致性备份，并像凭据一样保护备份文件。保持线上域名和此库才能延续已绑定的通行密钥与签名身份。

游戏统计适配器 `digital-bomb-metrics.service` 使用只读连接访问游戏数据库，通过 `/run/digital-bomb-metrics/metrics.sock` 提供所需的统计字段。后台服务使用 `ops-console.service`，游戏继续由 `digital-bomb.service` 管理。配置和服务模板位于 `ops/deploy/`。可在仓库运行 `npm --prefix ops ci` 和 `npm --prefix ops test` 检查身份流程、跨项目授权和指标查询。
