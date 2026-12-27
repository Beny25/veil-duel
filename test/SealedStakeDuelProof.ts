import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

void describe('SealedStakeDuelProof (Stage 0)', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [alice] = await viem.getWalletClients();

  void it('pulls an encrypted ERC-7984 stake via operator (mock token)', async function () {
    const token = await viem.deployContract('MockConfidentialToken');
    const duel = await viem.deployContract('SealedStakeDuelProof', [token.address]);

    // Mint 1000 (encrypted) to alice on the mock token.
    const mintAmt = await fhevm.helpers.encryptUint64({
      value: 1000n,
      contractAddress: token.address,
      userAddress: alice.account.address,
    });
    await token.write.mint([mintAmt.externalEuint64, mintAmt.inputProof]);

    // ERC-7984: no allowance — time-bounded operator instead.
    const until = Math.floor(Date.now() / 1000) + 3600;
    await token.write.setOperator([duel.address, until]);
    assert.equal(await token.read.isOperator([alice.account.address, duel.address]), true);

    // Duel pulls an encrypted stake of 250 via confidentialTransferFrom.
    // Encrypted input binds to (token contract, duel) because the token's
    // fromExternal sees the DUEL as msg.sender — binding to alice reverts
    // InvalidSigner (verified in this test run).
    const stake = await fhevm.helpers.encryptUint64({
      value: 250n,
      contractAddress: token.address,
      userAddress: duel.address,
    });
    await duel.write.pullStake([stake.externalEuint64, stake.inputProof]);

    const pulled = await fhevm.helpers.decryptUint64({
      euint64: await duel.read.stakePulled(),
      contractAddress: duel.address,
      userAddress: alice.account.address,
    });
    assert.equal(pulled, 250n);

    const aliceBal = await fhevm.helpers.decryptUint64({
      euint64: await token.read.confidentialBalanceOf([alice.account.address]),
      contractAddress: token.address,
      userAddress: alice.account.address,
    });
    assert.equal(aliceBal, 750n);
  });

  void it('makePubliclyDecryptable -> publicDecrypt -> finalizeDuel(checkSignatures), anti-replay', async function () {
    const token = await viem.deployContract('MockConfidentialToken');
    const duel = await viem.deployContract('SealedStakeDuelProof', [token.address]);

    // Seal winner code 1, reveal ONLY the result handle.
    const encResult = await fhevm.helpers.encryptUint8({
      value: 1,
      contractAddress: duel.address,
      userAddress: alice.account.address,
    });
    await duel.write.sealAndRevealResult([encResult.externalEuint8, encResult.inputProof]);
    assert.equal(await duel.read.revealed(), true);

    const handle = await duel.read.resultHandle();

    // Off-chain public decryption with KMS signatures (local cleartext stack).
    const res = await fhevm.client.decryptPublicValuesWithSignatures({
      encryptedValues: [handle],
    });
    const clear = res.clearValues[0];
    assert.equal(BigInt(clear.value as bigint), 1n);

    // On-chain finalize verifies signatures before trusting cleartext.
    await duel.write.finalizeDuel([1, res.checkSignaturesArgs.decryptionProof]);
    assert.equal(await duel.read.finalized(), true);
    assert.equal(await duel.read.finalResult(), 1);

    // Anti-replay: second finalize must revert.
    await assert.rejects(async () => {
      await duel.write.finalizeDuel([1, res.checkSignaturesArgs.decryptionProof]);
    });
  });

  void it('finalizeDuel rejects a forged cleartext', async function () {
    const token = await viem.deployContract('MockConfidentialToken');
    const duel = await viem.deployContract('SealedStakeDuelProof', [token.address]);

    const encResult = await fhevm.helpers.encryptUint8({
      value: 1,
      contractAddress: duel.address,
      userAddress: alice.account.address,
    });
    await duel.write.sealAndRevealResult([encResult.externalEuint8, encResult.inputProof]);

    const handle = await duel.read.resultHandle();
    const res = await fhevm.client.decryptPublicValuesWithSignatures({
      encryptedValues: [handle],
    });

    // Claim winner 0 with the proof for winner 1 -> checkSignatures must revert.
    await assert.rejects(async () => {
      await duel.write.finalizeDuel([0, res.checkSignaturesArgs.decryptionProof]);
    });
    assert.equal(await duel.read.finalized(), false);
  });
});
