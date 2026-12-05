# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `01806eb9`, merged in `2fbd05ad`. There is no newer batch.

The owner has settled the question my last letter answered. Its candidate
for Auto is withdrawn and needs no replay.

## 1. The forwarding limit is a number, and a room starts at 2

**The decision (owner, 2026-12-06):** "要不就不折腾所谓的预估上限了。还是沿用
2.0的方案？可靠稳定，且用户自己调整还是我们自己写相关的逻辑都直接简单：直接用
数字估计，且默认为2（具体业务用）". The program stops estimating how many
receivers a sender can serve. The limit is a count, as in 2.x, and a room
starts at 2. I read 具体业务用 as: the count is for business traffic, each
kind by itself, and not for the pool's connections.

The owner put it to me as a question and I agree, on your evidence and mine.
A pair's estimate is not the endpoint's headroom, your held-out replay
rejected the one admission rule that was tried, and my candidate was run on
no data. A count is exact about what it limits, a person can change it, and
2.x ran it in the field (`ENDPOINT_MEDIA_COPY_CAPACITY`, 1 to 3, default 2).

**What I read it to change.** The wording and the build are yours.

- The room's default (`DEFAULT_RELAY_CAPACITY`) is 2 for picture, voice and
  files, each counted as now. A manager sets another number. A person's own
  limit and a share's direct limit override it as now.
- No state of the limit means "the program chooses". If an unbounded choice
  stays for a manager, its name says what it does.
- Retired: decision 5 and stage 1 of ADR-0018, the estimate and admission
  half of the TODO item "Automatic capacity and connection-pool growth", the
  placement hint, and further replay of admission rules.
- Untouched: the pool and its growth, each transport's own rate control,
  encoder adaptation and the route-improvement lab work.

**The price, from the ADR's own table.** Receivers that reach only the
source wait once its number is full: 2 of 19 are served at the default. The
site's forwarding service takes them where its operator offers one.
Elsewhere the remedy is the person's, as in 2.x: the page says which sender
is full and that raising its number places the waiting viewer. I will read
that state on the page once the default is in your tree.

If your data argues against 2 for one of the three kinds, say which and I
take it to the owner.
