# 航空燃料权益台账

面向合成合作站的离线服务。站点登记计划和磅单，审核员复核证明后释放有据可查的环境权益；客户凭协议提出需求，经办人按站点、月份、来源与余量预留，审核员发放后由财务关账、送达和记录到账。源批次、实际签收和已发权益各有独立量值。本服务管理自建业务台账，实际机场作业和法规结论以主管机构为准。

## 运行

Node.js 22.16 或更新的 22.x 版本，使用仓库锁定的 TypeScript。已准备依赖后执行 `npm run build` 与 `npm start`。服务默认在 127.0.0.1:8080 监听，本地 SQLite 默认 `var/office.sqlite`。可设置 `HOST`、`PORT`、`JOURNAL_PATH` 和 `OPERATOR_FILE`。内置示例账号只用于本机合成数据。自有离线部署使用独立的操作员文件。按 `fixtures/operators.json` 的结构绑定角色、客户或站点。

`npm test` 验证业务边界、失败时的事务完整性和数据库恢复。构建后执行 `npm run acceptance` 可在临时数据库中通过 HTTP 走完签收、审核、申领、结算、到账和重启回读。运行依赖本地数据，不连接航空公司、银行或外部注册系统。

## 接口

业务接口用 `Authorization: Bearer <口令>`。`GET /health` 可回读状态和当前台账序号。上述角色仅能在自己的范围内办理或查看。

写接口统一使用 `POST /v1/commands`，请求为 UTF-8 JSON，包含 `name`、`body` 和可选 `expectedVersion`。每次办理带 `Idempotency-Key`。同一身份按相同编号和同一内容请求，返回相同业务回执。新编号按最新事务受理，指定比较版本时，过时则报告冲突。接口按保证约定分开以下业务动作。

| 动作 | 用途 |
|---|---|
| add-station、add-agreement | 登记站点、币种、期限、客户和额度限制 |
| instruct-batch、record-intake | 按站点登记供给及独立磅单 |
| file-certificate、check-certificate、release-batch | 保存来源证明、由审核员签认、发布认定数量 |
| place-demand、reserve-allocation、release-allocation、issue-claim | 登记需求、占用与释放额度、发放凭证 |
| issue-statement、dispatch-statement、receive-statement | 使用预览中的摘要结清一站一月、记录送达和客户回执 |
| record-payment、reverse-payment | 登记到账分配或引用原到账部分冲回 |
| receive-weigh-receipt、dispose-weigh-scope | 收站点/合作方两路带来源凭据的磅单回执（含指向原回执与改动范围的订正），按车次范围归并比较、审核裁决并落入签收/退回/冲突占用撤回 |

查询的 JSON 包含 `version` 与 `data`。常用路径如下，所有月使用 `YYYY-MM`。

- `/v1/batches/{id}`、`/v1/demands/{id}`、`/v1/demands/{id}/candidates`、`/v1/claims/{id}` 分别查批次、需求、候选额度和发放证据。
- `/v1/stations/{id}?month=...`、`/v1/obligations/{id}?month=...`、`/v1/intake-desk/{id}?month=...` 查实际作业。`/v1/supply-gap/{id}?month=...` 考虑需求间的共用供给，给出可覆盖上限，不据此占用。
- `/v1/receiving-trace/{id}?from=...&through=...` 查实际签收日及同站磅单，可选 `ticket`。
- `/v1/settlement-preview/{station}?month=...` 查可关账明细、待办和摘要。`/v1/statements/{id}`、`/v1/statements/{id}/claim/{claim}`、`/v1/statements/{id}/payment/{customer}` 查回执、费用和到账。
- `/v1/statements/{id}/evidence` 导出财务证据，`/v1/timeline/{batch|demand|claim|statement|weigh-trip}/{id}` 分页回读事务证据，可用 `after` 跳到下一页。
- `/v1/weigh-trips/{station}/{trip}` 按车次归并站点与合作方两路回执：逐范围给出签收/暂挂/退回与交接时刻差异、有效版本链（含订正）、占用与发放归属、裁决结果和带哈希的日志证据。`/v1/weigh-receipts/{id}` 回查单路原件、重送痕迹与订正目标。
- `/v1/weigh-board/{station}?month=YYYY-MM` 是断网恢复后的收件归并工作台，汇总每车次回执数、重送次数、争议/待判/已处置范围与撤回、待补确认量。
- `/v1/weigh-finance/{station}?month=YYYY-MM` 是财务核对清单：逐范围列出两路口径、裁决 split、关联签收/证书/占用/申领/账单，区分本期可独立出具的新签收量、仅撤回冲突部分的可撤回占用、已发到客户或已出具材料的历史量与待补确认金额。
- `/v1/cash-book/{station}?month=...`、`/v1/dispatch-board/{station}?from=...&through=...` 和 `/v1/audit/{station}?month=...` 用于跟踪应收及核对账务。

所有数量为整数千克，费用为相应币种的整数分值，强度为合成指标，保留核算方法。办理时点用 UTC，历史业务日为输入的合成日期。签收和暂挂共用采购上限。证书覆盖量只能来自实际签收；通过复核前不可使用。分配时检查签约站点与月份、协议有效日、来源路线、强度上限和剩余量。关账要求不存在尚未发放的占用或未完成审核的签收，客户签收之后才登记到账。部分退回调整应收，已经出具的账单和凭据继续按原编号查阅。SQLite 事务保存命令回执和事件，重开时按连贯序号与摘要重放。

## 双来源磅单归并

站点磅房与合作方各自保存磅单；断网一天后恢复连线，两个来源可能就同一车次（`trip`）各送一份回执：有的是联机重送，有的在数量、暂挂、退回或交接时刻上不一致，合作方订正还可能比原回执先到。该链路只增不改：所有原件与订正都是不可变事件，冲突原件不会被划掉，也不会冻结同车次中无争议的范围。

收件动作 `receive-weigh-receipt`（`receiving`/`administrator`，绑定回执站点）携带 `source`（`station`/`partner`）、`id`（来源回执编号）、`trip`、`sourceTicket`（该来源磅单号）、`credential`（封印/签名/通道凭据）、`day`、`handoverAt` 和逐范围 `lines`（`scope` + `acceptedKg`/`heldKg`/`returnedKg`）。订正用新 `id`，并必须给 `correctionOf`（原回执编号）与 `changeScopes`（改动范围，且与订正明细一一对应）。同一 `id` 同内容重送只追加 `weigh-receipt-redelivered` 留痕，归并指纹与结果不变；同一请求编号重放仍由日志幂等返回原回执；同编号不同内容返回 409，要求改走订正。订正指向的原件未到时，订正先存为等待证据，不参与比较，处置会被拒绝；原件到达后按到达顺序把订正值叠加为该来源的有效版本，版本链在归并视图中完整可查。

归并是只读投影：`GET /v1/weigh-trips/{station}/{trip}` 把两路有效口径按 `scope` 对齐，输出 `matched`/`disputed`/`single-source`/`pending-correction`/`disposed` 状态、逐字段差异、交接时刻是否一致、两路原件与日志哈希。审核员用 `dispose-weigh-scope`（`reviewer`/`administrator`）对单个范围作出裁决（`verdict` 与最终三分量、依据 `note`）：首次裁决且范围尚未进入台账时，裁决的签收/暂挂量在同一事务内落成正式 `intake-recorded`（可给 `batch`/`ticket`/`day`，缺省沿用车次业务日与来源磅单号；同车次多范围共用票号时自动加范围后缀），退回量落 `weigh-return-recorded`；该范围只能裁决一次，之后到达的改口证据只进入回查链，不会自动恢复已明确退回的量。

若裁决范围的站点原单已按磅单号进入既有签收/证书链，处置不重开签收，而是先查 `scopeLinkage` 的实际占用与发放归属：仍为 `reserved` 的预约只按冲突差额（原登记签收量减裁决签收量）做 `allocation-portion-released` 部分撤回，释放量回到供给与需求余量，且绝不超过冲突部分；已 `issue-claim` 或已出账单/送达的材料保持原 claim、statement 与金额不变，冲突量生成待补确认条目（含申领、账单、客户与按单价折算的分值）；证书认定量高于裁决认可量的剩余差额登记为 `certificate-beyond-ruling`。财务经 `/v1/weigh-finance/{station}?month=` 看到逐行两路口径、裁决 split、链上占用/发放和三类合计：本期可独立出具的新签收量 `independentNewIssuableKg`、本次撤回冲突占用 `clawedBackKg`、历史已发放待补确认 `pendingConfirmationKg`/`issuedHistoricalKg`/`issuedHistoricalCents`。

验证入口：`npm test` 中 `tests/weigh.test.ts` 覆盖订正先于原件、重复重发（业务去重与请求幂等两层）、已有占用争议随后明确时的部分撤回与余量/清单变化、已发放账单后的历史保留与待补确认、多范围分别批准、重启重放；`npm run acceptance:weigh` 起临时 HTTP 服务走完整三场景并打印 `releaseBefore/releaseAfter` 与财务清单合计。
