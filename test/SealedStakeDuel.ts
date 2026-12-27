import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

void describe('SealedStakeDuel (full game)', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [alice, bob, owner] = await viem.getWalletClients();

  async function increaseTime(seconds: number) {
    await connection.provider.request({ method: 'evm_increaseTime', params: [seconds] });
    await connection.provider.request({ method: 'evm_mine', params: [] });
  }

  async function setup(mintA = 1000n, mintB = 1000n) {
    const token = await viem.deployContract('MockConfidentialToken');
    const duel = await viem.deployContract('SealedStakeDuel', [token.address, owner.account.address]);
    const tokenAs = async (wallet: typeof alice) =>
      viem.getContractAt('MockConfidentialToken', token.address, { client: { wallet } });
    const duelAs = async (wallet: typeof alice) =>
      viem.getContractAt('SealedStakeDuel', duel.address, { client: { wallet } });

    for (const [wallet, amount] of [
      [alice, mintA],
      [bob, mintB],
    ] as const) {
      if (amount === 0n) continue;
      const enc = await fhevm.helpers.encryptUint64({
        value: amount,
        contractAddress: token.address,
        userAddress: wallet.account.address,
      });
      await (await tokenAs(wallet)).write.mint([enc.externalEuint64, enc.inputProof]);
      const until = Math.floor(Date.now() / 1000) + 86400;
      await (await tokenAs(wallet)).write.setOperator([duel.address, until]);
    }

    const encStake = () =>
      fhevm.helpers.encryptUint64({
        value: 100n,
        contractAddress: token.address,
        userAddress: duel.address, // bound to (token, duel): token sees duel as msg.sender
      });
    const balanceOf = async (wallet: typeof alice) =>
      fhevm.helpers.decryptUint64({
        euint64: await token.read.confidentialBalanceOf([wallet.account.address]),
        contractAddress: token.address,
        userAddress: wallet.account.address,
      });
    const playRound = async (id: bigint, stanceA: number, stanceB: number) => {
      const encA = await fhevm.helpers.encryptUint8({
        value: stanceA,
        contractAddress: duel.address,
        userAddress: alice.account.address,
      });
      await (await duelAs(alice)).write.submitStance([id, encA.externalEuint8, encA.inputProof]);
      const encB = await fhevm.helpers.encryptUint8({
        value: stanceB,
        contractAddress: duel.address,
        userAddress: bob.account.address,
      });
      await (await duelAs(bob)).write.submitStance([id, encB.externalEuint8, encB.inputProof]);
    };
    const createAndJoin = async () => {
      const s1 = await encStake();
      await duel.write.createDuel([100n, s1.externalEuint64, s1.inputProof, 3600n, 3600n]);
      const id = (await duel.read.duelCount()) - 1n;
      const s2 = await encStake();
      await (await duelAs(bob)).write.joinDuel([id, s2.externalEuint64, s2.inputProof]);
      return id;
    };
    const sealDecryptFinalize = async (id: bigint) => {
      await duel.write.sealResult([id]);
      const handle = await duel.read.resultHandle([id]);
      const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
      const clear = Number(res.clearValues[0].value as bigint);
      await duel.write.finalizeDuel([id, clear, res.checkSignaturesArgs.decryptionProof]);
      return { clear, proof: res.checkSignaturesArgs.decryptionProof };
    };

    return { token, duel, tokenAs, duelAs, encStake, balanceOf, playRound, createAndJoin, sealDecryptFinalize };
  }

  void it('full 3-round duel: A wins 2-1, pot paid encrypted, anti-replay', async function () {
    const { duel, balanceOf, playRound, createAndJoin, sealDecryptFinalize } = await setup();
    const id = await createAndJoin();
    assert.equal(await balanceOf(alice), 900n);
    assert.equal(await balanceOf(bob), 900n);

    // R1: Rock vs Scissors (A), R2: Rock vs Paper (B), R3: Paper vs Rock (A)
    await playRound(id, 0, 2);
    await playRound(id, 0, 1);

    // Stances must NOT be publicly decryptable mid-duel.
    const stanceHandle = await duel.read.stanceHandle([id, 0, true]);
    await assert.rejects(async () => {
      await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [stanceHandle] });
    });

    await playRound(id, 1, 0);
    const { clear, proof } = await sealDecryptFinalize(id);
    assert.equal(clear, 1);
    assert.equal(await balanceOf(alice), 1100n);
    assert.equal(await balanceOf(bob), 900n);

    // Anti-replay: second finalize reverts.
    await assert.rejects(async () => {
      await duel.write.finalizeDuel([id, clear, proof]);
    });
  });

  void it('draw duel refunds both stakes; forged cleartext rejected first', async function () {
    const { duel, balanceOf, playRound, createAndJoin } = await setup();
    const id = await createAndJoin();
    await playRound(id, 0, 2); // A
    await playRound(id, 0, 1); // B
    await playRound(id, 2, 2); // tie -> 1-1 draw

    await duel.write.sealResult([id]);
    const handle = await duel.read.resultHandle([id]);
    const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
    assert.equal(Number(res.clearValues[0].value as bigint), 0);

    // Forged cleartext (claim A won) with the draw proof must revert.
    await assert.rejects(async () => {
      await duel.write.finalizeDuel([id, 1, res.checkSignaturesArgs.decryptionProof]);
    });

    await duel.write.finalizeDuel([id, 0, res.checkSignaturesArgs.decryptionProof]);
    assert.equal(await balanceOf(alice), 1000n);
    assert.equal(await balanceOf(bob), 1000n);
  });

  void it('short stake (capped transfer) refunds effective stakes despite outcome', async function () {
    // Bob only has 50 but the tier is 100: ERC-7984 caps his transfer to 0.
    const { balanceOf, playRound, createAndJoin, sealDecryptFinalize } = await setup(1000n, 50n);
    const id = await createAndJoin();
    await playRound(id, 0, 2);
    await playRound(id, 1, 0);
    await playRound(id, 2, 1); // A sweeps 3-0
    const { clear } = await sealDecryptFinalize(id);
    assert.equal(clear, 1);
    // No pot: both effective stakes refunded.
    assert.equal(await balanceOf(alice), 1000n);
    assert.equal(await balanceOf(bob), 50n);
  });

  void it('invalid stance (>2) loses the round, encrypted', async function () {
    const { balanceOf, playRound, createAndJoin, sealDecryptFinalize } = await setup();
    const id = await createAndJoin();
    await playRound(id, 7, 0); // A invalid -> B
    await playRound(id, 0, 2); // A
    await playRound(id, 1, 0); // A -> A wins 2-1
    const { clear } = await sealDecryptFinalize(id);
    assert.equal(clear, 1);
    assert.equal(await balanceOf(alice), 1100n);
  });

  void it('join timeout and cancel refund the creator', async function () {
    const { duel, duelAs, encStake, balanceOf } = await setup();
    const s1 = await encStake();
    await duel.write.createDuel([100n, s1.externalEuint64, s1.inputProof, 60n, 3600n]);
    const id1 = (await duel.read.duelCount()) - 1n;
    assert.equal(await balanceOf(alice), 900n);
    await increaseTime(120);
    await (await duelAs(bob)).write.claimJoinTimeout([id1]); // permissionless
    assert.equal(await balanceOf(alice), 1000n);

    const s2 = await encStake();
    await duel.write.createDuel([100n, s2.externalEuint64, s2.inputProof, 3600n, 3600n]);
    const id2 = (await duel.read.duelCount()) - 1n;
    await duel.write.cancelDuel([id2]);
    assert.equal(await balanceOf(alice), 1000n);
  });

  void it('stance timeout: submitter wins via seal/finalize, pot paid', async function () {
    const { duel, duelAs, balanceOf, createAndJoin } = await setup();
    const id = await createAndJoin();
    const encA = await fhevm.helpers.encryptUint8({
      value: 0,
      contractAddress: duel.address,
      userAddress: alice.account.address,
    });
    await duel.write.submitStance([id, encA.externalEuint8, encA.inputProof]);
    await increaseTime(3700);
    await (await duelAs(owner)).write.claimStanceTimeout([id]); // permissionless

    const handle = await duel.read.resultHandle([id]);
    const res = await fhevm.client.decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
    assert.equal(Number(res.clearValues[0].value as bigint), 1);
    await duel.write.finalizeDuel([id, 1, res.checkSignaturesArgs.decryptionProof]);
    assert.equal(await balanceOf(alice), 1100n);
    assert.equal(await balanceOf(bob), 900n);
  });

  void it('owner (not deployer) controls pause; paused blocks createDuel', async function () {
    const { duel, duelAs, encStake } = await setup();
    assert.equal((await duel.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
    await assert.rejects(async () => {
      await duel.write.setPaused([true]); // alice is deployer here, not owner
    });
    await (await duelAs(owner)).write.setPaused([true]);
    const s = await encStake();
    await assert.rejects(async () => {
      await duel.write.createDuel([100n, s.externalEuint64, s.inputProof, 3600n, 3600n]);
    });
  });
});
