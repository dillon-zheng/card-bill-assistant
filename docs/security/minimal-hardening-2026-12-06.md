# fork 最小安全加固与构建验证

本文件适用于 `dillon-zheng/card-bill-assistant`，基于上游 v0.9.2。它不是新的上游稳定版本，也不代表已批准 NAS 部署。

## 本次范围

- 保持 Prisma 7.10.1 及业务代码不变，只精确覆盖 `cross-spawn=7.1.1` 和 `@prisma/config` 使用的 `effect=3.22.1`。
- 固定 Node / MySQL 基础镜像摘要，从 Alpine 官方签名仓库更新系统补丁。运行镜像移除 npm、Yarn、未使用的 TypeScript 编译器和安装缓存。
- 构建及运行禁用 Prisma checkpoint：`CHECKPOINT_DISABLE=1`，不只是隐藏更新提示。
- 应用仍以非 root 用户运行，Compose 增加只读根文件系统、独立临时目录、丢弃 capabilities、禁止提权及 CPU/内存/进程限制；MySQL 不向外映射端口。
- 默认仅绑定 `127.0.0.1`。局域网直接访问须显式设置 NAS 的局域网 IP；正式信息使用专用 HTTPS 主机名，不靠不同端口隔离 Cookie。
- 环境生成器使用随机密钥；POSIX 脚本以 `umask 077` 创建配置。
- 现有 CI 和发布工作流固定 Actions commit；增加手动构建和与实际镜像摘要绑定的 GitHub/Sigstore 来源证明。

没有改动数据库 schema、历史迁移、账单日期/金额规则、手工录入、邮件来源识别、皮肤解析策略或截图识别。

## 本轮验证结果与边界

本机使用 Node 24.23.0：后端 778 项、前端 81 项测试通过，后端类型检查、前端类型检查和正式构建通过。生产依赖 `npm audit` 未报告已知漏洞。

本机实际构建 linux/amd64 镜像并静态扫描：在 2026-12-06 的 Trivy v0.77.0 / 数据库下，应用镜像已知漏洞匹配 0、密钥规则匹配 0。这不代表绝对安全，不覆盖所有嵌入依赖或未公开漏洞；MySQL 是单独的官方组件，先前扫描中的工具链公告并未因此自动消失。

### 已确认的上游新装阻碍

默认 Linux MySQL 的 `lower_case_table_names=0`。上游 `0001_init` 建立 `Bill` 等大写表名，后续 `20260821122601_bill_details_meta` 却执行 `ALTER TABLE bill`，在全新默认数据库上复现 P3018 / 1146，后续启动变为 P3009。

本次没有修改这些历史迁移，也没有给生产 Compose 强加 `lower_case_table_names=1`。大小写设置只能在数据目录初始化时确定，不能拿已有数据目录直接切换，也不能以自动清库或跳过迁移绕过错误。

为单独验证容器加固，本机另建了**可丢弃的全新测试数据卷**，只在测试 override 中使用 `lower_case_table_names=1`。在该兼容性条件下，完整迁移、容器健康、首页/登录页、初始化/登录、未授权与跨站写入拒绝、虚构卡片/账单，以及挂载卷上的皮肤导入/应用通过。该条件验证不等于默认新装已修好，更不等于 NAS 上已部署。

**NAS 部署前必须先明确处理该上游迁移兼容问题。不要因 CI 构建成功就导入真实数据。**

此外，本轮没有修复原审计中邮件标题兜底可覆盖账单、复杂邮件/PDF 的资源预算、第三方皮肤界面误导及公开皮肤资源请求放大的问题。评估仍限于虚构账单、不绑定邮箱、只用可信内置皮肤；应用没有设置飞书/微信等真实通知凭据。

## 构建 fork 镜像（不创建语义版本标签）

1. 将经过复查的修改推送 `main`。
2. 等待同一 commit 的 `CI` 全部成功。
3. 在 Actions 选择 `Publish container image`，以 `main` 执行 `Run workflow`。手动构建仅允许本 fork 的默认分支。
4. 工作流自身会检查同一 commit 的默认分支 CI 成功，才构建 `linux/amd64` 和 `linux/arm64`，先发布 `ghcr.io/dillon-zheng/card-bill-assistant:sha-<完整40位commit>`。
5. 签名成功后才更新 `ghcr.io/dillon-zheng/card-bill-assistant:main`；更新前再次核对默认分支最新提交，并串行执行，重跑旧提交不会回退 `main`。手动构建不创建 GitHub Release，不更新上游 `0.9.2` 或 `latest` 标签。签名步骤失败时，SHA 镜像可能已上传，但不能视为验收通过。
6. 确认多架构清单、镜像标签中的源码 commit，并验证来源证明，例如：

```sh
gh attestation verify \
  oci://ghcr.io/dillon-zheng/card-bill-assistant@sha256:<实际镜像摘要> \
  --repo dillon-zheng/card-bill-assistant \
  --signer-workflow dillon-zheng/card-bill-assistant/.github/workflows/container-release.yml
```

GitHub/GHCR 权限和包可见性独立于源码仓库；若包不可匿名读取，需要正确的读取权限。不要把 GitHub Token 写入 Compose 或提交到仓库。

## 待批准部署时的镜像选择

两套 Compose 都支持完整镜像引用优先级：

```dotenv
APP_IMAGE=ghcr.io/dillon-zheng/card-bill-assistant@sha256:<已经验证的摘要>
```

`APP_IMAGE` 非空时覆盖 `APP_VERSION`。留空才使用本 fork 的 `APP_VERSION` 标签（默认 `main`），不是旧上游镜像。`main` 可变，只用于定位构建结果，真实数据部署应固定 digest。

当前默认绑定本机地址并要求 HTTPS Cookie；没有配置同机反向代理时，不会自动变成局域网可用服务。不得为通过检查而擅自开放公网、关闭 HTTPS、重置数据库或覆盖原 `.env`。
