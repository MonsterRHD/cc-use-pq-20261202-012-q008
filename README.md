# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
npm run demo:retention
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。

## 保留周期、外部归档与原始材料释放

已封窗观测试段的原始来件（每帧的规范签名信封，存于 `packets.envelope`）长期占用空间。保留周期只是管理员配置的**最短**保留时长：到达期限仅使材料成为候选，**不自动删除任何记录**；释放必须经过“申请—审核—执行”手续，且只针对点名的具体帧。`npm run demo:retention` 用合成时段走完整验收：首批申请因该时段仍有待复核异常被拒且不删材料，异常经 `review-anomaly` 结清后同一申请再次办理成功，随后用历史回执区分三种证据层级，并通过真实回环 HTTP 接收保护新时段收件。

- `retention-config` 接收 `periodSeconds`（0 至 10 年的安全整数），以该时段 `lane-sealed` 事件时刻为起点设置可管理周期；`retention-policy` 查询周期与中心时刻。
- `retention-candidates` 列出仍持有原始信封的帧，逐条给出封窗状态、到期时刻、该时段未结异常、已发布报告实际依赖与归档可读性。`release-assessment` 可按 `{number}` 申请号或 `{items:[{assignment,seq}]}` 即时重算同一组审核依据。
- `archive-materials` 接收 `{archive, reason?, items:[{assignment,seq}]}`，把点名帧的完整签名信封写入账本之外的私有归档包（规范 JSON、0600、目标不得已存在）。写入后立即从磁盘重读，逐帧重算摘要并用采集端登记材料重新验签，全部通过后才生成中心 HMAC 签章的归档证明，登记 `material_archives` 并追加 `material-archived` 事件。外部归档只有在这种内容真实核对之后才算作后续复核依据。
- `release-request` 接收 `{reason, items}` 建立 `pending` 申请；`release-review` 接收 `{number, decision:'approve'|'reject', note?}`。批准时在同一事务内重新评估全部依据：时段未封窗、保留周期未到、该时段存在未结异常、帧仍处于暂存、或被任一已发布报告（含被修订取代与已撤下的历史版本）按摘要实际引用却没有“文件可读且证明签章有效”的归档覆盖，都会以 `release_blocked` 拒绝，并在 `details.assessment` 中返回逐条原因；拒绝不改变任何材料。
- 条件齐备后批准才将对应 `packets.envelope` 置空，写入 `released_at` 与 `release_request`，并逐帧追加 `material-released` 事件。帧锚点（时段、序号、摘要、前序包摘要、状态、接收时刻）、不可变事件链、中心接收回执与物化观测表全部保留；同一连续链上未入选的帧及其序号解释不被破坏。`inspect` 新增保留治理核对：释放投影与申请状态一致、批准申请的报告依赖必有有效归档证明、归档证明签章与条目绑定有效、不存在无手续的空信封。
- `release-list`、`release-view`（按申请号）、`material-archives`（分页列表）与 `material-archive`（按归档证明号返回含签章证明的完整记录）供审计人员检查手续与证明。
- `material-state` 接收 `{assignment,seq,archivePath?}` 返回单帧当前证据层级；`checkpoint-verify` 接收 `{receipt, archivePath?}`（也可直接传入采集侧持有的历史回执 `{value,proof}`）按同一截点核查：`original`（在档原件可重新验签并独立复算旧值）、`archive`（登记归档或审计当场提交的外部归档经内容核对可读）、`commitment-only`（仅剩帧锚点、`receipts` 记录与 `receipt-issued` 事件承诺）。归档缺失、不可读或内容被篡改时降级为 `commitment-only`，此时明确 `independentRecomputation:false`，不得宣称旧值仍可独立复算；但回执 Ed25519 签章、回执落库记录、事件签发承诺与截点水位仍可核，“已签中心收到过哪些帧”的事实不受影响。
- 本手续的原始来件归档与 `freeze` 的整库私有快照用途不同：前者只含点名帧信封与归档证明，可交独立归档介质并按路径重读核对；后者含全部内部数据与登记材料，仅提供给系统管理员。

 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
