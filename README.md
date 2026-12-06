# 裁衣门店工作台

给按件定制衣服的门店跟进量体、用料、预约、制作、收款和交付。以毫米存量体值和卷料长度，以分计金额，以 Unix 秒计预约和收款时间。示例员工均为虚构身份，订单数据使用本地数据库。

使用 Node.js 22.16 至 22.x。按锁文件准备依赖后运行：

```sh
npm run build
npm start
npm test
npm run acceptance
```

默认 `127.0.0.1:4000`，数据库在 `var/atelier.sqlite`。可用 `ATELIER_DB`、`ATELIER_STAFF`、`HOST`、`PORT` 指定存档、人员名录、地址及端口。值守通过 `ATELIER_KEYS` 配置每位员工独立的随机密钥，提交 `X-Atelier-Actor` 和 `Authorization: Bearer <密钥>`。只有健康与工作台修订查询无需身份。公网部署时由接入层提供 TLS。

## 办理路径

向 `POST /v1/commands` 发送 `{request,expected,action,body}`。从 `GET /health` 取当前修订作为 expected，使用同一人员和完全相同的请求重试可读回旧回执。修改请求后使用新编号。门店和岗位由服务端人员名录决定。

- `room-add`、`shift-add` 建立试身间和班次。 `visit-book` 提交订单、用途、房间、承办人、起止和是否要求无障碍。改期同时给出当前预约 revision。`visit-arrive` 和 `visit-close` 办理真实到店、结束和未到。
- 一组两位及以上顾客的关联试身用 `group-create` 建立：先各自用 `visit-book` 下独立试身预约（每人仍可独立 `visit-arrive`、`visit-close` 取消或记未到），再把预约编号放进成员 `visit`，并声明若干环节 `segments`。`kind:'solo'` 为只涉及一位成员、可先办理的单独环节（如甲先试上衣）；`kind:'joint'` 为必须多人在场的共同环节（如一起看外套搭配）。每个环节给出参与成员、对应衣件 `garments:[{order,garment}]`、房间、量体师和起止，并以一张参与成员的预约 `visit` 作为同一块资源锚点（资源须与该预约一致）；共同环节的 `accessible` 由参与成员的无障碍需求自动取或。建组与改期都走统一时段核对：无障碍房、班次、房态与时长、版型准备时长、承诺时间，以及全部在办预约和其他关联环节的 `bay-conflict/person-conflict/access` 等问题；任何失败整体回滚，不会挤占后续已确认预约，也不会把未约定延时强加给下一组。
- `group-move`（带组 `revision`）改变某个环节的房间/人员/时间，用于先接待先到者或重排共同环节；仍 `booked` 的锚点预约会同步改块并递增修订，已 `checked-in` 的锚点拒绝直接改期。`group-join` 用于超时/取消的顾客迟来：旧预约保留为 `missed/cancelled` 事实，提交新预约号与新房间时段，组内只重排该成员参与的目标环节，并自动通过 `visit-book` 同款核对插入一张全新独立预约，随后照常 `visit-arrive`。`group-segment-cancel` 只取消指定环节；`group-segment-finish` 要求环节内每件衣件都有带 `group/segment` 标记的真实 `fitting` 记录才可办结，组状态随之在 `planned/partial/completed/cancelled` 间流转。
- 登记试身时可在 `fitting` 命令体附带 `group` 与 `segment`：单独环节仍用本人已到店预约 `slot`；共同环节可使用环节锚点预约 `slot`，但衣件和成员范围由关联组校验。部分完成时，已单独试过的衣件照常 `finish-issue`、`ticket-start/done` 接续后工；`GET /v1/groups/<id>` 返回每位成员的预约状态、每个环节的逐件试身达成情况、`missingGarments/absentMembers/status` 以及汇总的 `missingJoint`（仍缺共同环节的衣件清单）；`GET /v1/groups/<id>/slots?segment=<环节>&from=<秒>&until=<秒>&length=<分钟>` 枚举该环节可行的房间与人员（含无障碍与全部占用核对）。订单 `production` 视图的每件衣件另带 `groupSegment` 标记。完整两幕验证见 `tests/group-fitting.test.ts`：一人已试、另一人超时、下一组无空档的拒改与回滚，以及迟来人在新无障碍房经新预约加入并办结。
- `order-open` 受理顾客和交付方式。 `measure` 写独立量体版本，单位可为整数厘米或毫米。 `pattern-add` 配置版型系列、尺寸范围、面料部件和工费。 `roll-add` 登记布卷，可用 `roll-defect` 和 `roll-hold` 反映实物变化。
- `quote-offer` 引用量体和版型，预留指定期限内的连续布段。确认用 `quote-accept`，此后旧尺寸和定价留存。已过期的留料不会阻挡新报价，`quote-expire` 可正式关闭旧候选。
- `payment` 与 `refund` 记实际收付款，凭单代表现场已发生的账务。落剪用 `cut` 按衣件核对实物，随后使用 `ticket-start` 和 `ticket-done`。试穿结果可产生修整票。完成规定次数并通过后才能发收尾票，另岗质验可驳回特定部位。
- `intervention-open` 登记损坏、尺寸争议或制作中断，限制受影响衣件的相应操作。获授权的另一人用 `intervention-close` 解除。
- `release` 生成实体交付凭单，需要衣件全数通过质验且结清款项。门店取衣还须实际到店，配送则登记接手凭单。取消只用于未裁剪且已经退清的订单。

## 查询

- `GET /v1/orders/<订单>/summary|quotes|production|cloth|interventions|collection|money|history`
- `GET /v1/groups/<组>` 与 `GET /v1/groups/<组>/slots?segment=<环节>&from=<秒>&until=<秒>&length=<分钟>`（`GET /v1/groups?location=<门店>` 列组）
- `GET /v1/orders/<订单>/slots?type=measure&from=<秒>&until=<秒>&length=<分钟>&accessible=0`
- `GET /v1/stock/<门店>` 与 `GET /v1/cloth-lots/<门店>?shade=<色批>`
- `GET /v1/measurements/<顾客>` 与 `GET /v1/patterns/<系列>`
- `GET /v1/desk/<门店>?until=<秒>` 与 `GET /v1/workroom/<门店>?until=<秒>`
- `GET /v1/turnover/<门店>?from=<秒>&until=<秒>` 与 `GET /v1/utilisation/<门店>?from=<秒>&until=<秒>`

订单历史采用递增游标，`after` 为上次结果的 cursor。实际交付逾期仍可办理，交付回执记录延误。更多完整请求可参见 `tests/acceptance.ts` 与其调用的辅助代码。