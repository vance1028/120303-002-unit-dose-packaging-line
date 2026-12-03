# 单剂量包装工位的标签与实物对账

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`inputs.json` 中工单 `jobs` 给出 `lot` 与 `sku`。`print` 设备记录打印意图得到的应答，只能证明印字头收下请求。`scan` 有 `run`、位置 `tick` 和可空的 `label`，`run` 对应一次计数周期。`anchors` 是班长找到的卷号与物理定位标定点，`from` 为定位到的卷上位置。`bins` 来自分流器的落盒记录，设备可单独重启。`inspection` 中 `witness` 是实物复验凭据；同一控制器序号只在一个 `run` 内有意义。原始消息可乱序到达，不保证每一个预分配的标签都有扫描。
扫码器每过一个封包位递增一次同一周期的 `tick`，`from` 标定该 `tick` 对应的卷上槽位。校准只对同一周期中已确认连续走带的段有效。工单 `changes` 记录实际换批位置。`bins.path` 为通过位或隔离位，隔离见证可独立补交。

印字头、相机/扫码器、分流器与收卷终端分别独立重启。送印标签以后，`buffered` 不证明已打印，也不保证取消前可清空。`spoolWire` 中 `lastSerial` 为设备确认已装入缓存的最后序号，换卷来件带 `fromSlot`。 `cartonWire` 记录收卷员按取到的封签分拣，`send` 代表实物已出站，`cut` 只是分成两箱，`seen` 是实物扫码。只有分箱后的实际扫码可证明受牵连标签位置。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json scan

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

## 本地终端通讯

设备替身监听本机回环地址。可在不同终端分别运行，端口 0 时输出系统分配的端口。

    node tools/fixture-peer.mjs inputs.json

通讯使用 TCP，一行一个 UTF-8 JSON 对象。来件流可按记录偏移读取，相同偏移重复读取得到相同记录。发给替身的请求包含 `op`、`stream`、`offset`、`limit`。读取用 `op=poll`，`offset` 从 0 开始，`limit` 是本次最大记录数。设备逐行返回 `kind=input`、`stream`、`offset` 与原 `record`。一页最后以 `kind=end` 返回 `next` 与 `complete`。偏移只是传输位置，各现场设备的消息身份以资料字段为准。

发出控制或办理送达命令时使用 `op=command`，附请求 `id` 与业务 `data`。终端把收到的原命令写到标准输出，并回复同一 `id` 的 `kind=transport-ack`。该收讫回执仅表示终端收到字节。业务状态、动作结果或实物证明仍以对应现场来件为准。

可把不同时间到达的记录放在一个文件的不同数据流中，也可为各设备进程提供不同资料文件。替身只交换所给来件，不推导设备动作或业务结果。基线测试会启动本机 TCP 及 HTTP。

## 工位对账服务

本仓库在 `src/`、`bin/` 提供一个可直接接在本地工位模拟器上的对账服务。它只处理合成标识，范围截至包装放行，不计算剂量。设备动作仍由现有印字、扫码、分流和收卷终端执行。

### 启动

    node bin/workstation.mjs serve --port 0 --ledger ./ledger.jsonl \
      --terminal 9001:scan --terminal 9002:print --terminal 9003:cartonWire

`--terminal` 可重复（也可用逗号分隔 `port:stream`）把现场终端常驻接入；服务启动后即持续收新消息，逐包判定，不等整天的表单到齐。`feed` 用于一次性重放资料文件：

    node bin/workstation.mjs feed inputs.json
    node bin/workstation.mjs poll 9001 scan --offset 0 --limit 50
    node bin/workstation.mjs command 9001 c-1 release --data '{"label":"LBL-10"}'

终端通讯沿用 `tools/fixture-peer.mjs` 的一行一个 JSON 协议。`transport-ack` 只表示终端收到字节，业务结果仍以后续设备来件为准。

### HTTP 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/health` | 存活与账本版本 |
| GET | `/state?label=&roll=&carton=` | 当前逐包投影、边界段与可补打空位 |
| GET | `/labels/:label` | 患者药包标签的可用性 |
| GET | `/labels/:label/proof` | 批次证明（逐包证据链） |
| GET | `/cartons/:id` | 收卷站按箱对账 |
| GET | `/slots` | 当前可补打空位 |
| GET | `/events?since=` | 从账本偏移读取事实 |
| POST | `/streams/:stream` | 设备来件 `{record}` 或 `{records:[]}` |
| POST | `/ingest` | 设备来件 `{stream, record}`（与联调发送端格式一致） |
| POST | `/commands` | 班长办理命令 |
| POST | `/cartons/:id/receipt` | 收卷站接收回执 |

### 判定规则

服务把每条到达的设备和办理记录按顺序写入追加账本，投影在每次读取时**重算**。因此乱序、重连、重复投递都不会改变最终判定；带业务 id 的流若同 id 异内容会以 `409 conflicting-fact` 拒绝，不静默覆盖。

- **位置。** 扫码只在同一 `run`、同一走带段内、借助锚点定位。多组锚点给出不同槽位时记为 `position-boundary`，整个可能范围隔离，不四舍五入。控制器/电源重启后计数不可信的范围（`powerWire`、`controllerWire`）按卷号与槽位范围隔离。
- **批次。** 按 `changes`（含班长 `changeover`）在卷上切段。槽位必须落在该工单段内，且印字意图属于同一工单，否则 `lot-mismatch`。换批前的旧药包不会被赋予新批号。
- **同一标签多只实物。** 每条扫码/落盒建立独立实体。复验 `destroyed`/`absent` 只解除它对应的那一只；同标签仍有其他实体时是 `duplicate-label`。收到后一条正确扫码不会抹去先前的归属冲突。
- **复验。** 位置/封签证据可解除对应槽位。标签已由复验确认在隔离盒中处置后，迟到的旧扫描只会得到 `disposed-label-rescan`，不会把标签重新变为可用。
- **补打。** 只允许在 `blank-scan` 等有把握的空位补打；已分配给任何实体（含无法定位的标签）的槽位拒绝。已分配给未查明实体的标签不能重复使用。生效的补打单会使被替代的印字意图失效，旧印字结果不再代表同一打印意图，直到新的打印确认到达。
- **取消打印。** `spoolWire` 中取消前已装入的标签段，在下一次对齐/收卷/新缓存之前作为 `stale-print-segment` 隔离；逐槽复验可解除。
- **放行与冻结。** 证据完整的实体自动放行，并在账本写入一条冻结当时证据的 `auto-release`。首次放行后才发现冲突时，当前状态变为 `recall`（仍在厂内）或 `downstream-isolate`（已出站/已交付），首次放行证据保留不变。
- **收卷站。** `/cartons/:id` 分开列出需实际隔离的实体、收卷站见证不存在的实体、箱内出现但已被见证销毁/不在场的 `unexplained` 实物、仍可领用的标签、其他可领用包与当前可补打空位；支持新增 `cut`、`send`、`seen`、`receipt`。
- **不按总数。** 换批、断电或位置未定的段都落到具体卷/槽位；没有任何命令用总数替代逐包去向。

### 测试

    npm test

`test/reconciliation.test.mjs` 覆盖上述每一条规则，并包含 HTTP、终端轮询与账本重开联调。
