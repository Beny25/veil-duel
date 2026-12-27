# Veil Duel

**Confidential stakes, encrypted stances, one reveal.**

*Encrypted 3-Round Stakes on BNB Chain* — a confidential onchain finance
duel built with [Zama FHEVM](https://docs.zama.org) for the BNB Privacy
Hackathon (Zama track).

Two players walk into the tavern, stake the same public tier in a
confidential ERC-7984 token, then play three full rounds of
rock-paper-scissors with encrypted stances. Nobody — not the opponent,
not an observer at the next table — can see the stakes that actually
moved, the stances, the running score, or the payout. At the end, exactly
one thing is revealed: who won. The tavern takes nothing; the veil keeps
the rest.

## How it works

1. **Stake under the veil.** Both players stake the same public tier
   (demo: 1 cUSDCMock) via ERC-7984 confidential transfers. Balances,
   effective stakes, and payouts stay encrypted. The tier itself is public
   by design — equal encrypted stakes cannot be proven without revealing
   amounts, and a public tier prevents dust-stake griefing.
2. **Three encrypted rounds.** Each round, both players submit an encrypted
   stance (`euint8`: rock / paper / scissors). The contract resolves the
   round homomorphically; the score stays encrypted. There is no decryption
   mid-duel, and no early stop that could leak information.
3. **Seal.** Anyone can call `sealResult`. Only the final result handle
   (draw / A wins / B wins) becomes publicly decryptable, and the encrypted
   payouts are computed and locked *before* the result is revealed.
4. **One reveal.** The result is decrypted off-chain through the Zama
   relayer (`publicDecrypt`), then `finalizeDuel` verifies the proof
   on-chain with `FHE.checkSignatures` before trusting the cleartext, and
   pays out confidentially to both players (the loser receives an encrypted
   zero, so transaction shapes stay uniform). Finalization is one-shot:
   replaying it reverts.

Honest exits are built in, because a fair game needs a fair door: creator cancel while open, join timeout, and
stance timeout (which still goes through seal → decrypt → finalize, so
stances are never opened). If either side's effective stake falls short of
the tier, both effective stakes are refunded regardless of the result.
The contract owner can only pause new duels and transfer ownership — the
owner cannot touch stakes or payouts.

## Live on BSC testnet (chain 97)

| Item | Value |
|---|---|
| `SealedStakeDuel` contract | `0x39472d920cf991358c2cdde02785286161a6f4d4` |
| Deploy tx | `0x8c809d1a07db95d60f76afaec521d8728840b031f3b0d176b4c91781b301f498` |
| Confidential token | cUSDCMock `0xbD875FBC6048461f703691793049Da082CeF9e78` |
| Duel #1 create / join | `0x8a673fd49da61d91d7792a4aa744e25f5ebed8e633883997f6f7492a06554a24` / `0xdaa3e9a7cef5f232ed9c4403312d4ec79e0d6ae1697dbd2d547350dcac07c7e5` |
| Duel #1 seal / finalize | `0xea32758d76e8a6ea8cd035fb24b78005b35abf4798ef0d5c42904c63c662dae0` / `0x3e2886d93213c979bb03fb5411ca525a61dc01d896684f42d2b5820afb731853` |

Duels **#0 through #6** have already run end-to-end on BSC testnet with
real encrypted stakes, stances, and payouts — draws, wins, and losses
alike. Local tests: **13/13 passing**. The contract source is verified
on Sourcify with an **exact match** (creation + runtime), so judges can
audit exactly what is deployed.

> **Honest note on the token:** the official confidential token on BSC
> testnet today is **cUSDCMock**, not cUSDT — no official cUSDT wrapper
> exists there yet. The contract is token-agnostic (any ERC-7984 token via
> constructor), and the demo is labelled cUSDCMock as-is.

## Run it

Requires Node.js ≥ 22.23.4.

```bash
npm install
npm run compile
npm test          # 13/13 local tests
```

Deploy and play a full duel on BSC testnet (testnet-only wallet, funded
from the official tBNB faucet — never use a mainnet key):

```bash
cp .env.example .env   # fill in your TESTNET-ONLY values
node --env-file=.env scripts/duel-testnet.ts
```

The script deploys `SealedStakeDuel`, wraps cUSDCMock for two testnet
accounts, plays three encrypted rounds, seals, decrypts via the Zama
relayer, and finalizes on-chain.

## Web demo (premium tavern UI)

**Live demo: https://veil-duel-wheat.vercel.app/** (OG embed included,
so the link previews properly on X, Telegram, and Discord.)

The demo frontend lives in [`web/`](web/) — Vite + React, deployed to
Vercel as a static site (root directory `web`). Connect a BSC testnet
wallet, faucet-wrap 10 cUSDCMock in one click, peek your own encrypted
balance with the eye button (`userDecrypt` permit — BscScan only ever
sees ciphertext), create or join a duel, submit encrypted stances with
an honest Encrypting → Submitting → Sealed progress, then seal →
`publicDecrypt` → finalize.

Judge-facing details, because a demo should prove itself:

- **Proof follows the duel you open.** The "Verified on-chain" modal
  reads the contract's events for that duel id straight from the chain,
  so opening `?duel=5` from any browser shows every transaction of duel
  #5 — including the keeper's — with BscScan links. Nothing depends on
  the browser that played it.
- **Shareable duel links.** `?duel=<id>` loads that duel directly and
  survives refresh; typing a new id updates the URL. A duel that does
  not exist says "Duel not found" instead of offering buttons that
  would revert, and a round past its deadline shows "Deadline Passed"
  instead of a stance picker that would fail.
- **Balance re-hides itself.** After a stake locks (and after faucet,
  finalize, or cancel), the header balance returns to `••••` — an
  opened balance never sits on screen stale. Click the eye to peek
  again; the blur-to-sharp decrypt is the money shot.
- **Arcade soul, tavern skin.** Light CSS animations (veil breathing
  while you wait, stance sealing in, gold sheen on the Verified pill),
  an announcer that calls *"You pick Strike!"* when you choose, and a
  Street-Fighter-style **YOU WIN / YOU LOSE / DRAW** popup at the final
  reveal — the deciding moment gets the biggest stage. Mute toggle in
  the arena corner; `prefers-reduced-motion` is respected.
- **COOP/COEP headers** (`vercel.json`) make the page cross-origin
  isolated, opening the door to multi-threaded FHEVM WASM.

```bash
cd web
npm install
npm run build   # production build
npm run dev     # local dev
```

## The keeper is always at the bar

A keeper bot watches the contract around the clock. Create a duel and
the keeper's testnet wallet ("Tester") auto-accepts within about a
minute, stakes the same tier, plays all three rounds with **random
stances** — it cannot see yours, they are ciphertext — then seals and
finalizes. Judges never wait for an opponent, and nobody's stance is
ever opened: win or lose, you never learn what the other side picked.
That is the point of the veil.

- **Demo video:** https://youtu.be/5035shqN-0Y — *Veil Duel Demo —
  Only the Winner Is Revealed | BNB Chain x Zama FHEVM*
- **X thread:** https://x.com/Alidepok1/status/2137207264746323996

## Docs

- [`docs/DUEL-DESIGN.md`](docs/DUEL-DESIGN.md) — state machine, payout and
  timeout design
- [`docs/DUEL-REPORT.md`](docs/DUEL-REPORT.md) — build + on-chain evidence
- [`docs/STAGE0-REPORT.md`](docs/STAGE0-REPORT.md) — platform verification
  (public decryption pattern, BSC testnet support)

Built on the official
[zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template)
(`@fhevm/solidity` 0.14.9).

---

Big dreams, small balance, heavy creativity.
Humble in words, serious in code.

- GitHub: [@Beny25](https://github.com/Beny25)
- X: [@Alidepok1](https://x.com/Alidepok1)
