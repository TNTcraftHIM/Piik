# 服务端部署与恢复

[English](./deployment.md) · 简体中文

首次自部署 Piik 3.0 时，从服务端启动说明选择对应的运行方式，并确认站点地址和 UDP 媒体端口。[服务端启动说明（英文）](../prototype/channel-server/README.md#run)

已有 2.x 服务时，保留其版本、配置和数据。3.0 使用独立的配置和数据目录。同机运行时，为 3.0 选择空闲的 TCP 和 UDP 端口，再配置对应的反向代理和 UDP 转发。[独立部署说明（英文）](./deployment.md#keep-2x-and-30-installations-separate)

更新已有的 3.0 服务前，查阅部署指南中的发布范围、验收和回滚流程。[服务端发布与恢复完整指南（英文）](./deployment.md)
