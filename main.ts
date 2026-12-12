// Pump.fun paper sprint bot: filtered launch sniper with asymmetric exits.
//
// Every coin is watched from its CreateEvent. In its first slots the bot reads the opening
// tape: a launch bundled by many wallets in its first slot is usually a cluster waiting to
// dump, and a creator who has already sold is a hard skip. Passing launches get one small
// buy, a fast take-profit, a tight stop, a short maximum hold, and an immediate exit if
// the creator sells while held. Small stakes across many coins keep drawdown contained
// while the right tail pays for the losers. Pure function of the batch stream.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MAX_AGE = 3; // slots since create for a first buy
const STAKE_SOL = 0.12;
const MIN_BUY_SOL = 0.005;
const MIN_RQ_SOL = 4;
const MAX_RQ_SOL = 30;
const MAX_BUYERS = 2; // distinct non-creator buyers seen before entry
const MAX_DEV_BUY_SOL = 2.5;
const TAKE_PROFIT = 0.15;
const STOP_LOSS = 0.18;
const MAX_HOLD = 25; // slots
const MAX_MAIN = 5;

interface Coin {
  creator: string;
  createSlot: number;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  decided: boolean;
  entrySlot: number;
}

const coins = new Map<Pubkey, Coin>();
const tradedCoins = new Set<Pubkey>();
let firstSlot = -1;

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { creator: '', createSlot: -1, devBuy: 0, devSold: false, buyers: new Set(), decided: false, entrySlot: -1 };
    coins.set(mint, c);
  }
  return c;
}

// Approximate SOL received selling `tokens` into the curve, before fees.
function liquidation(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const virtualQuote = Number(c.virtual_quote_reserves);
  const virtualToken = Number(c.virtual_token_reserves);
  return (virtualQuote * Number(tokens)) / (virtualToken + Number(tokens));
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) tradedCoins.add(f.mint);
  }
  // Guardrail pacing: relax the reserve floor late if distinct coins lag the 20-coin bar.
  const elapsed = slot - firstSlot;
  let minRq = MIN_RQ_SOL;
  if (elapsed > 45000 && tradedCoins.size < 20) minRq = 0.3;
  else if (elapsed > 30000 && tradedCoins.size < 14) minRq = 1;
  else if (elapsed > 15000 && tradedCoins.size < 8) minRq = 2;
  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        if (e.user === c.creator) c.devBuy += sol;
        else c.buyers.add(e.user);
      } else if (e.user === c.creator) {
        c.devSold = true;
      }
    }
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports());
  let free = Number(state.freeCashLamports());
  const pendingSell = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint); else pendingBuy.add(p.order.mint);
  }

  // Exits: take profit, stop loss, creator sale, or time limit.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders || pendingSell.has(mint)) continue;
    const c = coin(mint);
    const cost = Number(pos.cost_lamports);
    const value = liquidation(state, mint, pos.token_amount);
    const exit = c.devSold
      || (cost > 0 && value >= cost * (1 + TAKE_PROFIT))
      || (cost > 0 && value <= cost * (1 - STOP_LOSS))
      || (c.entrySlot >= 0 && slot - c.entrySlot > MAX_HOLD);
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      c.decided = true;
      free -= tx;
    }
  }

  // Entries: fresh launches that pass the rug filter, in batch order.
  let open = state.committedPositionCount();
  for (const e of batch.events) {
    if (orders.length >= maxOrders || open >= MAX_MAIN) break;
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    const mint = e.mint;
    const c = coin(mint);
    if (c.decided || state.positions.has(mint) || pendingBuy.has(mint)) continue;
    if (c.createSlot < 0 || slot - c.createSlot > MAX_AGE) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const rq = Number(curve.real_quote_reserves) / SOL;
    if (rq < minRq) continue; // may still qualify on a later batch within MAX_AGE
    c.decided = true;
    if (rq > MAX_RQ_SOL || c.devSold || c.buyers.size > MAX_BUYERS || c.devBuy > MAX_DEV_BUY_SOL) continue;
    const amount = Math.min(STAKE_SOL * SOL, Number(state.maxBuyLamports(mint)));
    if (amount < MIN_BUY_SOL * SOL || free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 10000 });
    c.entrySlot = slot;
    open++;
    free -= amount + tx;
  }

  return orders;
}

await runBot({ onBatch });
